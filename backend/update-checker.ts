import childProcessAsync from "promisify-child-process";
import path from "path";
import yaml from "yaml";
import { DockgeServer } from "./dockge-server";
import { log } from "./log";
import { Settings } from "./settings";
import { Stack } from "./stack";
import { fetchRemoteDigest } from "./registry-digest";
import {
    AutoUpdateFlags, attachGitBehind, buildStackResult, checkContainers, checkGitRepo, emptyFlags, ExecFn, GitUpdate, isCheckDue,
    parseComposePs, applyAutoUpdates, StackUpdateResult, setFlagIfEnabled, setAllFlags, KnownStack
} from "./update-check-logic";

const exec : ExecFn = async (cmd, args, cwd) => {
    const res = await childProcessAsync.spawn(cmd, args, {
        cwd,
        encoding: "utf-8",
    });
    return res.stdout?.toString() ?? "";
};

/**
 * Periodically compares running image digests with the registry and checks git
 * build contexts for new commits. Optionally auto-updates flagged containers.
 */
export class UpdateChecker {
    results = new Map<string, StackUpdateResult>();
    lastCheck : number | null = null;
    checking = false;
    protected timer? : NodeJS.Timeout;

    constructor(protected server : DockgeServer) {
    }

    async start() {
        Stack.updateInfoProvider = (name : string) => this.results.get(name);

        const saved = await Settings.get("updateCheckResults");
        if (saved && typeof saved === "object") {
            this.lastCheck = saved.lastCheck ?? null;
            for (const r of saved.results ?? []) {
                this.results.set(r.stack, r);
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

    async tick() {
        const interval = await Settings.get("updateCheckIntervalHours");
        if (isCheckDue(this.lastCheck, Date.now(), interval)) {
            await this.checkNow();
        }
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

    /** Check every stack now. Concurrent calls are ignored while a check runs. */
    async checkNow() {
        if (this.checking) {
            return;
        }
        this.checking = true;
        try {
            log.info("update-checker", "Checking for updates");
            const stackList = await Stack.getStackList(this.server, false);
            const next = new Map<string, StackUpdateResult>();

            for (const [ name, stack ] of stackList) {
                if (!stack.isManagedByDockge) {
                    continue;
                }
                try {
                    next.set(name, await this.checkStack(stack));
                } catch (e) {
                    log.warn("update-checker", `Failed to check ${name}: ${e instanceof Error ? e.message : e}`);
                }
            }

            this.results = next;
            this.lastCheck = Date.now();
            await Settings.set("updateCheckResults", {
                lastCheck: this.lastCheck,
                results: [ ...next.values() ],
            }, "updateCheck");

            await this.autoUpdate(stackList);
            this.server.sendStackList(true);
        } finally {
            // Also on failure, so a broken docker does not get retried every minute
            this.lastCheck = Date.now();
            this.checking = false;
        }
    }

    protected async checkStack(stack : Stack) : Promise<StackUpdateResult> {
        const rows = parseComposePs(await exec("docker", stack.getComposeOptions("ps", "-a", "--format", "json"), stack.path));
        const containers = await checkContainers(exec, rows, stack.path, (image) => fetchRemoteDigest(image));
        const git : GitUpdate[] = [];
        const serviceRepos = Object.fromEntries(await stack.getGitBuildServiceRepos());
        for (const repo of await stack.getGitBuildRepos()) {
            git.push(await checkGitRepo(exec, repo, path.join(stack.path, repo)));
        }
        return buildStackResult(stack.name, Date.now(), attachGitBehind(containers, git, serviceRepos), git);
    }

    protected async autoUpdate(stackList : Map<string, Stack>) {
        // Global switch and flags are re-read per stack inside applyAutoUpdates
        await applyAutoUpdates(
            [ ...this.results.values() ],
            async () => (await Settings.get("autoUpdate")) === true,
            () => this.getFlags(),
            async (name, services, pullGit) => {
                const stack = stackList.get(name);
                if (!stack) {
                    return;
                }
                log.info("auto-update", `Updating stack ${name}: services=[${services.join(", ")}] git=${pullGit}`);
                await stack.autoUpdate(services, pullGit);
                log.info("auto-update", `Updated stack ${name} OK`);
            },
            (name, e) => log.error("auto-update", `Failed to update stack ${name}: ${e instanceof Error ? e.message : e}`),
        );
    }
}
