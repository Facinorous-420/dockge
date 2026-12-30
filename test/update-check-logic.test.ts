import { test } from "node:test";
import assert from "node:assert/strict";
import {
    buildStackResult, checkContainers, checkGitRepo, compareDigests, describeUpdates, emptyFlags,
    isCheckDue, normalizeIntervalHours, parseComposePs, planAutoUpdate, withFlag, ExecFn,
    buildAutoUpdateCommands, parseRunningServices,
} from "../backend/update-check-logic";

const A = "sha256:" + "a".repeat(64);
const B = "sha256:" + "b".repeat(64);

/** Fake docker: container id -> [local repo digests], image ref -> remote digest */
function fakeExec(local : Record<string, string[]>, remote : Record<string, string>) : ExecFn {
    return async (cmd, args) => {
        if (cmd === "docker" && args[0] === "inspect") {
            return "sha256:img-" + args[args.length - 1] + "\n";
        }
        if (cmd === "docker" && args[0] === "image") {
            const id = args[args.length - 1].replace("sha256:img-", "");
            return JSON.stringify(local[id] ?? []);
        }
        if (cmd === "docker" && args[0] === "buildx") {
            const r = remote[args[3]];
            if (!r) {
                throw new Error("manifest unknown");
            }
            return JSON.stringify(r);
        }
        throw new Error("unexpected " + cmd + " " + args.join(" "));
    };
}

test("compareDigests: matching digest is current, different is update", () => {
    assert.equal(compareDigests([ "nginx@" + A ], A), "current");
    assert.equal(compareDigests([ "nginx@" + A ], B), "update");
});

test("checkContainers flags only the container whose remote digest moved", async () => {
    const rows = parseComposePs(JSON.stringify([
        { Service: "web",
            Name: "s-web-1",
            Image: "nginx:1",
            ID: "c1" },
        { Service: "db",
            Name: "s-db-1",
            Image: "postgres:16",
            ID: "c2" },
    ]));
    const res = await checkContainers(fakeExec({ c1: [ "nginx@" + A ],
        c2: [ "postgres@" + A ] }, { "nginx:1": B,
        "postgres:16": A }), rows, "/tmp");
    assert.deepEqual(res.map((c) => [ c.service, c.status ]), [[ "web", "update" ], [ "db", "current" ]]);
});

test("checkContainers skips locally built and digest-pinned images, and reports registry errors as error", async () => {
    const rows = parseComposePs([
        JSON.stringify({ Service: "app",
            Name: "a",
            Image: "local-app",
            ID: "c1" }),
        JSON.stringify({ Service: "pin",
            Name: "p",
            Image: "x@" + A,
            ID: "c2" }),
        JSON.stringify({ Service: "gone",
            Name: "g",
            Image: "ghost:1",
            ID: "c3" }),
    ].join("\n"));
    const res = await checkContainers(fakeExec({ c1: [],
        c3: [ "ghost@" + A ] }, {}), rows, "/tmp");
    assert.deepEqual(res.map((c) => c.status), [ "skipped", "skipped", "error" ]);
    assert.equal(buildStackResult("s", 1, res, []).updateAvailable, false);
});

test("checkGitRepo counts commits behind and never throws", async () => {
    const ok : ExecFn = async (cmd, args) => (args.includes("rev-list") ? "3\n" : "");
    assert.deepEqual(await checkGitRepo(ok, ".", "/x"), { repo: ".",
        behind: 3 });
    const bad : ExecFn = async () => {
        throw new Error("no upstream configured");
    };
    const r = await checkGitRepo(bad, ".", "/x");
    assert.equal(r.behind, 0);
    assert.match(r.error ?? "", /no upstream/);
});

test("describeUpdates names containers and git", () => {
    const r = buildStackResult("s", 1, [{ service: "web",
        container: "c",
        image: "i",
        status: "update" }], [{ repo: "app",
        behind: 2 }]);
    assert.equal(describeUpdates(r), "New image: web; Git behind: app (2)");
    assert.equal(describeUpdates(buildStackResult("s", 1, [], [])), "");
    assert.equal(describeUpdates(undefined), "");
});

test("interval defaults to 6h and rejects bad values; isCheckDue honours it", () => {
    assert.equal(normalizeIntervalHours(undefined), 6);
    assert.equal(normalizeIntervalHours(0), 6);
    assert.equal(normalizeIntervalHours("abc"), 6);
    assert.equal(normalizeIntervalHours(12), 12);
    const h = 3600 * 1000;
    assert.equal(isCheckDue(null, 1000, 6), true);
    assert.equal(isCheckDue(0 + 1, 1 + 5 * h, undefined), false);
    assert.equal(isCheckDue(1, 1 + 6 * h, undefined), true);
});

test("planAutoUpdate: nothing unless global is on, and only flagged containers", () => {
    const result = buildStackResult("s", 1, [
        { service: "web",
            container: "c",
            image: "i",
            status: "update" },
        { service: "db",
            container: "d",
            image: "j",
            status: "update" },
    ], [{ repo: ".",
        behind: 1 }]);
    let flags = withFlag(emptyFlags(), "container", "s", "web", true);
    flags = withFlag(flags, "git", "s", null, true);

    assert.deepEqual(planAutoUpdate(false, flags, result), { services: [],
        pullGit: false });
    assert.deepEqual(planAutoUpdate(true, emptyFlags(), result), { services: [],
        pullGit: false });
    assert.deepEqual(planAutoUpdate(true, flags, result), { services: [ "web" ],
        pullGit: true });
});

test("withFlag toggles on and off without mutating the input", () => {
    const base = emptyFlags();
    const on = withFlag(base, "container", "s", "web", true);
    assert.deepEqual(base.containers, {});
    assert.deepEqual(on.containers, { "s/web": true });
    assert.deepEqual(withFlag(on, "container", "s", "web", false).containers, {});
    assert.throws(() => withFlag(base, "container", "s", null, true));
});

const compose = (...a : [string, ...string[]]) => [ "compose", "-p", "demo", ...a ];

test("buildAutoUpdateCommands: image path touches only flagged running services, --no-deps, no --remove-orphans", () => {
    const cmds = buildAutoUpdateCommands(compose, { services: [ "web", "db" ],
        buildServices: [],
        running: new Set([ "web", "db", "cache" ]) });
    assert.deepEqual(cmds, [
        [ "compose", "-p", "demo", "pull", "web", "db" ],
        [ "compose", "-p", "demo", "up", "-d", "--no-deps", "web", "db" ],
    ]);
    assert.ok(!cmds.flat().includes("--remove-orphans"));
});

test("buildAutoUpdateCommands: git path builds and recreates only the repo build services", () => {
    const cmds = buildAutoUpdateCommands(compose, { services: [],
        buildServices: [ "app" ],
        running: new Set([ "app", "db" ]) });
    assert.deepEqual(cmds, [
        [ "compose", "-p", "demo", "build", "app" ],
        [ "compose", "-p", "demo", "up", "-d", "--no-deps", "app" ],
    ]);
    assert.ok(!cmds.flat().includes("--remove-orphans"));
});

test("buildAutoUpdateCommands: services stopped on purpose are skipped, never a bare up", () => {
    const cmds = buildAutoUpdateCommands(compose, { services: [ "web" ],
        buildServices: [ "app" ],
        running: new Set([ "web" ]) });
    assert.deepEqual(cmds, [
        [ "compose", "-p", "demo", "pull", "web" ],
        [ "compose", "-p", "demo", "build", "app" ],
        [ "compose", "-p", "demo", "up", "-d", "--no-deps", "web" ],
    ]);
    assert.deepEqual(buildAutoUpdateCommands(compose, { services: [],
        buildServices: [],
        running: new Set([ "web" ]) }), []);
    const none = buildAutoUpdateCommands(compose, { services: [ "web" ],
        buildServices: [],
        running: new Set() });
    assert.ok(none.every((c) => c[3] !== "up"));
});

test("parseRunningServices: only running containers count", () => {
    const out = [
        JSON.stringify({ Service: "web",
            State: "running" }),
        JSON.stringify({ Service: "db",
            State: "exited" }),
    ].join("\n");
    assert.deepEqual([ ...parseRunningServices(out) ], [ "web" ]);
});
