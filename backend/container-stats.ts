import http from "node:http";
import os from "node:os";
import { ContainerStatsSample, parseStatsSample } from "../common/container-stats";
import { mapLimit } from "./update-sweep";
import { log } from "./log";

/**
 * Live container stats for the stack page. READ ONLY: the only Docker call is
 * `GET /containers/{name}/stats?stream=false` on the Engine API. Nothing here can start, stop or change a container.
 * Polling runs only while at least one socket is subscribed to a stack.
 */

export interface StatsPayload {
    stack : string;
    /** Container name -> sample, or null (no value: stopped, vanished, daemon error) */
    stats : Record<string, ContainerStatsSample | null>;
}

export type StatsFetchResult = { sample : ContainerStatsSample } | { gone : true } | { error : true };

export interface HubOptions {
    /** Pause between the end of one poll and the start of the next */
    intervalMs : number;
    /** How often to re-read which containers of the stack are running */
    relistEveryMs : number;
    /** Max stats requests in flight at once */
    concurrency : number;
    /** Names of the running containers of a stack */
    listRunning : (stack : string) => Promise<string[]>;
    fetchStats : (containerName : string) => Promise<StatsFetchResult>;
}

interface StackPoller {
    subscribers : Map<string, (p : StatsPayload) => void>;
    timer : ReturnType<typeof setTimeout> | null;
    running : string[];
    listedAt : number;
    stopped : boolean;
}

export class ContainerStatsHub {
    private pollers = new Map<string, StackPoller>();

    constructor(private opt : HubOptions) {
    }

    activeStackCount() : number {
        return this.pollers.size;
    }

    /** Start (or join) the poller of a stack. `emit` is called after every poll. */
    subscribe(stack : string, subscriberId : string, emit : (p : StatsPayload) => void) {
        let p = this.pollers.get(stack);
        if (!p) {
            p = { subscribers: new Map(),
                timer: null,
                running: [],
                listedAt: 0,
                stopped: false };
            this.pollers.set(stack, p);
            p.subscribers.set(subscriberId, emit);
            this.schedule(stack, p, 0);
        } else {
            p.subscribers.set(subscriberId, emit);
        }
    }

    unsubscribe(stack : string, subscriberId : string) {
        const p = this.pollers.get(stack);
        if (!p) {
            return;
        }
        p.subscribers.delete(subscriberId);
        if (p.subscribers.size === 0) {
            p.stopped = true;
            if (p.timer) {
                clearTimeout(p.timer);
            }
            this.pollers.delete(stack);
        }
    }

    /** Socket disconnected: leave every stack. */
    unsubscribeAll(subscriberId : string) {
        for (const stack of [ ...this.pollers.keys() ]) {
            this.unsubscribe(stack, subscriberId);
        }
    }

    private schedule(stack : string, p : StackPoller, delay : number) {
        if (p.stopped) {
            return;
        }
        p.timer = setTimeout(() => {
            this.poll(stack, p).catch(() => {}).finally(() => this.schedule(stack, p, this.opt.intervalMs));
        }, delay);
        p.timer.unref?.();
    }

    private async poll(stack : string, p : StackPoller) {
        if (Date.now() - p.listedAt >= this.opt.relistEveryMs || p.listedAt === 0) {
            await this.relist(stack, p);
        }
        if (p.stopped) {
            return;
        }

        const names = p.running;
        const results = await mapLimit(names, this.opt.concurrency, async (name) : Promise<StatsFetchResult> => {
            if (p.stopped) {
                return { error: true };
            }
            try {
                return await this.opt.fetchStats(name);
            } catch (e) {
                return { error: true };
            }
        });
        if (p.stopped) {
            return;
        }

        const stats : StatsPayload["stats"] = {};
        let vanished = false;
        results.forEach((r, i) => {
            if ("sample" in r) {
                stats[names[i]] = r.sample;
            } else {
                stats[names[i]] = null;
                if ("gone" in r) {
                    vanished = true;
                }
            }
        });
        if (vanished) {
            // Re-read the running list on the next poll
            p.listedAt = 0;
        }

        const payload : StatsPayload = { stack,
            stats };
        for (const emit of [ ...p.subscribers.values() ]) {
            try {
                emit(payload);
            } catch (e) {
                // A closed socket must not stop the poller; its disconnect handler unsubscribes it.
            }
        }
    }

    private async relist(stack : string, p : StackPoller) {
        try {
            p.running = await this.opt.listRunning(stack);
        } catch (e) {
            p.running = [];
        }
        p.listedAt = Date.now();
    }
}

// ---- Docker Engine API over the socket the CLI already uses (no new dependency) ----

export type DockerEndpoint = { socketPath : string } | { host : string, port : number };

/** The Engine API address from DOCKER_HOST. Null for transports we do not speak (ssh://, TLS). */
export function dockerEndpoint(dockerHost : string | undefined) : DockerEndpoint | null {
    if (!dockerHost) {
        return { socketPath: "/var/run/docker.sock" };
    }
    if (dockerHost.startsWith("unix://")) {
        return { socketPath: dockerHost.slice("unix://".length) };
    }
    const m = /^tcp:\/\/([^/:]+):(\d{1,5})\/?$/.exec(dockerHost);
    if (m) {
        return { host: m[1],
            port: Number(m[2]) };
    }
    return null;
}

export function statsRequestPath(containerName : string) : string {
    return `/containers/${encodeURIComponent(containerName)}/stats?stream=false`;
}

const STATS_TIMEOUT_MS = 8000;
let lastErrorLogged = false;

/** One stats document. 404 means the container is gone. Anything else is an error (shown as dashes). */
export function fetchContainerStats(containerName : string, dockerHost : string | undefined = process.env.DOCKER_HOST) : Promise<StatsFetchResult> {
    const endpoint = dockerEndpoint(dockerHost);
    if (!endpoint) {
        return Promise.resolve({ error: true });
    }
    return new Promise((resolve) => {
        const req = http.request({ ...endpoint,
            method: "GET",
            path: statsRequestPath(containerName),
            timeout: STATS_TIMEOUT_MS }, (res) => {
            const chunks : Buffer[] = [];
            res.on("data", (c : Buffer) => chunks.push(c));
            res.on("end", () => {
                if (res.statusCode === 404) {
                    resolve({ gone: true });
                    return;
                }
                if (res.statusCode !== 200) {
                    resolve({ error: true });
                    return;
                }
                try {
                    const doc = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
                    lastErrorLogged = false;
                    resolve({ sample: parseStatsSample(doc, os.totalmem()) });
                } catch (e) {
                    resolve({ error: true });
                }
            });
            res.on("error", () => resolve({ error: true }));
        });
        req.on("timeout", () => req.destroy());
        req.on("error", (e) => {
            // One debug line per outage, not one per poll
            if (!lastErrorLogged) {
                lastErrorLogged = true;
                log.debug("container-stats", "Docker stats unavailable: " + e.message);
            }
            resolve({ error: true });
        });
        req.end();
    });
}

export const STATS_INTERVAL_MS = 4000;
export const STATS_RELIST_MS = 15000;
export const STATS_CONCURRENCY = 3;
