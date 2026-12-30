/**
 * Pure logic for the update checker. No database / socket / docker imports here,
 * so it can be unit tested with a fake `exec`.
 */

import { RegistryLookupError, parseImageRef } from "./registry-digest";
import { containerNeedsUpdate } from "../common/update-status";

export type ExecFn = (cmd : string, args : string[], cwd? : string) => Promise<string>;

/** Looks up the digest the registry currently serves for an image reference. */
export type RemoteDigestFn = (image : string) => Promise<string>;

/**
 * update: registry has a newer image; current: up to date; skipped: digest-pinned;
 * local: locally built, no registry digest; unknown: lookup failed for a transient reason
 * (rate limit, timeout, login), retried next check; error: anything else.
 */
export type ContainerStatus = "update" | "current" | "skipped" | "local" | "unknown" | "error";

export interface ContainerUpdate {
    service : string;
    container : string;
    image : string;
    status : ContainerStatus;
    reason? : string;
    localDigest? : string;
    remoteDigest? : string;
    /** Git repo (relative to the stack folder) this service is built from, when it is behind its upstream */
    gitRepo? : string;
    gitBehind? : number;
}

export interface GitUpdate {
    repo : string;
    behind : number;
    error? : string;
}

export interface StackUpdateResult {
    stack : string;
    checkedAt : number;
    containers : ContainerUpdate[];
    git : GitUpdate[];
    updateAvailable : boolean;
}

export interface AutoUpdateFlags {
    /** "stack/service" -> true */
    containers : Record<string, boolean>;
    /** stack -> true: git pull flagged stacks */
    git : Record<string, boolean>;
}

export const DEFAULT_INTERVAL_HOURS = 6;

export interface ComposePsRow {
    Service : string;
    Name : string;
    Image : string;
    ID : string;
}

/**
 * Parse `docker compose ps --format json` output (NDJSON or a JSON array).
 */
export function parseComposePs(stdout : string) : ComposePsRow[] {
    const rows : ComposePsRow[] = [];
    for (const line of stdout.split("\n")) {
        if (!line.trim()) {
            continue;
        }
        try {
            const obj = JSON.parse(line);
            for (const row of Array.isArray(obj) ? obj : [ obj ]) {
                if (row && row.Service && row.Image) {
                    rows.push(row);
                }
            }
        } catch (e) {
            // ignore non-JSON lines
        }
    }
    return rows;
}

/**
 * Validate the configured interval; fall back to the default for anything unusable.
 */
export function normalizeIntervalHours(value : unknown) : number {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 1) {
        return DEFAULT_INTERVAL_HOURS;
    }
    return Math.min(Math.floor(n), 24 * 30);
}

/**
 * Is a new check due?
 */
export function isCheckDue(lastCheck : number | null, now : number, intervalHours : unknown) : boolean {
    if (!lastCheck) {
        return true;
    }
    return now - lastCheck >= normalizeIntervalHours(intervalHours) * 3600 * 1000;
}

/**
 * Images that are pinned by digest cannot move, so they are never "outdated".
 */
export function isPinnedByDigest(image : string) : boolean {
    return image.includes("@sha256:");
}

/**
 * Compare one container's local digests with the registry digest.
 * A multi-arch image is recorded locally by its index digest, so a plain "is the
 * remote digest one of the local RepoDigests" check is enough.
 */
export function compareDigests(localRepoDigests : string[], remoteDigest : string, image? : string) : ContainerStatus {
    let candidates = localRepoDigests;
    const ref = image ? parseImageRef(image) : null;
    if (ref && !("pinned" in ref)) {
        // Only digests recorded for this image's own repo count; if none are (mirror, retag), use all
        const own = localRepoDigests.filter((d) => {
            const r = parseImageRef(d.split("@")[0]);
            return !("pinned" in r) && r.registry === ref.registry && r.repository === ref.repository;
        });
        if (own.length > 0) {
            candidates = own;
        }
    }
    const local = candidates.map((d) => d.split("@")[1] ?? d);
    return local.includes(remoteDigest) ? "current" : "update";
}

/**
 * Check every container of a stack against its registry tag.
 * Locally built images and digest-pinned images are skipped. A lookup that fails for a
 * transient reason is "unknown" (retried next check); no failure is ever reported as "update".
 */
export async function checkContainers(exec : ExecFn, rows : ComposePsRow[], cwd : string, lookup : RemoteDigestFn) : Promise<ContainerUpdate[]> {
    const out : ContainerUpdate[] = [];
    const remoteCache = new Map<string, Promise<string>>();

    for (const row of rows) {
        const item : ContainerUpdate = {
            service: row.Service,
            container: row.Name,
            image: row.Image,
            status: "error",
        };
        out.push(item);

        if (isPinnedByDigest(row.Image) || "pinned" in parseImageRef(row.Image)) {
            item.status = "skipped";
            item.reason = "pinned by digest";
            continue;
        }

        try {
            // Container -> image id -> repo digests
            const imageId = (await exec("docker", [ "inspect", "--format", "{{.Image}}", row.ID ], cwd)).trim();
            const digestJson = (await exec("docker", [ "image", "inspect", "--format", "{{json .RepoDigests}}", imageId ], cwd)).trim();
            const repoDigests : string[] = JSON.parse(digestJson || "null") ?? [];
            if (repoDigests.length === 0) {
                item.status = "local";
                item.reason = "no local digest, image built locally";
                continue;
            }

            if (!remoteCache.has(row.Image)) {
                remoteCache.set(row.Image, lookup(row.Image));
            }
            const remoteDigest = await remoteCache.get(row.Image) as string;
            if (typeof remoteDigest !== "string" || !remoteDigest.startsWith("sha256:")) {
                throw new Error("unexpected registry response");
            }

            item.localDigest = repoDigests[0].split("@")[1];
            item.remoteDigest = remoteDigest;
            item.status = compareDigests(repoDigests, remoteDigest, row.Image);
        } catch (e) {
            item.status = "error";
            item.reason = e instanceof Error ? e.message.split("\n")[0].slice(0, 200) : "unknown error";
            if (e instanceof RegistryLookupError && e.kind !== "not-found" && e.kind !== "unexpected") {
                item.status = "unknown";
            }
        }
    }
    return out;
}

/**
 * `git fetch` and count how many commits the upstream is ahead of HEAD.
 */
export async function checkGitRepo(exec : ExecFn, repo : string, dir : string) : Promise<GitUpdate> {
    try {
        await exec("git", [ "-c", "safe.directory=*", "fetch", "--quiet" ], dir);
        const n = parseInt((await exec("git", [ "-c", "safe.directory=*", "rev-list", "--count", "HEAD..@{u}" ], dir)).trim(), 10);
        if (Number.isNaN(n)) {
            throw new Error("unexpected git output");
        }
        return { repo,
            behind: n };
    } catch (e) {
        return { repo,
            behind: 0,
            error: e instanceof Error ? e.message.split("\n")[0].slice(0, 200) : "unknown error" };
    }
}

export function buildStackResult(stack : string, checkedAt : number, containers : ContainerUpdate[], git : GitUpdate[]) : StackUpdateResult {
    return {
        stack,
        checkedAt,
        containers,
        git,
        updateAvailable: containers.some((c) => containerNeedsUpdate(c)) || git.some((g) => g.behind > 0),
    };
}

/**
 * Human readable summary used for the badge tooltip.
 */
export function describeUpdates(result : StackUpdateResult | undefined) : string {
    if (!result || !result.updateAvailable) {
        return "";
    }
    const parts : string[] = [];
    const services = result.containers.filter((c) => c.status === "update").map((c) => c.service);
    if (services.length > 0) {
        parts.push("New image: " + [ ...new Set(services) ].join(", "));
    }
    const behind = result.git.filter((g) => g.behind > 0);
    if (behind.length > 0) {
        parts.push("Git behind: " + behind.map((g) => `${g.repo} (${g.behind})`).join(", "));
    }
    const failed = result.containers.filter((c) => c.status === "unknown" || c.status === "error");
    if (failed.length > 0) {
        parts.push("Could not check: " + failed.map((c) => `${c.service} (${c.reason ?? c.status})`).join(", "));
    }
    return parts.join("; ");
}

/**
 * Decide what to auto-update for a stack. Nothing happens unless the global
 * switch is on, and only individually flagged containers / stacks are touched.
 */
export function planAutoUpdate(globalOn : boolean, flags : AutoUpdateFlags, result : StackUpdateResult) : { services : string[], pullGit : boolean } {
    if (globalOn !== true) {
        return { services: [],
            pullGit: false };
    }
    const services = [ ...new Set(result.containers
        .filter((c) => c.status === "update" && flags.containers[`${result.stack}/${c.service}`] === true)
        .map((c) => c.service)) ];
    const pullGit = flags.git[result.stack] === true && result.git.some((g) => g.behind > 0);
    return { services,
        pullGit };
}

export function emptyFlags() : AutoUpdateFlags {
    return {
        containers: {},
        git: {},
    };
}

/**
 * Return a copy of flags with one flag changed. Disabled flags are removed.
 */
export function withFlag(flags : AutoUpdateFlags, kind : "container" | "git", stack : string, service : string | null, enabled : boolean) : AutoUpdateFlags {
    const next : AutoUpdateFlags = {
        containers: { ...flags.containers },
        git: { ...flags.git },
    };
    const map = kind === "git" ? next.git : next.containers;
    const key = kind === "git" ? stack : `${stack}/${service}`;
    if (kind === "container" && !service) {
        throw new Error("service is required");
    }
    if (enabled) {
        map[key] = true;
    } else {
        delete map[key];
    }
    return next;
}

/** Same as withFlag, but refuses while the global Auto update switch is off. Stored flags are untouched. */
export function setFlagIfEnabled(globalOn : boolean, flags : AutoUpdateFlags, kind : "container" | "git", stack : string, service : string | null, enabled : boolean) : AutoUpdateFlags {
    if (globalOn !== true) {
        throw new Error("Auto update is off: turn on the global Auto update switch in Settings first");
    }
    return withFlag(flags, kind, stack, service, enabled);
}

/**
 * Names of the services that have a running container, from `docker compose ps --format json`
 * (without -a). Services stopped on purpose are not in the set.
 */
export function parseRunningServices(stdout : string) : Set<string> {
    const running = new Set<string>();
    for (const line of stdout.split("\n")) {
        if (!line.trim()) {
            continue;
        }
        try {
            const obj = JSON.parse(line);
            for (const row of Array.isArray(obj) ? obj : [ obj ]) {
                if (row && row.Service && (row.State === undefined || row.State === "running")) {
                    running.add(row.Service);
                }
            }
        } catch (e) {
            // ignore non-JSON lines
        }
    }
    return running;
}

/**
 * The compose commands auto-update runs after the git pull. Only the named services are ever
 * pulled, built or recreated: `up` always has `--no-deps` and explicit services, never
 * `--remove-orphans`, and is never bare. Services that are not running are left alone.
 */
export function buildAutoUpdateCommands(
    compose : (command : string, ...args : string[]) => string[],
    opts : { services : string[], buildServices : string[], running : Set<string> },
) : string[][] {
    const buildServices = [ ...new Set(opts.buildServices) ];
    const pullServices = [ ...new Set(opts.services) ].filter((s) => !buildServices.includes(s));
    const cmds : string[][] = [];

    if (pullServices.length > 0) {
        cmds.push(compose("pull", ...pullServices));
    }
    if (buildServices.length > 0) {
        cmds.push(compose("build", ...buildServices));
    }

    const upServices = [ ...pullServices, ...buildServices ].filter((s) => opts.running.has(s));
    if (upServices.length > 0) {
        cmds.push(compose("up", "-d", "--no-deps", ...upServices));
    }
    return cmds;
}

/**
 * The fields the stack list carries for the badge. Independent of the auto update setting:
 * auto update only decides whether updates are applied, never whether they are shown.
 */
export function stackUpdateFields(result : StackUpdateResult | undefined) : { updateAvailable : boolean, updateInfo : string } {
    return {
        updateAvailable: result?.updateAvailable === true,
        updateInfo: describeUpdates(result),
    };
}

export interface KnownStack {
    name : string;
    services : string[];
    /** true when the stack has git build contexts */
    hasGit : boolean;
}

/**
 * Set every known per-container flag and per-stack git flag in one go.
 * Refuses while the global Auto update switch is off. Disabling clears every flag, known or stale.
 */
export function setAllFlags(globalOn : boolean, flags : AutoUpdateFlags, stacks : KnownStack[], enabled : boolean) : AutoUpdateFlags {
    if (globalOn !== true) {
        throw new Error("Auto update is off: turn on the global Auto update switch in Settings first");
    }
    if (!enabled) {
        return emptyFlags();
    }
    const next : AutoUpdateFlags = {
        containers: { ...flags.containers },
        git: { ...flags.git },
    };
    for (const s of stacks) {
        for (const svc of s.services) {
            next.containers[`${s.name}/${svc}`] = true;
        }
        if (s.hasGit) {
            next.git[s.name] = true;
        }
    }
    return next;
}

/**
 * Apply planned updates. The global switch and the flags are re-read for every stack right
 * before applying, so turning Auto update off (or a flag off) between plan and apply wins.
 */
export async function applyAutoUpdates(
    results : StackUpdateResult[],
    readGlobalOn : () => Promise<boolean>,
    readFlags : () => Promise<AutoUpdateFlags>,
    apply : (stack : string, services : string[], pullGit : boolean) => Promise<void>,
    onError? : (stack : string, e : unknown) => void,
) : Promise<string[]> {
    const applied : string[] = [];
    for (const result of results) {
        const globalOn = await readGlobalOn();
        if (globalOn !== true) {
            break;
        }
        const plan = planAutoUpdate(globalOn, await readFlags(), result);
        if (plan.services.length === 0 && !plan.pullGit) {
            continue;
        }
        try {
            await apply(result.stack, plan.services, plan.pullGit);
            applied.push(result.stack);
        } catch (e) {
            onError?.(result.stack, e);
        }
    }
    return applied;
}

/**
 * Mark the containers built from a git repo that is behind its upstream.
 * `serviceRepos` maps service name -> repo root. The container's own status (local build) is
 * left alone, so auto update never tries to `compose pull` a locally built image.
 */
export function attachGitBehind(containers : ContainerUpdate[], git : GitUpdate[], serviceRepos : Record<string, string>) : ContainerUpdate[] {
    return containers.map((c) => {
        const repo = serviceRepos[c.service];
        const g = repo === undefined ? undefined : git.find((x) => x.repo === repo && x.behind > 0);
        return g ? { ...c,
            gitRepo: g.repo,
            gitBehind: g.behind } : c;
    });
}
