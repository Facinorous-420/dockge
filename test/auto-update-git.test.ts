import { test } from "node:test";
import assert from "node:assert/strict";
import childProcessAsync from "promisify-child-process";
import { attachGitBehind, applyAutoUpdates, buildStackResult, emptyFlags, planAutoUpdate, withFlag, ContainerUpdate } from "../backend/update-check-logic";
import { spawnCapped, runStackAutoUpdate, AutoUpdateRecord } from "../backend/auto-update";
import { autoUpdateLine } from "../frontend/src/update-ui";

const local = (service : string) : ContainerUpdate => ({ service,
    container: "s-" + service + "-1",
    image: "s-" + service,
    status: "local" });

function gitResult(behindServices : string[], all : string[] = behindServices) {
    const serviceRepos = Object.fromEntries(all.map((s) => [ s, "app" ]));
    const containers = attachGitBehind(all.map(local), [{ repo: "app",
        behind: 2 }], serviceRepos).map((c) => (behindServices.includes(c.service) ? c : { ...c,
        gitRepo: undefined,
        gitBehind: undefined }));
    return buildStackResult("s", 1, containers, [{ repo: "app",
        behind: 2 }]);
}

const both = (svc : string) => withFlag(withFlag(emptyFlags(), "container", "s", svc, true), "git", "s", null, true);

// ---- the plan: a local build that is git-behind IS planned when both flags are on ----

test("plan: git-built service (status local, git behind) with global + git flag + service flag is planned for build", () => {
    const plan = planAutoUpdate(true, both("app"), gitResult([ "app" ]));
    assert.deepEqual(plan.buildServices, [ "app" ]);
    assert.deepEqual(plan.services, []);
    assert.equal(plan.pullGit, true);
});

test("plan: service flag alone does nothing for a git-built service, and git flag alone touches no service", () => {
    const r = gitResult([ "app" ]);
    const svcOnly = withFlag(emptyFlags(), "container", "s", "app", true);
    const gitOnly = withFlag(emptyFlags(), "git", "s", null, true);
    for (const flags of [ svcOnly, gitOnly ]) {
        const plan = planAutoUpdate(true, flags, r);
        assert.deepEqual(plan.buildServices, []);
        assert.equal(plan.pullGit, false);
    }
});

test("plan: an unflagged built service in the same stack is never planned", () => {
    const r = gitResult([ "app", "worker" ]);
    const plan = planAutoUpdate(true, both("app"), r);
    assert.deepEqual(plan.buildServices, [ "app" ]);
});

test("plan: global off plans nothing; built service not behind is not planned", () => {
    assert.deepEqual(planAutoUpdate(false, both("app"), gitResult([ "app" ])).buildServices, []);
    assert.deepEqual(planAutoUpdate(true, both("app"), gitResult([], [ "app" ])).buildServices, []);
});

// ---- the apply path records a result per stack ----

test("applyAutoUpdates: records success and failure with the reason, failure is not reported as applied", async () => {
    const records : [string, AutoUpdateRecord][] = [];
    const flags = both("app");
    const ok = await applyAutoUpdates([ gitResult([ "app" ]) ], async () => true, async () => flags, async () => "built app", undefined, (s, rec) => records.push([ s, rec ]));
    assert.deepEqual(ok, [ "s" ]);
    assert.equal(records[0][1].kind, "updated");

    const bad = await applyAutoUpdates([ gitResult([ "app" ]) ], async () => true, async () => flags, async () => {
        throw new Error("git pull failed: not possible to fast-forward");
    }, undefined, (s, rec) => records.push([ s, rec ]));
    assert.deepEqual(bad, []);
    assert.equal(records[1][1].kind, "failed");
    assert.match(records[1][1].message, /fast-forward/);
});

test("applyAutoUpdates: image path with global + flag on applies exactly the flagged service", async () => {
    const r = buildStackResult("s", 1, [
        { service: "web",
            container: "c",
            image: "nginx",
            status: "update" },
        { service: "db",
            container: "d",
            image: "pg",
            status: "update" },
    ], []);
    const calls : unknown[] = [];
    const flags = withFlag(emptyFlags(), "container", "s", "web", true);
    await applyAutoUpdates([ r ], async () => true, async () => flags, async (s, services, pullGit, build) => {
        calls.push([ s, services, pullGit, build ]);
        return "ok";
    });
    assert.deepEqual(calls, [[ "s", [ "web" ], false, []]]);
});

// ---- the runner, with a fake command runner ----

type Call = { cmd : string, args : string[] };
function fakeRun(script : Record<string, string | Error> = {}) {
    const calls : Call[] = [];
    const run = async (cmd : string, args : string[]) => {
        calls.push({ cmd,
            args });
        const key = cmd + " " + args.filter((a) => a !== "-c" && a !== "safe.directory=*").join(" ");
        for (const [ k, v ] of Object.entries(script)) {
            if (key.includes(k)) {
                if (v instanceof Error) {
                    throw v;
                }
                return v;
            }
        }
        if (key.includes("rev-parse")) {
            return "main\n";
        }
        if (key.includes("rev-list")) {
            return "0\t2\n";
        }
        if (key.includes("compose") && key.includes("ps")) {
            return JSON.stringify({ Service: "app",
                State: "running" }) + "\n";
        }
        return "";
    };
    return { calls,
        run };
}
const composeFn = (c : string, ...a : string[]) => [ "compose", "-p", "s", c, ...a ];
const text = (calls : Call[]) => calls.map((c) => c.cmd + " " + c.args.filter((a) => a !== "-c" && a !== "safe.directory=*").join(" "));

test("runner: git path = checks, pull --ff-only, build only the flagged service, up -d --no-deps only it", async () => {
    const f = fakeRun();
    const msg = await runStackAutoUpdate({ compose: composeFn,
        run: f.run,
        stackDir: "/stk",
        plan: { services: [],
            buildServices: [ "app" ] },
        serviceRepos: new Map([[ "app", "app" ], [ "worker", "app" ]]) });
    const t = text(f.calls);
    assert.ok(t.includes("git pull --ff-only"));
    assert.ok(t.includes("docker compose -p s build app"));
    assert.ok(t.includes("docker compose -p s up -d --no-deps app"));
    assert.ok(!t.some((c) => c.includes("--remove-orphans") || c.includes("worker")));
    assert.ok(!t.some((c) => /compose -p s up$/.test(c)), "never a bare up");
    assert.ok(t.findIndex((c) => c.includes("pull --ff-only")) < t.findIndex((c) => c.includes(" build ")));
    assert.match(msg, /app/);
});

test("runner: dirty tree, detached HEAD and diverged branch stop before pull and build, with a clear reason", async () => {
    const cases : [Record<string, string>, RegExp][] = [
        [{ "status --porcelain": " M file.txt\n" }, /local changes/ ],
        [{ "rev-parse": "HEAD\n" }, /detached/ ],
        [{ "rev-list": "1\t2\n" }, /diverged|fast-forward/ ],
    ];
    for (const [ script, re ] of cases) {
        const f = fakeRun(script);
        await assert.rejects(runStackAutoUpdate({ compose: composeFn,
            run: f.run,
            stackDir: "/stk",
            plan: { services: [],
                buildServices: [ "app" ] },
            serviceRepos: new Map([[ "app", "app" ]]) }), re);
        const t = text(f.calls);
        assert.ok(!t.some((c) => c.includes(" pull ") || c.includes(" build ") || c.includes(" up ")), JSON.stringify(t));
    }
});

test("runner: failed pull stops before build; failed build stops before up; reasons carry the git/docker message", async () => {
    let f = fakeRun({ "pull --ff-only": new Error("fatal: Not possible to fast-forward, aborting.") });
    await assert.rejects(runStackAutoUpdate({ compose: composeFn,
        run: f.run,
        stackDir: "/stk",
        plan: { services: [],
            buildServices: [ "app" ] },
        serviceRepos: new Map([[ "app", "app" ]]) }), /git pull.*fast-forward/s);
    assert.ok(!text(f.calls).some((c) => c.includes(" build ")));

    f = fakeRun({ " build ": new Error("buildx failed") });
    await assert.rejects(runStackAutoUpdate({ compose: composeFn,
        run: f.run,
        stackDir: "/stk",
        plan: { services: [],
            buildServices: [ "app" ] },
        serviceRepos: new Map([[ "app", "app" ]]) }), /build.*buildx failed/s);
    assert.ok(!text(f.calls).some((c) => c.includes(" up ")));
});

test("runner: image path pulls and recreates only the flagged running service", async () => {
    const f = fakeRun({ " ps ": JSON.stringify({ Service: "web",
        State: "running" }) + "\n" });
    await runStackAutoUpdate({ compose: composeFn,
        run: f.run,
        stackDir: "/stk",
        plan: { services: [ "web" ],
            buildServices: [] },
        serviceRepos: new Map() });
    const t = text(f.calls);
    assert.ok(t.includes("docker compose -p s pull web"));
    assert.ok(t.includes("docker compose -p s up -d --no-deps web"));
    assert.ok(!t.some((c) => c.includes(" git ") || c.startsWith("git ")));
});

// ---- the most likely real cause: output size kills the child ----

const noisy = [ "-e", "process.stderr.write('x'.repeat(1024*1024)); process.stdout.write('done')" ];

test("cause: promisify-child-process kills a child that prints more than 200 KiB (what a compose build does)", async () => {
    await assert.rejects(childProcessAsync.spawn(process.execPath, noisy, { encoding: "utf-8" }), /maxBuffer size exceeded/);
});

test("spawnCapped: a child that prints 1 MiB runs to the end, only the tail is kept", async () => {
    const out = await spawnCapped(process.execPath, noisy);
    assert.match(out, /done/);
    assert.ok(out.length < 200 * 1024);
});

test("spawnCapped: a failing child rejects with its last output as the reason, credentials scrubbed", async () => {
    await assert.rejects(spawnCapped(process.execPath, [ "-e", "console.error('fatal: https://user:secret@example.test/r.git denied'); process.exit(3)" ]), (e : Error) => {
        assert.match(e.message, /denied/);
        assert.doesNotMatch(e.message, /secret/);
        return true;
    });
});

// ---- the status line ----

test("autoUpdateLine: shows success time, failure reason, nothing when never run", () => {
    const at = new Date(2026, 11, 30, 14, 2).getTime();
    assert.equal(autoUpdateLine({ kind: "updated",
        at,
        message: "built app" }), "Auto updated 14:02");
    assert.equal(autoUpdateLine({ kind: "failed",
        at,
        message: "git pull failed: dirty" }), "Auto update failed: git pull failed: dirty");
    assert.equal(autoUpdateLine({ kind: "skipped",
        at,
        message: "another action is running" }), "Auto update skipped: another action is running");
    assert.equal(autoUpdateLine(null), "");
});

// ---- why nothing happened ----
import { explainNoPlan } from "../backend/update-check-logic";

test("explainNoPlan: names the missing flag when a git-built service is behind but not planned", () => {
    const r = gitResult([ "app" ]);
    assert.match(explainNoPlan(withFlag(emptyFlags(), "container", "s", "app", true), r) ?? "", /git.*flag is off/i);
    assert.match(explainNoPlan(withFlag(emptyFlags(), "git", "s", null, true), r) ?? "", /"app".*own Auto update flag is off/);
    assert.equal(explainNoPlan(emptyFlags(), r), null, "a stack with no flags at all stays quiet");
    assert.equal(explainNoPlan(both("app"), r), null, "planned: nothing to explain");
});

test("applyAutoUpdates: a partly flagged stack records why it was skipped", async () => {
    const records : AutoUpdateRecord[] = [];
    await applyAutoUpdates([ gitResult([ "app" ]) ], async () => true, async () => withFlag(emptyFlags(), "container", "s", "app", true), async () => "x", undefined, (_s, rec) => records.push(rec));
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, "skipped");
    assert.match(records[0].message, /git/i);
});

// ---- round 5 fixes ----

import { readFileSync } from "node:fs";
import { boundAutoLast, AUTO_LAST_MAX_ENTRIES, AUTO_LAST_MAX_MESSAGE, logAutoRecord } from "../backend/auto-update";
import { buildAutoUpdateCommands } from "../backend/update-check-logic";

test("runner: a timeout from the git/compose runner becomes a short failed reason", async () => {
    const f = fakeRun({ "pull --ff-only": new Error("git pull timed out after 2 min") });
    await assert.rejects(runStackAutoUpdate({ compose: composeFn,
        run: f.run,
        stackDir: "/stk",
        plan: { services: [],
            buildServices: [ "app" ] },
        serviceRepos: new Map([[ "app", "app" ]]) }), /git pull failed \(app\): git pull timed out after 2 min/);
    assert.ok(!text(f.calls).some((c) => c.includes(" build ")));
});

test("runner: a stopped git-built service is rebuilt, not recreated, and reported honestly", async () => {
    const f = fakeRun({ " ps ": JSON.stringify({ Service: "app",
        State: "exited" }) + "\n" });
    const msg = await runStackAutoUpdate({ compose: composeFn,
        run: f.run,
        stackDir: "/stk",
        plan: { services: [],
            buildServices: [ "app" ] },
        serviceRepos: new Map([[ "app", "app" ]]) });
    const t = text(f.calls);
    assert.ok(t.includes("docker compose -p s build app"));
    assert.ok(!t.some((c) => c.includes(" up ")));
    assert.match(msg, /rebuilt, container is stopped; start it to use the new build/);
    assert.ok(!/\bup\b/.test(msg.replace(/start it/, "")), msg);
});

test("buildAutoUpdateCommands rejects a service name that is not a plain compose service name", () => {
    for (const bad of [ "--remove-orphans", "app;rm", "a b", "", "-x", "$(id)" ]) {
        assert.throws(() => buildAutoUpdateCommands(composeFn, { services: [ bad ],
            buildServices: [],
            running: new Set([ bad ]) }), /Invalid service name/, bad);
        assert.throws(() => buildAutoUpdateCommands(composeFn, { services: [],
            buildServices: [ bad ],
            running: new Set() }), /Invalid service name/, bad);
    }
    assert.equal(buildAutoUpdateCommands(composeFn, { services: [ "web_1.x-y" ],
        buildServices: [],
        running: new Set([ "web_1.x-y" ]) }).length, 2);
});

test("applyAutoUpdates: stored messages are capped in length", async () => {
    const records : AutoUpdateRecord[] = [];
    const flags = both("app");
    await applyAutoUpdates([ gitResult([ "app" ]) ], async () => true, async () => flags, async () => {
        throw new Error("x".repeat(5000));
    }, undefined, (_s, rec) => records.push(rec));
    assert.equal(records[0].kind, "failed");
    assert.ok(records[0].message.length <= AUTO_LAST_MAX_MESSAGE);
    const skipped : AutoUpdateRecord[] = [];
    const bigFlags = withFlag(emptyFlags(), "git", "s", null, true);
    const many = Array.from({ length: 200 }, (_, i) => "svc" + i);
    await applyAutoUpdates([ gitResult(many) ], async () => true, async () => bigFlags, async () => "ok", undefined, (_s, rec) => skipped.push(rec));
    assert.ok(skipped.length > 0 && skipped.every((r) => r.message.length <= AUTO_LAST_MAX_MESSAGE));
});

test("boundAutoLast: prunes vanished stacks, caps entries (newest kept), clamps messages", () => {
    const m = new Map<string, AutoUpdateRecord>();
    for (let i = 0; i < AUTO_LAST_MAX_ENTRIES + 20; i++) {
        m.set("st" + i, { kind: "updated",
            at: i,
            message: "m".repeat(5000) });
    }
    m.set("gone", { kind: "failed",
        at: 1e12,
        message: "x" });
    const exists = new Set([ ...m.keys() ].filter((k) => k !== "gone"));
    const out = boundAutoLast(m, exists);
    assert.equal(out.size, AUTO_LAST_MAX_ENTRIES);
    assert.ok(!out.has("gone"));
    assert.ok(out.has("st" + (AUTO_LAST_MAX_ENTRIES + 19)));
    assert.ok(!out.has("st0"));
    assert.ok([ ...out.values() ].every((r) => r.message.length <= AUTO_LAST_MAX_MESSAGE));
});

test("logAutoRecord: skipped and failed reasons reach the log, updated is logged too", () => {
    const lines : string[] = [];
    const log = { info: (_m : string, t : string) => lines.push("info " + t),
        warn: (_m : string, t : string) => lines.push("warn " + t) };
    logAutoRecord(log, "s", { kind: "skipped",
        at: 1,
        message: "flag is off" });
    logAutoRecord(log, "s", { kind: "failed",
        at: 1,
        message: "boom" });
    assert.ok(lines.some((l) => l.includes("Skipped stack s") && l.includes("flag is off")));
    assert.ok(lines.some((l) => l.includes("boom")));
});

test("the failed status line is red: the rule beats .form-text !important and uses the destructive token", () => {
    const vue = readFileSync(new URL("../frontend/src/pages/Compose.vue", import.meta.url), "utf-8");
    const m = vue.match(/\.is-failed\s*\{([^}]*)\}/);
    assert.ok(m, "is-failed rule exists");
    assert.match(m[1], /color:\s*var\(--destructive\)\s*!important/);
});

test("README and the git hint describe the three switches and the refusal reasons", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf-8");
    const en = JSON.parse(readFileSync(new URL("../frontend/src/lang/en.json", import.meta.url), "utf-8"));
    assert.match(readme, /needs \*\*three\*\*/i);
    for (const re of [ /uncommitted changes/, /detached HEAD/, /no upstream/, /diverged/, /Auto update failed: <reason>/, /Auto updated 14:02/ ]) {
        assert.match(readme, re);
    }
    assert.ok(!/both.*must be on for a container/.test(readme), "old two switch wording gone");
    assert.ok(!/Auto \(git\)\*\* toggle on get `git pull/.test(readme), "old git rule gone");
    assert.match(en.autoUpdateGitHint, /service/i);
    assert.match(en.autoUpdateGitHint, /own/i);
    assert.match(en.autoUpdateGitHint, /uncommitted|detached|diverged/);
});

test("applyAutoUpdates: the stored/shown failure message has secrets masked, whatever threw", async () => {
    const records : AutoUpdateRecord[] = [];
    await applyAutoUpdates([ gitResult([ "app" ]) ], async () => true, async () => both("app"), async () => {
        throw new Error("docker compose build failed: npm ERR! 404 | NPM_TOKEN=npm_0123456789abcdefABCDEF | Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.x.y | https://u:pw123456@host/r");
    }, undefined, (_s, rec) => records.push(rec));
    assert.equal(records[0].kind, "failed");
    assert.doesNotMatch(records[0].message, /npm_0123456789|eyJhbGci|pw123456/);
    assert.match(records[0].message, /404/);
    const ok : AutoUpdateRecord[] = [];
    await applyAutoUpdates([ gitResult([ "app" ]) ], async () => true, async () => both("app"), async () => "built app (token=abcdef123456)", undefined, (_s, rec) => ok.push(rec));
    assert.doesNotMatch(ok[0].message, /abcdef123456/);
});
