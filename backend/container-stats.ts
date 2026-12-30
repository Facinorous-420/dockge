import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { ContainerStatsSample, parseStatsSample } from "../common/container-stats";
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

/** Same rule as Stack.validate(): [a-z0-9_-] only. Plus a length cap. */
const STACK_NAME_RE = /^[a-z0-9_-]+$/;
const STACK_NAME_MAX = 64;

/**
 * A stats subscription is only allowed for a stack that exists as a directory in the stacks directory
 * (a stack managed by Dockge). Rejects before any process or Docker call is started.
 */
export async function checkStatsStack(stacksDir : string, name : unknown) : Promise<string> {
    if (typeof name !== "string" || name.length === 0 || name.length > STACK_NAME_MAX || !STACK_NAME_RE.test(name)) {
        throw new StatsSubscriptionError("Stack name is not valid");
    }
    try {
        const st = await fs.promises.lstat(path.join(stacksDir, name));
        if (!st.isDirectory()) {
            throw new Error("not a directory");
        }
    } catch (e) {
        throw new StatsSubscriptionError("Stack not found");
    }
    return name;
}

export class StatsSubscriptionError extends Error {
}

export interface HubOptions {
    /** Pause between the end of one container's request and its next one */
    intervalMs : number;
    /** How often to re-read which containers of the stack are running */
    relistEveryMs : number;
    /** Max stats requests in flight at once, per stack */
    concurrency : number;
    /** Names of the running containers of a stack */
    listRunning : (stack : string) => Promise<string[]>;
    fetchStats : (containerName : string) => Promise<StatsFetchResult>;
    /** Results are sent to the page at most once per this time (default 100) */
    emitDebounceMs? : number;
    /** Max stacks polled at once, over all sockets (default 30) */
    maxStacks? : number;
}

interface StackPoller {
    subscribers : Map<string, (p : StatsPayload) => void>;
    /** Container name -> last result */
    latest : Map<string, StatsFetchResult>;
    running : string[];
    loops : Map<string, { stopped : boolean }>;
    relistTimer : ReturnType<typeof setTimeout> | null;
    emitTimer : ReturnType<typeof setTimeout> | null;
    relisting : boolean;
    inFlight : number;
    waiters : (() => void)[];
    stopped : boolean;
}

export class ContainerStatsHub {
    private pollers = new Map<string, StackPoller>();
    /** Socket id -> the one stack it is subscribed to */
    private bySocket = new Map<string, string>();

    constructor(private opt : HubOptions) {
    }

    activeStackCount() : number {
        return this.pollers.size;
    }

    /** The stack this socket is subscribed to, if any */
    subscriptionOf(subscriberId : string) : string | null {
        return this.bySocket.get(subscriberId) ?? null;
    }

    /**
     * Start (or join) the poller of a stack. One subscription per socket: the same stack again is a no-op,
     * another stack replaces the old one. Throws when the global cap is reached (the socket then holds nothing).
     */
    subscribe(stack : string, subscriberId : string, emit : (p : StatsPayload) => void) {
        const current = this.bySocket.get(subscriberId);
        if (current === stack) {
            return;
        }
        if (current !== undefined) {
            this.unsubscribe(current, subscriberId);
        }

        let p = this.pollers.get(stack);
        if (!p) {
            if (this.pollers.size >= (this.opt.maxStacks ?? 30)) {
                throw new StatsSubscriptionError("Too many live stats subscriptions, try again later");
            }
            p = { subscribers: new Map(),
                latest: new Map(),
                running: [],
                loops: new Map(),
                relistTimer: null,
                emitTimer: null,
                relisting: false,
                inFlight: 0,
                waiters: [],
                stopped: false };
            this.pollers.set(stack, p);
            p.subscribers.set(subscriberId, emit);
            this.bySocket.set(subscriberId, stack);
            this.relist(stack, p);
        } else {
            p.subscribers.set(subscriberId, emit);
            this.bySocket.set(subscriberId, stack);
        }
    }

    unsubscribe(stack : string, subscriberId : string) {
        const p = this.pollers.get(stack);
        if (!p || !p.subscribers.has(subscriberId)) {
            return;
        }
        p.subscribers.delete(subscriberId);
        if (this.bySocket.get(subscriberId) === stack) {
            this.bySocket.delete(subscriberId);
        }
        if (p.subscribers.size === 0) {
            this.stop(p);
            this.pollers.delete(stack);
        }
    }

    /** Socket disconnected: leave every stack. */
    unsubscribeAll(subscriberId : string) {
        const stack = this.bySocket.get(subscriberId);
        if (stack !== undefined) {
            this.unsubscribe(stack, subscriberId);
        }
        this.bySocket.delete(subscriberId);
    }

    private stop(p : StackPoller) {
        p.stopped = true;
        if (p.relistTimer) {
            clearTimeout(p.relistTimer);
        }
        if (p.emitTimer) {
            clearTimeout(p.emitTimer);
        }
        for (const l of p.loops.values()) {
            l.stopped = true;
        }
        p.loops.clear();
        for (const w of p.waiters.splice(0)) {
            w();
        }
    }

    /** Re-read the running containers, start a loop for each new one, stop loops of the gone ones. */
    private async relist(stack : string, p : StackPoller) {
        if (p.relisting || p.stopped) {
            return;
        }
        p.relisting = true;
        try {
            p.running = await this.opt.listRunning(stack);
        } catch (e) {
            p.running = [];
        }
        p.relisting = false;
        if (p.stopped) {
            return;
        }

        const names = new Set(p.running);
        for (const [ name, l ] of [ ...p.loops ]) {
            if (!names.has(name)) {
                l.stopped = true;
                p.loops.delete(name);
                p.latest.delete(name);
            }
        }
        for (const name of names) {
            if (!p.loops.has(name)) {
                const l = { stopped: false };
                p.loops.set(name, l);
                this.containerLoop(stack, p, name, l);
            }
        }
        this.scheduleEmit(stack, p);

        p.relistTimer = setTimeout(() => this.relist(stack, p), this.opt.relistEveryMs);
        p.relistTimer.unref?.();
    }

    /** Each container is polled on its own, so one slow request never holds the others. */
    private async containerLoop(stack : string, p : StackPoller, name : string, l : { stopped : boolean }) {
        while (!l.stopped && !p.stopped) {
            await this.acquire(p);
            let r : StatsFetchResult;
            try {
                if (l.stopped || p.stopped) {
                    return;
                }
                r = await this.opt.fetchStats(name);
            } catch (e) {
                r = { error: true };
            } finally {
                this.release(p);
            }
            if (l.stopped || p.stopped) {
                return;
            }
            p.latest.set(name, r);
            if ("gone" in r && !p.relisting) {
                // Re-read the running list soon
                if (p.relistTimer) {
                    clearTimeout(p.relistTimer);
                }
                p.relistTimer = setTimeout(() => this.relist(stack, p), 0);
            }
            this.scheduleEmit(stack, p);
            await new Promise((resolve) => {
                const t = setTimeout(resolve, this.opt.intervalMs);
                t.unref?.();
            });
        }
    }

    private acquire(p : StackPoller) : Promise<void> {
        if (p.inFlight < this.opt.concurrency) {
            p.inFlight++;
            return Promise.resolve();
        }
        return new Promise((resolve) => p.waiters.push(() => {
            p.inFlight++;
            resolve();
        }));
    }

    private release(p : StackPoller) {
        p.inFlight--;
        p.waiters.shift()?.();
    }

    /** Send what is known, at most once per debounce window */
    private scheduleEmit(stack : string, p : StackPoller) {
        if (p.emitTimer || p.stopped) {
            return;
        }
        p.emitTimer = setTimeout(() => {
            p.emitTimer = null;
            if (p.stopped) {
                return;
            }
            const stats : StatsPayload["stats"] = {};
            for (const name of p.running) {
                const r = p.latest.get(name);
                stats[name] = r && "sample" in r ? r.sample : null;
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
        }, this.opt.emitDebounceMs ?? 100);
        p.emitTimer.unref?.();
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
