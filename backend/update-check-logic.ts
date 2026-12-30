/**
 * Pure logic for the update checker. No database / socket / docker imports here,
 * so it can be unit tested with a fake `exec`.
 */

import { scrub } from "./scrub";
import { RegistryLookupError, parseImageRef } from "./registry-digest";
import { containerNeedsUpdate, shortDigest } from "../common/update-status";
import { mapLimit } from "./update-sweep";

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
 * Images that are pinned by digest cannot move, so they are never "outdated".
 */
export function isPinnedByDigest(image : string) : boolean {
    return image.includes("@sha256:");
}

export interface DigestVerdict {
    status : ContainerStatus;
    /** The local digest that was compared (the one recorded for this image's repo when there is one) */
    localDigest? : string;
    reason? : string;
}

const hashOf = (d : string) => d.split("@")[1] ?? d;

/**
 * Compare one container's local digests with the registry digest. Conservative:
 *  - the registry digest is among the local digests (any repo name): up to date;
 *  - digests recorded for this image's own repo exist and none match: a real update;
 *  - no digest for this repo at all (retagged, mirror, pulled under another name) and no match:
 *    we cannot be sure, so "unknown", never "update".
 * `tagDigests` are the RepoDigests of what the tag currently points to locally: when that already
 * matches the registry the new image was pulled but the container still runs the old one.
 */
export function evaluateDigests(localRepoDigests : string[], remoteDigest : string, image? : string, tagDigests? : string[]) : DigestVerdict {
    const all = localRepoDigests.map(hashOf);
    if (all.includes(remoteDigest)) {
        return { status: "current",
            localDigest: remoteDigest };
    }

    let own = localRepoDigests;
    const ref = image ? parseImageRef(image) : null;
    if (ref && !("pinned" in ref)) {
        own = localRepoDigests.filter((d) => {
            const r = parseImageRef(d.split("@")[0]);
            return !("pinned" in r) && r.registry === ref.registry && r.repository === ref.repository;
        });
    }
    if (own.length === 0) {
        return { status: "unknown",
            localDigest: all[0],
            reason: "cannot compare: the local image has no digest recorded for this repository (retagged or pulled via a mirror)" };
    }

    const verdict : DigestVerdict = { status: "update",
        localDigest: hashOf(own[0]) };
    if (tagDigests && tagDigests.map(hashOf).includes(remoteDigest)) {
        verdict.reason = "the newer image is already pulled, the container still runs the old one: recreate it";
    }
    return verdict;
}

/** Status only, see evaluateDigests. */
export function compareDigests(localRepoDigests : string[], remoteDigest : string, image? : string) : ContainerStatus {
    return evaluateDigests(localRepoDigests, remoteDigest, image).status;
}

/** Looks up the per-platform manifest digests below an index (multi-arch) digest. */
export type RemoteChildrenFn = (image : string) => Promise<string[]>;

export interface CheckOptions {
    lookupChildren? : RemoteChildrenFn;
    /** Containers of one stack checked at once */
    concurrency? : number;
}

/**
 * Check every container of a stack against its registry tag, concurrently.
 * Locally built images and digest-pinned images are skipped. A lookup that fails for a
 * transient reason is "unknown" (retried next check); no failure is ever reported as "update".
 */
export async function checkContainers(exec : ExecFn, rows : ComposePsRow[], cwd : string, lookup : RemoteDigestFn, opts : CheckOptions = {}) : Promise<ContainerUpdate[]> {
    const remoteCache = new Map<string, Promise<string>>();

    return mapLimit(rows, opts.concurrency ?? 8, async (row) => {
        const item : ContainerUpdate = {
            service: row.Service,
            container: row.Name,
            image: row.Image,
            status: "error",
        };

        if (isPinnedByDigest(row.Image) || "pinned" in parseImageRef(row.Image)) {
            item.status = "skipped";
            item.reason = "pinned by digest";
            return item;
        }

        try {
            // Container -> image id -> repo digests
            const imageId = (await exec("docker", [ "inspect", "--format", "{{.Image}}", row.ID ], cwd)).trim();
            const digestJson = (await exec("docker", [ "image", "inspect", "--format", "{{json .RepoDigests}}", imageId ], cwd)).trim();
            const repoDigests : string[] = JSON.parse(digestJson || "null") ?? [];
            if (repoDigests.length === 0) {
                item.status = "local";
                item.reason = "no local digest, image built locally";
                return item;
            }

            if (!remoteCache.has(row.Image)) {
                remoteCache.set(row.Image, lookup(row.Image));
            }
            const remoteDigest = await remoteCache.get(row.Image) as string;
            if (typeof remoteDigest !== "string" || !remoteDigest.startsWith("sha256:")) {
                throw new Error("unexpected registry response");
            }
            item.remoteDigest = remoteDigest;

            let verdict = evaluateDigests(repoDigests, remoteDigest, row.Image);
            if (verdict.status === "update") {
                // What does the tag point to locally? (a pull without recreating the container)
                let tagDigests : string[] | undefined;
                try {
                    tagDigests = JSON.parse((await exec("docker", [ "image", "inspect", "--format", "{{json .RepoDigests}}", row.Image ], cwd)).trim() || "null") ?? undefined;
                } catch (e) {
                    tagDigests = undefined;
                }
                verdict = evaluateDigests(repoDigests, remoteDigest, row.Image, tagDigests);

                // Multi-arch: the local digest may be a platform manifest below the registry's index
                if (opts.lookupChildren) {
                    try {
                        const children = await opts.lookupChildren(row.Image);
                        if (verdict.localDigest && children.includes(verdict.localDigest)) {
                            verdict = { status: "current",
                                localDigest: verdict.localDigest };
                        }
                    } catch (e) {
                        verdict = { status: "unknown",
                            localDigest: verdict.localDigest,
                            reason: "could not verify the multi-arch index: " + (e instanceof Error ? e.message.split("\n")[0].slice(0, 120) : "unknown error") };
                    }
                }
            }

            item.localDigest = verdict.localDigest;
            item.status = verdict.status;
            if (verdict.reason) {
                item.reason = verdict.reason;
            }
        } catch (e) {
            item.status = "error";
            item.reason = e instanceof Error ? e.message.split("\n")[0].slice(0, 200) : "unknown error";
            if (e instanceof RegistryLookupError && e.kind !== "not-found" && e.kind !== "unexpected") {
                item.status = "unknown";
            }
        }
        return item;
    });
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
    const updating = result.containers.filter((c) => c.status === "update");
    if (updating.length > 0) {
        // Why: the short local and registry digests, so it is visible what the badge is based on
        const label = (c : ContainerUpdate) => (c.localDigest && c.remoteDigest ? `${c.service} (local ${shortDigest(c.localDigest)}, registry ${shortDigest(c.remoteDigest)})` : c.service);
        parts.push("New image: " + [ ...new Set(updating.map(label)) ].join(", "));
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
export interface AutoUpdatePlan {
    /** Registry images to pull and recreate (status "update") */
    services : string[];
    /** Locally built services whose git repo is behind: git pull, build, recreate. Needs the stack's git flag AND the service's own flag. */
    buildServices : string[];
    /** true when there is something to pull from git (buildServices is not empty) */
    pullGit : boolean;
}

export function planAutoUpdate(globalOn : boolean, flags : AutoUpdateFlags, result : StackUpdateResult) : AutoUpdatePlan {
    if (globalOn !== true) {
        return { services: [],
            buildServices: [],
            pullGit: false };
    }
    const flagged = (service : string) => flags.containers[`${result.stack}/${service}`] === true;
    const services = [ ...new Set(result.containers
        .filter((c) => c.status === "update" && flagged(c.service))
        .map((c) => c.service)) ];
    // A git-built service has status "local" (no registry digest) plus gitBehind, so the status check above never selects it
    const buildServices = flags.git[result.stack] === true
        ? [ ...new Set(result.containers
            .filter((c) => typeof c.gitBehind === "number" && c.gitBehind > 0 && flagged(c.service))
            .map((c) => c.service)) ]
        : [];
    return { services,
        buildServices,
        pullGit: buildServices.length > 0 };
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
    for (const s of [ ...opts.services, ...opts.buildServices ]) {
        if (!SERVICE_NAME_RE.test(s)) {
            throw new Error("Invalid service name");
        }
    }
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
export function stackUpdateFields(result : StackUpdateResult | undefined) : { updateAvailable : boolean, updateInfo : string, updateCheckedAt : number | null } {
    return {
        updateAvailable: result?.updateAvailable === true,
        updateInfo: describeUpdates(result),
        updateCheckedAt: result?.checkedAt ?? null,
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
 * Why an update that is shown as a badge is not applied: names the flag that is missing. Null when the stack has
 * no auto update flag at all (nothing was asked for) or when the plan is not empty.
 */
export function explainNoPlan(flags : AutoUpdateFlags, result : StackUpdateResult) : string | null {
    const plan = planAutoUpdate(true, flags, result);
    if (plan.services.length > 0 || plan.buildServices.length > 0) {
        return null;
    }
    const prefix = result.stack + "/";
    if (flags.git[result.stack] !== true && !Object.keys(flags.containers).some((k) => k.startsWith(prefix))) {
        return null;
    }
    const reasons : string[] = [];
    for (const c of result.containers) {
        const own = flags.containers[prefix + c.service] === true;
        if (typeof c.gitBehind === "number" && c.gitBehind > 0) {
            if (flags.git[result.stack] !== true) {
                reasons.push(`"${c.service}" is built from git and behind, but the stack's git Auto update flag is off`);
            } else if (!own) {
                reasons.push(`"${c.service}" is built from git and behind, but its own Auto update flag is off`);
            }
        } else if (c.status === "update" && !own) {
            reasons.push(`"${c.service}" has a new image, but its own Auto update flag is off`);
        }
    }
    return reasons.length > 0 ? reasons.join("; ") : null;
}

/** Bounds for the stored "last auto update" records (they live in the settings table). */
export const AUTO_LAST_MAX_ENTRIES = 200;
export const AUTO_LAST_MAX_MESSAGE = 400;

export function clampAutoMessage(message : string) : string {
    const m = scrub(message).replace(/\s+/g, " ").trim();
    return m.length > AUTO_LAST_MAX_MESSAGE ? m.slice(0, AUTO_LAST_MAX_MESSAGE - 3) + "..." : m;
}

/** Drop records of stacks that no longer exist, keep the newest AUTO_LAST_MAX_ENTRIES, clamp every message. */
export function boundAutoLast<T extends { at : number, message : string }>(last : Map<string, T>, existing : Set<string>) : Map<string, T> {
    const kept = [ ...last.entries() ].filter(([ name ]) => existing.has(name))
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, AUTO_LAST_MAX_ENTRIES);
    return new Map(kept.map(([ name, rec ]) => [ name, { ...rec,
        message: clampAutoMessage(rec.message) }]));
}

/** `apply` returns this when it did nothing because another action holds the stack */
export const SKIPPED = "__skipped__";

/**
 * Apply planned updates. The global switch and the flags are re-read for every stack right
 * before applying, so turning Auto update off (or a flag off) between plan and apply wins.
 */
export async function applyAutoUpdates(
    results : StackUpdateResult[],
    readGlobalOn : () => Promise<boolean>,
    readFlags : () => Promise<AutoUpdateFlags>,
    apply : (stack : string, services : string[], pullGit : boolean, buildServices : string[]) => Promise<string | void>,
    onError? : (stack : string, e : unknown) => void,
    rawOnResult? : (stack : string, record : { kind : "updated" | "failed" | "skipped", at : number, message : string }) => void,
) : Promise<string[]> {
    const applied : string[] = [];
    const onResult = rawOnResult && ((stack : string, record : { kind : "updated" | "failed" | "skipped", at : number, message : string }) => rawOnResult(stack, { ...record,
        message: clampAutoMessage(record.message) }));
    for (const result of results) {
        const globalOn = await readGlobalOn();
        if (globalOn !== true) {
            break;
        }
        const plan = planAutoUpdate(globalOn, await readFlags(), result);
        if (plan.services.length === 0 && !plan.pullGit) {
            const reason = explainNoPlan(await readFlags(), result);
            if (reason) {
                onResult?.(result.stack, { kind: "skipped",
                    at: Date.now(),
                    message: reason });
            }
            continue;
        }
        try {
            const message = await apply(result.stack, plan.services, plan.pullGit, plan.buildServices);
            if (message === SKIPPED) {
                onResult?.(result.stack, { kind: "skipped",
                    at: Date.now(),
                    message: "another action is running on this stack, will retry at the next check" });
                continue;
            }
            applied.push(result.stack);
            onResult?.(result.stack, { kind: "updated",
                at: Date.now(),
                message: message ?? "" });
        } catch (e) {
            onError?.(result.stack, e);
            onResult?.(result.stack, { kind: "failed",
                at: Date.now(),
                message: e instanceof Error ? e.message : String(e) });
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

/** A compose service name: letters, digits, dot, dash, underscore. Nothing that could become another argument. */
const SERVICE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The compose commands behind the per-container Update button: pull that service, then recreate
 * only that service. Always `--no-deps` with the one explicit service, never `--remove-orphans`.
 * A service that is not running is pulled and recreated with `up --no-start`, never started.
 */
export function buildServiceUpdateCommands(compose : (command : string, ...args : string[]) => string[], service : string, running : boolean) : string[][] {
    if (!SERVICE_NAME_RE.test(service)) {
        throw new Error("Invalid service name");
    }
    // A stopped service is recreated on the new image but not started: never start what the owner stopped
    return [ compose("pull", service), running ? compose("up", "-d", "--no-deps", service) : compose("up", "--no-start", "--no-deps", service) ];
}

/** "recreated": pulled and recreated, running. "recreated-stopped": pulled and recreated, still stopped. */
export type ServiceUpdateOutcome = "recreated" | "recreated-stopped";

/**
 * Update one service. Stops at the first failing command (exit code != 0), and only calls
 * `afterSuccess` (the re-check that clears the badge) when everything worked.
 */
export async function runServiceUpdate(opts : {
    compose : (command : string, ...args : string[]) => string[],
    service : string,
    isRunning : () => Promise<boolean>,
    run : (args : string[]) => Promise<number>,
    afterSuccess : () => Promise<void>,
}) : Promise<ServiceUpdateOutcome> {
    if (!SERVICE_NAME_RE.test(opts.service)) {
        throw new Error("Invalid service name");
    }
    const running = await opts.isRunning();
    const commands = buildServiceUpdateCommands(opts.compose, opts.service, running);
    for (const args of commands) {
        const code = await opts.run(args);
        if (code !== 0) {
            throw new Error(`Failed to update service ${opts.service} (${args.includes("pull") ? "pull" : "recreate"} failed). The container was not changed and its update badge stays, please check the terminal output for more information.`);
        }
    }
    await opts.afterSuccess();
    return running ? "recreated" : "recreated-stopped";
}
