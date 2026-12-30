/**
 * The headless auto update runner. No Stack / database / socket imports, so it can be tested with a
 * fake command runner (and, for spawnCapped, with a real child process).
 */
import { spawn } from "child_process";
import path from "path";
import { buildAutoUpdateCommands, parseRunningServices } from "./update-check-logic";

/** What the last auto update of a stack did. Shown in the Dockge log and on the stack page. */
export interface AutoUpdateRecord {
    kind : "updated" | "failed" | "skipped";
    at : number;
    message : string;
}

/** Runs one command and returns its stdout. Rejects with a readable reason when the command fails. */
export type RunFn = (cmd : string, args : string[], cwd? : string) => Promise<string>;

const STDOUT_KEEP = 256 * 1024;
const STDERR_KEEP = 16 * 1024;
const REASON_MAX = 400;

/** Remove credentials from URLs ("https://user:token@host") before text goes to a log or the UI. */
export function scrub(text : string) : string {
    return text.replace(/:\/\/[^@\s/]+@/g, "://***@");
}

/**
 * Run a command to the end, whatever it prints. The previous runner used promisify-child-process with a
 * 200 KiB buffer, which SIGTERMs the child once stdout + stderr pass that size; a `docker compose build`
 * prints far more. Only the tail of the output is kept (stdout for parsing, stderr for the failure reason).
 */
export function spawnCapped(cmd : string, args : string[], cwd? : string) : Promise<string> {
    return new Promise((resolve, reject) => {
        let out = "";
        let err = "";
        const child = spawn(cmd, args, { cwd,
            stdio: [ "ignore", "pipe", "pipe" ] });
        child.stdout.setEncoding("utf-8");
        child.stderr.setEncoding("utf-8");
        child.stdout.on("data", (d : string) => {
            out = (out + d).slice(-STDOUT_KEEP);
        });
        child.stderr.on("data", (d : string) => {
            err = (err + d).slice(-STDERR_KEEP);
        });
        child.on("error", (e) => reject(new Error(scrub(`${cmd}: ${e.message}`))));
        child.on("close", (code, signal) => {
            if (code === 0) {
                resolve(out);
                return;
            }
            const tail = scrub((err.trim() || out.trim()).split("\n").slice(-4).join(" | ")).slice(-REASON_MAX);
            reject(new Error(scrub(`${cmd} ${args.find((a) => !a.startsWith("-") && a !== "safe.directory=*") ?? ""} ${signal ? "was killed by " + signal : "exited with code " + code}${tail ? ": " + tail : ""}`.replace(/\s+/g, " "))));
        });
    });
}

export interface RunnerOptions {
    compose : (command : string, ...args : string[]) => string[];
    run : RunFn;
    stackDir : string;
    plan : { services : string[], buildServices : string[] };
    /** service -> repo folder (relative to the stack folder) for services built from a git repo */
    serviceRepos : Map<string, string>;
}

const git = (...args : string[]) => [ "-c", "safe.directory=*", ...args ];
const why = (what : string, e : unknown) => new Error(`${what}: ${scrub(e instanceof Error ? e.message : String(e))}`.slice(0, REASON_MAX + 60));

/**
 * Apply one stack's plan. Git services: check the repo (clean, on a branch, not diverged), `git pull --ff-only`,
 * `compose build <services>`, `compose up -d --no-deps <services>`. Image services: `compose pull`, then `up -d --no-deps`.
 * Only the planned services are touched; never a bare up, never --remove-orphans. Throws with the reason on the
 * first problem and does nothing destructive after it. Returns a one line summary.
 */
export async function runStackAutoUpdate(opts : RunnerOptions) : Promise<string> {
    const { run, stackDir, plan } = opts;
    const buildServices = [ ...new Set(plan.buildServices) ];
    const notes : string[] = [];

    if (buildServices.length > 0) {
        const repos = [ ...new Set(buildServices.map((s) => opts.serviceRepos.get(s)).filter((r) : r is string => r !== undefined)) ];
        if (repos.length === 0) {
            throw new Error("no git repo found for " + buildServices.join(", "));
        }
        for (const repo of repos) {
            const dir = path.join(stackDir, repo);
            const dirty = (await run("git", git("status", "--porcelain", "--untracked-files=no"), dir).catch((e) => {
                throw why(`git status failed (${repo})`, e);
            })).trim();
            if (dirty) {
                throw new Error(`git repo "${repo}" has local changes, not pulling`);
            }
            const branch = (await run("git", git("rev-parse", "--abbrev-ref", "HEAD"), dir).catch((e) => {
                throw why(`git rev-parse failed (${repo})`, e);
            })).trim();
            if (branch === "HEAD") {
                throw new Error(`git repo "${repo}" is on a detached HEAD, not pulling`);
            }
            const [ ahead, behind ] = (await run("git", git("rev-list", "--left-right", "--count", "HEAD...@{u}"), dir).catch((e) => {
                throw why(`git rev-list failed (${repo})`, e);
            })).trim().split(/\s+/).map((n) => parseInt(n, 10));
            if (ahead > 0 && behind > 0) {
                throw new Error(`git repo "${repo}" has diverged from its upstream (${ahead} ahead, ${behind} behind), cannot fast-forward`);
            }
            if (behind > 0) {
                await run("git", git("pull", "--ff-only"), dir).catch((e) => {
                    throw why(`git pull failed (${repo})`, e);
                });
                notes.push(`pulled ${repo}`);
            }
        }
    }

    const ps = await run("docker", opts.compose("ps", "--format", "json"), stackDir).catch((e) => {
        throw why("docker compose ps failed", e);
    });
    const commands = buildAutoUpdateCommands(opts.compose, {
        services: plan.services,
        buildServices,
        running: parseRunningServices(ps),
    });
    for (const args of commands) {
        await run("docker", args, stackDir).catch((e) => {
            throw why(`docker compose ${args.find((a, i) => i > 0 && [ "pull", "build", "up" ].includes(a)) ?? ""} failed`, e);
        });
        notes.push(args.find((a) => [ "pull", "build", "up" ].includes(a)) as string);
    }
    const names = [ ...new Set([ ...plan.services, ...buildServices ]) ];
    return `${names.join(", ")}: ${notes.join(", ") || "nothing to do"}`;
}
