import childProcessAsync from "promisify-child-process";
import path from "path";
import yaml from "yaml";
import { DockgeServer } from "./dockge-server";
import { log } from "./log";
import { Settings } from "./settings";
import { Stack } from "./stack";
import { fetchRemoteDigest, fetchIndexChildren, TokenCache } from "./registry-digest";
import { createLimiter, createSweepLookup, refreshStacks, sweepStacks } from "./update-sweep";
import { intervalFromSettings, isCheckDue } from "../common/update-interval";
import { AutoUpdateRecord, boundAutoLast, logAutoRecord } from "./auto-update";
import { scrub } from "./scrub";
import { SKIPPED } from "./update-check-logic";
import {
    AutoUpdateFlags, attachGitBehind, buildStackResult, checkContainers, checkGitRepo, emptyFlags, ExecFn, GitUpdate,
    parseComposePs, applyAutoUpdates, StackUpdateResult, setFlagIfEnabled, setAllFlags, KnownStack
} from "./update-check-logic";

const rawExec : ExecFn = async (cmd, args, cwd) => {
    const res = await childProcessAsync.spawn(cmd, args, {
        cwd,
        encoding: "utf-8",
    });
    return res.stdout?.toString() ?? "";
};

/** docker / git processes running at once during a sweep */
const EXEC_CAP = 8;
/** Stacks checked at once */
const STACK_CONCURRENCY = 4;

/**
 * Periodically compares running image digests with the registry and checks git
 * build contexts for new commits. Optionally auto-updates flagged containers.
 *
 * Where the status lives: `results` (memory) mirrored to the `updateCheckResults` setting. The stack list
 * badge, the stack page badge and the container badges all read it. It is rewritten by a sweep and by
 * `recheckStack()`, which every update path (stack Update, per-container Update, auto update) calls.
 */
export class UpdateChecker {
    results = new Map<string, StackUpdateResult>();
    /** What the last auto update of each stack did (also persisted), shown on the stack page */
    autoLast = new Map<string, AutoUpdateRecord>();
    lastCheck : number | null = null;
    checking = false;
    progress : { done : number, total : number } | null = null;
    /** Registry bearer tokens, kept until they expire */
    protected tokens = new TokenCache();
    protected execLimiter = createLimiter(EXEC_CAP);
    protected timer? : NodeJS.Timeout;
    protected lastListPush = 0;

    constructor(protected server : DockgeServer) {
    }

    protected exec : ExecFn = (cmd, args, cwd) => this.execLimiter.run("exec", () => rawExec(cmd, args, cwd));

    async start() {
        Stack.updateInfoProvider = (name : string) => this.results.get(name);

        // Migrate the old interval (hours) to seconds once, keeping the owner's value
        const seconds = await Settings.get("updateCheckIntervalSeconds");
        if (seconds === null || seconds === undefined) {
            const hours = await Settings.get("updateCheckIntervalHours");
            if (hours !== null && hours !== undefined) {
                await Settings.set("updateCheckIntervalSeconds", intervalFromSettings({ updateCheckIntervalHours: hours }), "general");
            }
        }

        const saved = await Settings.get("updateCheckResults");
        if (saved && typeof saved === "object") {
            this.lastCheck = saved.lastCheck ?? null;
            for (const r of saved.results ?? []) {
                this.results.set(r.stack, r);
            }
        }

        const last = await Settings.get("autoUpdateLast");
        if (last && typeof last === "object") {
            for (const [ name, rec ] of Object.entries(last as Record<string, AutoUpdateRecord>)) {
                this.autoLast.set(name, rec);
            }
        }

        // Re-read the interval setting every minute so changes apply without a restart
        this.timer = setInterval(() => {
            this.tick().catch((e) => log.error("update-checker", e));
        }, 60 * 1000);
        this.tick().catch((e) => log.error("update-checker", e));
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    async getIntervalSeconds() : Promise<number> {
        return intervalFromSettings({
            updateCheckIntervalSeconds: await Settings.get("updateCheckIntervalSeconds"),
            updateCheckIntervalHours: await Settings.get("updateCheckIntervalHours"),
        });
    }

    async tick() {
        if (isCheckDue(this.lastCheck, Date.now(), await this.getIntervalSeconds())) {
            await this.checkNow();
        }
    }

    /** Tell every logged in page that the update status changed (they re-read it, no page reload needed). */
    protected broadcast() {
        for (const socket of this.server.io.sockets.sockets.values()) {
            if ((socket as { userID? : number }).userID) {
                socket.emit("updateStatusChanged");
            }
        }
    }

    protected async persist() {
        await Settings.set("updateCheckResults", {
            lastCheck: this.lastCheck,
            results: [ ...this.results.values() ],
        }, "updateCheck");
    }

    protected async persistAutoLast(existing : Set<string>) {
        this.autoLast = boundAutoLast(this.autoLast, existing);
        await Settings.set("autoUpdateLast", Object.fromEntries(this.autoLast), "autoUpdate");
    }

    async getFlags() : Promise<AutoUpdateFlags> {
        const flags = await Settings.get("autoUpdateFlags");
        return {
            ...emptyFlags(),
            ...(flags && typeof flags === "object" ? flags : {}),
        };
    }

    async setFlag(kind : "container" | "git", stack : string, service : string | null, enabled : boolean) {
        const globalOn = (await Settings.get("autoUpdate")) === true;
        const next = setFlagIfEnabled(globalOn, await this.getFlags(), kind, stack, service, enabled);
        await Settings.set("autoUpdateFlags", next, "autoUpdate");
    }

    /** Every managed stack with its compose services and whether it has git build contexts. */
    async getKnownStacks() : Promise<KnownStack[]> {
        const stackList = await Stack.getStackList(this.server, false);
        const known : KnownStack[] = [];
        for (const [ name, stack ] of stackList) {
            if (!stack.isManagedByDockge) {
                continue;
            }
            let services : string[] = [];
            try {
                services = Object.keys(yaml.parse(stack.composeYAML)?.services ?? {});
            } catch (e) {
                // unreadable compose file: no services known
            }
            known.push({
                name,
                services,
                hasGit: (await stack.getGitBuildRepos()).length > 0,
            });
        }
        return known;
    }

    /** Enable or disable every known per-container and git flag in one write. Refused while global is off. */
    async setAllFlags(enabled : boolean) : Promise<number> {
        const globalOn = (await Settings.get("autoUpdate")) === true;
        const stacks = await this.getKnownStacks();
        const next = setAllFlags(globalOn, await this.getFlags(), stacks, enabled);
        await Settings.set("autoUpdateFlags", next, "autoUpdate");
        return stacks.reduce((n, s) => n + s.services.length + (s.hasGit ? 1 : 0), 0);
    }

    /**
     * Check every stack now. Concurrent calls are ignored while a check runs.
     * Stacks are checked concurrently, identical image references are looked up once, and each
     * stack's result is stored as soon as it is known (badges update while the sweep runs).
     */
    async checkNow() {
        if (this.checking) {
            return;
        }
        this.checking = true;
        this.progress = null;
        const started = Date.now();
        try {
            log.info("update-checker", "Checking for updates");
            const stackList = await Stack.getStackList(this.server, false);
            const names = [ ...stackList.entries() ].filter(([ , s ]) => s.isManagedByDockge).map(([ n ]) => n);
            const lookup = this.newLookup();

            const next = await sweepStacks(names, (name) => this.checkStack(stackList.get(name) as Stack, lookup), {
                concurrency: STACK_CONCURRENCY,
                onResult: (r) => {
                    // A re-check that started later (after an update) wins over a sweep result gathered earlier
                    const old = this.results.get(r.stack);
                    if (!old || old.checkedAt <= r.checkedAt) {
                        this.results.set(r.stack, r);
                    }
                },
                onProgress: (done, total) => {
                    this.progress = { done,
                        total };
                    this.broadcast();
                    if (Date.now() - this.lastListPush > 2000 && done > 0 && done < total) {
                        this.lastListPush = Date.now();
                        this.server.sendStackList(true);
                    }
                },
            });

            // Stacks that no longer exist drop out; stacks whose check failed keep their last result
            for (const name of [ ...this.results.keys() ]) {
                if (!stackList.has(name)) {
                    this.results.delete(name);
                }
            }
            this.lastCheck = Date.now();
            await this.persist();
            log.info("update-checker", `Checked ${next.size}/${names.length} stacks in ${((Date.now() - started) / 1000).toFixed(1)}s`);

            // Log which stacks auto update looked at, so "nothing happened" is explainable from the log
            const applied = await this.autoUpdate(stackList);
            await this.persistAutoLast(new Set(stackList.keys()));
            // Whatever auto update changed is re-checked right away, so its badges clear
            if (applied.length > 0) {
                await this.recheckStacks(applied);
            }
            this.server.sendStackList(true);
        } finally {
            // Also on failure, so a broken docker does not get retried every minute
            this.lastCheck = Date.now();
            this.checking = false;
            this.progress = null;
            this.broadcast();
        }
    }

    /** One lookup function for a sweep: deduped, capped (global and per registry), dead registries fail fast. */
    protected newLookup() {
        const { lookup, lookupChildren } = createSweepLookup((image) => fetchRemoteDigest(image, undefined, { tokens: this.tokens }), {
            globalCap: 8,
            perRegistryCap: 4,
            rawChildren: (image) => fetchIndexChildren(image, undefined, { tokens: this.tokens }),
        });
        return { lookup,
            lookupChildren };
    }

    /**
     * Re-check stacks right now (after an update from any path) and replace their stored results,
     * so the badges clear or refresh live. Never throws.
     */
    async recheckStacks(names : string[]) {
        try {
            const lookup = this.newLookup();
            await refreshStacks(this.results, names, async (name) => {
                let stack : Stack;
                try {
                    stack = await Stack.getStack(this.server, name);
                } catch (e) {
                    return null;
                }
                return this.checkStack(stack, lookup);
            }, {
                persist: () => this.persist(),
                notify: () => {
                    this.server.sendStackList(true);
                    this.broadcast();
                },
            });
        } catch (e) {
            log.warn("update-checker", `Re-check failed: ${e instanceof Error ? e.message : e}`);
        }
    }

    recheckStack(name : string) {
        return this.recheckStacks([ name ]);
    }

    protected async checkStack(stack : Stack, lookups : { lookup : (image : string) => Promise<string>, lookupChildren : (image : string) => Promise<string[]> }) : Promise<StackUpdateResult> {
        const startedAt = Date.now();
        const rows = parseComposePs(await this.exec("docker", stack.getComposeOptions("ps", "-a", "--format", "json"), stack.path));
        const containers = await checkContainers(this.exec, rows, stack.path, lookups.lookup, {
            lookupChildren: lookups.lookupChildren,
        });
        const git : GitUpdate[] = [];
        const serviceRepos = Object.fromEntries(await stack.getGitBuildServiceRepos());
        for (const repo of await stack.getGitBuildRepos()) {
            git.push(await checkGitRepo(this.exec, repo, path.join(stack.path, repo)));
        }
        return buildStackResult(stack.name, startedAt, attachGitBehind(containers, git, serviceRepos), git);
    }

    /** Applies flagged updates; returns the names of the stacks that were updated. */
    protected async autoUpdate(stackList : Map<string, Stack>) : Promise<string[]> {
        // Global switch and flags are re-read per stack inside applyAutoUpdates
        return applyAutoUpdates(
            [ ...this.results.values() ],
            async () => (await Settings.get("autoUpdate")) === true,
            () => this.getFlags(),
            async (name, services, pullGit, buildServices) => {
                const stack = stackList.get(name);
                if (!stack) {
                    throw new Error("stack not found");
                }
                log.info("auto-update", `Updating stack ${name}: images=[${services.join(", ")}] git-built=[${buildServices.join(", ")}] git=${pullGit}`);
                const message = await stack.autoUpdate(services, buildServices);
                if (message !== SKIPPED) {
                    log.info("auto-update", `Updated stack ${name} OK: ${scrub(message)}`);
                }
                return message;
            },
            (name, e) => log.error("auto-update", `Failed to update stack ${name}: ${scrub(e instanceof Error ? e.message : String(e))}`),
            (name, record) => {
                if (record.kind === "skipped") {
                    logAutoRecord(log, name, record);
                }
                this.autoLast.set(name, record);
            },
        );
    }
}
