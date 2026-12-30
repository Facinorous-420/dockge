/**
 * The headless auto update runner. No Stack / database / socket imports, so it can be tested with a
 * fake command runner (and, for spawnCapped, with a real child process).
 */
import { spawn } from "child_process";
import path from "path";
import { commandEnv } from "./command-env";
import { scrub } from "./scrub";
import { AUTO_LAST_MAX_ENTRIES, AUTO_LAST_MAX_MESSAGE, boundAutoLast, buildAutoUpdateCommands, parseRunningServices } from "./update-check-logic";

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

export { scrub };

const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]/g;
/** Build progress lines (BuildKit "#7 DONE 0.1s", "#8 CACHED", "#9 [internal] ...", "#4 sha256:...") say nothing about why a build failed. */
const NOISE_RE = /^#\d+\s+(DONE|CACHED|\[|sha256:|resolve |transferring |exporting |naming |unpacking |extracting )/;
/** BuildKit prefixes RUN output with "#5 0.613 ": step number and seconds. The text after it is what says why the build failed. */
const BUILDKIT_PREFIX_RE = /^#\d+\s+(?:\d+(?:\.\d+)?(?:\s+|$))?/;
const REASON_RE = /error|failed|denied|not found|no such|cannot|unable|fatal|unauthorized|refused|timeout|timed out|exit code/i;

/**
 * The last few meaningful lines of a command's output, joined with " | ", for the stack page and the log.
 * Strips colour codes, blank lines, build progress noise and URL credentials. Lines that look like an error
 * win over the plain last lines. Nothing is added: "buildx" shows up only if the output itself says it.
 */
export function failureTail(output : string, lines = 4) : string {
    const all = scrub(output.replace(ANSI_RE, "")).split(/\r\n|\r|\n/)
        .map((l) => l.trim())
        .filter((l) => !NOISE_RE.test(l))
        .map((l) => l.replace(BUILDKIT_PREFIX_RE, "").trim())
        .filter((l) => l && !/^-{3,}$/.test(l));
    const errors = all.filter((l) => REASON_RE.test(l));
    return (errors.length > 0 ? errors : all).slice(-lines).join(" | ").slice(-REASON_MAX);
}

/**
 * The environment of an auto update child. Docker/compose get exactly what the UI terminal gives them
 * (commandEnv); only git gets extra settings so it can never wait for a password or a host key prompt.
 */
export function childEnv(cmd : string) : Record<string, string> {
    const env = commandEnv();
    if (cmd !== "git") {
        return env;
    }
    return { ...env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "true",
        GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || "ssh -o BatchMode=yes" };
}

/** Hard limits per command, so a hung git pull or a stuck build can never block the update checker forever. */
export const GIT_TIMEOUT_MS = 2 * 60 * 1000;
export const COMPOSE_TIMEOUT_MS = 10 * 60 * 1000;
export const BUILD_TIMEOUT_MS = 30 * 60 * 1000;
/** After SIGTERM the process group gets this long before SIGKILL. */
export const KILL_GRACE_MS = 5000;

/** The limit for one command: git 2 min, compose build 30 min, other compose commands 10 min. */
export function commandTimeoutMs(cmd : string, args : string[]) : number {
    if (cmd === "git") {
        return GIT_TIMEOUT_MS;
    }
    return args.includes("build") ? BUILD_TIMEOUT_MS : COMPOSE_TIMEOUT_MS;
}

/** Options of docker compose / git that take a separate value, so the value is not mistaken for the command. */
const VALUE_OPTIONS = new Set([ "--env-file", "-f", "--file", "-p", "--project-name", "--profile", "--project-directory", "--parallel", "-c", "-C" ]);

/** The command word of a docker compose / git argument list: skips options and their values (`--env-file ../global.env`). */
export function verbOf(args : string[]) : string {
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (VALUE_OPTIONS.has(a)) {
            i++;
        } else if (!a.startsWith("-") && a !== "compose") {
            return a;
        }
    }
    return "";
}

/** Short reason for a command that hit its limit, e.g. "git pull timed out after 2 min". */
export function describeTimeout(cmd : string, args : string[], ms : number) : string {
    const min = ms / 60000;
    const label = Number.isInteger(min) ? String(min) : min.toFixed(1);
    const unit = ms < 1000 ? `${ms} ms` : ms < 60000 ? `${Math.round(ms / 1000)} s` : `${label} min`;
    return scrub(`${cmd} ${verbOf(args)} timed out after ${unit}`.replace(/\s+/g, " "));
}

export interface SpawnOptions {
    timeoutMs? : number;
    killGraceMs? : number;
}

/**
 * Run a command to the end, whatever it prints. The previous runner used promisify-child-process with a
 * 200 KiB buffer, which SIGTERMs the child once stdout + stderr pass that size; a `docker compose build`
 * prints far more. Only the tail of the output is kept (stdout for parsing, stderr for the failure reason).
 * The child runs in its own process group; at the timeout the whole group gets SIGTERM, then SIGKILL after
 * a grace period, and the promise rejects whether or not the pipes ever close. Git can never prompt.
 */
export function spawnCapped(cmd : string, args : string[], cwd? : string, options : SpawnOptions = {}) : Promise<string> {
    const timeoutMs = options.timeoutMs ?? commandTimeoutMs(cmd, args);
    const graceMs = options.killGraceMs ?? KILL_GRACE_MS;
    return new Promise((resolve, reject) => {
        let out = "";
        let err = "";
        let settled = false;
        let timedOut = false;
        const timers : NodeJS.Timeout[] = [];
        const done = (fn : () => void) => {
            if (settled) {
                return;
            }
            settled = true;
            timers.forEach(clearTimeout);
            fn();
        };
        const child = spawn(cmd, args, { cwd,
            detached: true,
            env: childEnv(cmd),
            stdio: [ "ignore", "pipe", "pipe" ] });
        const killGroup = (signal : NodeJS.Signals) => {
            try {
                if (child.pid) {
                    process.kill(-child.pid, signal);
                }
            } catch {
                // already gone
            }
        };
        timers.push(setTimeout(() => {
            timedOut = true;
            killGroup("SIGTERM");
            timers.push(setTimeout(() => {
                killGroup("SIGKILL");
                // Do not wait for pipes a stray grandchild may keep open
                child.stdout?.destroy();
                child.stderr?.destroy();
                done(() => reject(new Error(describeTimeout(cmd, args, timeoutMs))));
            }, graceMs));
        }, timeoutMs));
        child.stdout.setEncoding("utf-8");
        child.stderr.setEncoding("utf-8");
        child.stdout.on("data", (d : string) => {
            out = (out + d).slice(-STDOUT_KEEP);
        });
        child.stderr.on("data", (d : string) => {
            err = (err + d).slice(-STDERR_KEEP);
        });
        child.on("error", (e) => done(() => reject(new Error(scrub(`${cmd}: ${e.message}`)))));
        child.on("close", (code, signal) => {
            if (timedOut) {
                // The leader exited after SIGTERM; make sure nothing in the group survives
                killGroup("SIGKILL");
                done(() => reject(new Error(describeTimeout(cmd, args, timeoutMs))));
                return;
            }
            if (code === 0) {
                done(() => resolve(out));
                return;
            }
            const tail = failureTail(err.trim() || out.trim());
            done(() => reject(new Error(scrub(`${cmd} ${verbOf(args)} ${signal ? "was killed by " + signal : "exited with code " + code}${tail ? ": " + tail : ""}`.replace(/\s+/g, " ")))));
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
    const running = parseRunningServices(ps);
    const commands = buildAutoUpdateCommands(opts.compose, {
        services: plan.services,
        buildServices,
        running,
    });
    for (const args of commands) {
        await run("docker", args, stackDir).catch((e) => {
            throw why(`docker compose ${args.find((a, i) => i > 0 && [ "pull", "build", "up" ].includes(a)) ?? ""} failed`, e);
        });
        notes.push(args.find((a) => [ "pull", "build", "up" ].includes(a)) as string);
    }
    const names = [ ...new Set([ ...plan.services, ...buildServices ]) ];
    for (const s of buildServices.filter((b) => !running.has(b))) {
        notes.push(`"${s}" rebuilt, container is stopped; start it to use the new build`);
    }
    return `${names.join(", ")}: ${notes.join(", ") || "nothing to do"}`;
}

export { AUTO_LAST_MAX_ENTRIES, AUTO_LAST_MAX_MESSAGE, boundAutoLast };

/** Minimal logger shape so the line format can be tested without the Dockge logger. */
interface LogLike {
    info : (module : string, text : string) => void;
    warn : (module : string, text : string) => void;
}

/** One log line per recorded result: updated and skipped at info, failed at warn. Messages are already scrubbed. */
export function logAutoRecord(log : LogLike, stack : string, record : AutoUpdateRecord) : void {
    if (record.kind === "failed") {
        log.warn("auto-update", `Auto update failed for stack ${stack}: ${record.message}`);
    } else if (record.kind === "skipped") {
        log.info("auto-update", `Skipped stack ${stack}: ${record.message}`);
    } else {
        log.info("auto-update", `Updated stack ${stack}: ${record.message}`);
    }
}
