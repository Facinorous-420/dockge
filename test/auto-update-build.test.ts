import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runStackAutoUpdate, spawnCapped, childEnv, failureTail, AutoUpdateRecord } from "../backend/auto-update";
import { applyAutoUpdates, attachGitBehind, buildAutoUpdateCommands, buildStackResult, emptyFlags, withFlag, ContainerUpdate } from "../backend/update-check-logic";
import { composeOptions } from "../backend/compose-options";
import { commandEnv } from "../backend/command-env";

const manual = (extra : string[] = [], env = { globalEnv: false,
    stackEnv: false }) => composeOptions("build", extra, env);
const compose = (c : string, ...a : string[]) => composeOptions(c, a, { globalEnv: true,
    stackEnv: true });

function fake(script : (cmd : string, args : string[]) => string | Error | undefined = () => undefined) {
    const calls : string[][] = [];
    const run = async (cmd : string, args : string[]) => {
        calls.push([ cmd, ...args ]);
        const r = script(cmd, args);
        if (r instanceof Error) {
            throw r;
        }
        if (r !== undefined) {
            return r;
        }
        if (args.includes("rev-parse")) {
            return "main\n";
        }
        if (args.includes("rev-list")) {
            return "0\t1\n";
        }
        if (args.includes("ps")) {
            return JSON.stringify({ Service: "app",
                State: "running" }) + "\n";
        }
        return "";
    };
    return { calls,
        run };
}

const opts = (run : (c : string, a : string[]) => Promise<string>) => ({ compose,
    run,
    stackDir: "/stk",
    plan: { services: [] as string[],
        buildServices: [ "app" ] },
    serviceRepos: new Map([[ "app", "app" ]]) });

test("a failing `docker buildx version` probe cannot block auto update: the build still runs and the stack reads updated", async () => {
    const f = fake((_c, a) => (a.includes("buildx") ? new Error("docker buildx version exited with code 1") : undefined));
    const local : ContainerUpdate = { service: "app",
        container: "s-app-1",
        image: "s-app",
        status: "local" };
    const containers = attachGitBehind([ local ], [{ repo: "app",
        behind: 1 }], { app: "app" });
    const result = buildStackResult("s", 1, containers, [{ repo: "app",
        behind: 1 }]);
    const flags = withFlag(withFlag(emptyFlags(), "container", "s", "app", true), "git", "s", null, true);
    const records : AutoUpdateRecord[] = [];
    await applyAutoUpdates([ result ], async () => true, async () => flags, (_s, _svc, _pull, build) => runStackAutoUpdate({ ...opts(f.run),
        plan: { services: [],
            buildServices: build } }), undefined, (_s, rec) => records.push(rec));
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, "updated", records[0].message);
    assert.ok(f.calls.some((c) => c.includes("build") && c.includes("app")));
    assert.ok(!f.calls.some((c) => c.includes("buildx")), "no buildx probe is run");
});

test("the auto update path in stack.ts has no buildx check any more", () => {
    const src = readFileSync(new URL("../backend/stack.ts", import.meta.url), "utf-8");
    assert.doesNotMatch(src, /buildx/i);
});

test("a failed build puts the real reason (the output tail) into the error", async () => {
    const out = [ "#1 [internal] load build definition", "#5 [3/4] RUN npm ci", "#5 ERROR: process \"/bin/sh -c npm ci\" did not complete successfully: exit code: 1",
        "------", " > [3/4] RUN npm ci:", "npm ERR! network request to https://user:tok3n@registry.example/x failed",
        "------", "failed to solve: process \"/bin/sh -c npm ci\" did not complete successfully: exit code: 1" ].join("\n");
    const f = fake((_c, a) => (a.includes("build") ? new Error("docker build exited with code 1: " + failureTail(out)) : undefined));
    await assert.rejects(runStackAutoUpdate(opts(f.run)), (e : Error) => {
        assert.match(e.message, /docker compose build failed/);
        assert.match(e.message, /failed to solve/);
        assert.doesNotMatch(e.message, /tok3n/);
        assert.doesNotMatch(e.message, /buildx/i);
        return true;
    });
    assert.ok(!f.calls.some((c) => c.includes("up")), "no up after a failed build");
});

test("spawnCapped: a real failing child shows the meaningful lines, not progress noise or credentials", async () => {
    const script = "console.error('#7 DONE 0.1s'); console.error('#8 CACHED'); console.error('ERROR: failed to solve: Dockerfile: no such file https://u:pw@h/x'); console.error('#9 DONE 0.0s'); console.error(''); process.exit(1)";
    await assert.rejects(spawnCapped(process.execPath, [ "-e", script ]), (e : Error) => {
        const reason = e.message.split("exited with code 1:")[1] ?? "";
        assert.match(reason, /failed to solve: Dockerfile: no such file/);
        assert.doesNotMatch(e.message, /pw@/);
        assert.doesNotMatch(reason, /DONE|CACHED/);
        return true;
    });
});

test("failureTail: keeps the last few meaningful lines, short; buildx only appears when the output says it", () => {
    const long = Array.from({ length: 40 }, (_, i) => `#${i} DONE 0.${i}s`).concat([ "error: one", "error: two", "error: three", "error: four", "error: five" ]).join("\n");
    const t = failureTail(long);
    assert.equal(t.split(" | ").length, 4);
    assert.match(t, /five/);
    assert.doesNotMatch(t, /one|DONE/);
    assert.doesNotMatch(failureTail("failed to solve: boom"), /buildx/i);
    assert.match(failureTail("ERROR: buildx failed with: boom"), /buildx/);
    assert.ok(failureTail("e".repeat(5000)).length <= 400);
    assert.equal(failureTail("\n\n"), "");
});

test("auto update's build command is exactly the manual path's compose options plus the service", () => {
    for (const env of [{ globalEnv: false,
        stackEnv: false }, { globalEnv: true,
        stackEnv: false }, { globalEnv: true,
        stackEnv: true }]) {
        const c = (cmd : string, ...a : string[]) => composeOptions(cmd, a, env);
        const cmds = buildAutoUpdateCommands(c, { services: [],
            buildServices: [ "app", "worker" ],
            running: new Set() });
        assert.deepEqual(cmds[0], [ ...composeOptions("build", [], env), "app", "worker" ]);
    }
    assert.deepEqual(manual([ "app" ]), [ "compose", "build", "app" ]);
    assert.deepEqual(composeOptions("build", [ "app" ], { globalEnv: true,
        stackEnv: true }), [ "compose", "--env-file", "../global.env", "--env-file", "./.env", "build", "app" ]);
});

test("the auto update children get the same environment the UI terminal gives docker; git only adds its no-prompt settings", async () => {
    assert.deepEqual(childEnv("docker"), commandEnv());
    assert.deepEqual(childEnv("env"), commandEnv());
    const g = childEnv("git");
    for (const k of [ "GIT_TERMINAL_PROMPT", "GIT_ASKPASS", "GIT_SSH_COMMAND" ]) {
        assert.ok(k in g);
        assert.ok(!(k in childEnv("docker")) || k in commandEnv(), k + " must not be added for docker");
    }
    // A real child: what it sees equals commandEnv()
    const seen = JSON.parse(await spawnCapped(process.execPath, [ "-p", "JSON.stringify(process.env)" ]));
    assert.deepEqual(seen, commandEnv());
    // And the terminal passes the very same function to the pty
    const term = readFileSync(new URL("../backend/terminal.ts", import.meta.url), "utf-8");
    assert.match(term, /env: commandEnv\(\)/);
});
