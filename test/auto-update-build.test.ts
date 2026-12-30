import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runStackAutoUpdate, spawnCapped, childEnv, failureTail, scrub, describeTimeout, AutoUpdateRecord } from "../backend/auto-update";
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

test("the auto update children get the process environment (as docker does from the UI terminal); git only adds its no-prompt settings", async () => {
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
    // The pty gets no env option, so node-pty uses (and sanitises) process.env as before this PR (see terminal-env.test.ts)
    const term = readFileSync(new URL("../backend/terminal.ts", import.meta.url), "utf-8");
    assert.doesNotMatch(term, /commandEnv/);
});

// ---- review round 1 (PR #23): BuildKit lines, secrets, CR, verb ----

const BUILDKIT_FAIL = [
    "#1 [internal] load build definition from Dockerfile",
    "#1 transferring dockerfile: 214B done",
    "#1 DONE 0.0s",
    "#5 [3/5] RUN npm ci",
    "#5 0.612 npm ERR! code E404",
    "#5 0.613 npm ERR! 404 Not Found - GET https://registry.npmjs.org/left-padz - Not found",
    "#5 1.204 npm ERR! A complete log of this run can be found in: /root/.npm/_logs/x-debug.log",
    "#5 ERROR: process \"/bin/sh -c npm ci\" did not complete successfully: exit code: 1",
    "------",
    " > [3/5] RUN npm ci:",
    "0.613 npm ERR! 404 Not Found - GET https://registry.npmjs.org/left-padz - Not found",
    "------",
    "Dockerfile:4",
    "failed to solve: process \"/bin/sh -c npm ci\" did not complete successfully: exit code: 1",
].join("\n");

test("failureTail: keeps the RUN output of a BuildKit failure (without the #N <secs> prefix), drops pure progress lines", () => {
    const t = failureTail(BUILDKIT_FAIL, 8);
    assert.match(t, /npm ERR! 404 Not Found/);
    assert.match(t, /did not complete successfully: exit code: 1/);
    assert.doesNotMatch(t, /#\d+/);
    assert.doesNotMatch(t, /DONE|transferring|load build definition/);
    // progress-only output stays empty
    assert.equal(failureTail("#1 DONE 0.0s\n#2 CACHED\n#3 [internal] load metadata\n#4 sha256:abc 1MB / 2MB 0.3s\n#5 0.4"), "");
});

test("failureTail: CR-only progress is split into lines", () => {
    assert.equal(failureTail("pulling 10%\rpulling 50%\rerror: layer denied"), "error: layer denied");
    assert.equal(failureTail("a\rb\rc"), "a | b | c");
});

test("scrub: masks every credential form, keeps the key", () => {
    const cases : [string, RegExp[]][] = [
        [ "clone https://user:s3cr3tpass@github.com/o/r.git failed", [ /s3cr3tpass/ ]],
        [ "clone https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/o/r failed", [ /ghp_abcdef/ ]],
        [ "fetch ?token=abc123DEF456ghi789 failed", [ /abc123DEF456ghi789/ ]],
        [ "NPM_TOKEN=npm_0123456789abcdefABCDEF npm ci", [ /npm_0123456789/ ]],
        [ "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig-nature", [ /eyJhbGci/ ]],
        [ "curl -H \"Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.x.y\" url", [ /eyJhbGci/ ]],
        [ "Authorization: Basic dXNlcjpwYXNzd29yZA==", [ /dXNlcjpw/ ]],
        [ "got Bearer abcdef0123456789abcdef", [ /abcdef0123456789/ ]],
        [ "DB_PASSWORD=hunter2hunter2 and passwd: p4ssw0rd!x", [ /hunter2/, /p4ssw0rd/ ]],
        [ "client_secret=0123456789abcdef0123456789abcdef0123", [ /0123456789abcdef/ ]],
        [ "api_key=AKIA1234567890ABCDEF apikey: deadbeefdeadbeefdeadbeef", [ /AKIA1234/, /deadbeef/ ]],
        [ "{\"token\": \"abc.def.ghi\", \"x\": 1}", [ /abc\.def\.ghi/ ]],
        [ "docker login --password hunter22hunter22 --token abcd1234efgh", [ /hunter22/, /abcd1234/ ]],
        [ "AUTH=Zm9vOmJhcmJhemJheg==", [ /Zm9vOmJh/ ]],
    ];
    for (const [ input, secrets ] of cases) {
        const out = scrub(input);
        for (const re of secrets) {
            assert.doesNotMatch(out, re, `${input} -> ${out}`);
        }
        assert.match(out, /\*\*\*/);
    }
    assert.match(scrub("NPM_TOKEN=abc12345678"), /^NPM_TOKEN=\*\*\*/);
    // ordinary text is untouched
    for (const s of [ "npm ERR! 404 Not Found - GET https://registry.npmjs.org/left-padz", "error: unauthorized: access denied", "Basic information about the author", "git pull failed: not possible to fast-forward", "exit code: 1" ]) {
        assert.equal(scrub(s), s);
    }
});

test("failureTail masks secrets in build output", () => {
    const t = failureTail("#5 0.2 npm ERR! 404 Not Found\n#5 0.3 npm config set //registry/:_authToken=npm_0123456789abcdefABCDEF\n#5 ERROR: exit code: 1\nNPM_TOKEN=abcdef123456");
    assert.doesNotMatch(t, /npm_0123456789|abcdef123456/);
    assert.match(t, /404 Not Found/);
});

test("describeTimeout names the real compose verb even with --env-file ../global.env", () => {
    const args = composeOptions("build", [ "app" ], { globalEnv: true,
        stackEnv: true });
    assert.equal(describeTimeout("docker", args, 30 * 60 * 1000), "docker build timed out after 30 min");
    assert.equal(describeTimeout("docker", composeOptions("up", [ "-d", "--no-deps", "app" ], { globalEnv: true,
        stackEnv: false }), 600000), "docker up timed out after 10 min");
    assert.equal(describeTimeout("git", [ "-c", "safe.directory=*", "pull", "--ff-only" ], 120000), "git pull timed out after 2 min");
});
