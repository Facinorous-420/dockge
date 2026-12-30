import childProcessAsync from "promisify-child-process";
import path from "path";
import { DockgeServer } from "./dockge-server";
import { log } from "./log";
import { Settings } from "./settings";
import { Stack } from "./stack";
import { fetchRemoteDigest } from "./registry-digest";
import {
    AutoUpdateFlags, buildStackResult, checkContainers, checkGitRepo, emptyFlags, ExecFn, GitUpdate, isCheckDue,
    parseComposePs, planAutoUpdate, StackUpdateResult, setFlagIfEnabled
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
        for (const repo of await stack.getGitBuildRepos()) {
            git.push(await checkGitRepo(exec, repo, path.join(stack.path, repo)));
        }
        return buildStackResult(stack.name, Date.now(), containers, git);
    }

    protected async autoUpdate(stackList : Map<string, Stack>) {
        const globalOn = (await Settings.get("autoUpdate")) === true;
        if (!globalOn) {
            return;
        }
        const flags = await this.getFlags();
        for (const result of this.results.values()) {
            const plan = planAutoUpdate(globalOn, flags, result);
            const stack = stackList.get(result.stack);
            if (!stack || (plan.services.length === 0 && !plan.pullGit)) {
                continue;
            }
            try {
                log.info("auto-update", `Updating stack ${result.stack}: services=[${plan.services.join(", ")}] git=${plan.pullGit}`);
                await stack.autoUpdate(plan.services, plan.pullGit);
                log.info("auto-update", `Updated stack ${result.stack} OK`);
            } catch (e) {
                log.error("auto-update", `Failed to update stack ${result.stack}: ${e instanceof Error ? e.message : e}`);
            }
        }
    }
}
