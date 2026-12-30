import { test } from "node:test";
import { RegistryLookupError } from "../backend/registry-digest";
import assert from "node:assert/strict";
import {
    buildStackResult, checkContainers, checkGitRepo, compareDigests, describeUpdates, emptyFlags,
    isCheckDue, normalizeIntervalHours, parseComposePs, planAutoUpdate, setFlagIfEnabled, withFlag, ExecFn,
    buildAutoUpdateCommands, parseRunningServices, RemoteDigestFn, stackUpdateFields,
} from "../backend/update-check-logic";

const A = "sha256:" + "a".repeat(64);
const B = "sha256:" + "b".repeat(64);

/** Fake docker: container id -> [local repo digests] */
function fakeExec(local : Record<string, string[]>) : ExecFn {
    return async (cmd, args) => {
        if (cmd === "docker" && args[0] === "inspect") {
            return "sha256:img-" + args[args.length - 1] + "\n";
        }
        if (cmd === "docker" && args[0] === "image") {
            const id = args[args.length - 1].replace("sha256:img-", "");
            return JSON.stringify(local[id] ?? []);
        }
        throw new Error("unexpected " + cmd + " " + args.join(" "));
    };
}

test("compareDigests: matching digest is current, different is update", () => {
    assert.equal(compareDigests([ "nginx@" + A ], A), "current");
    assert.equal(compareDigests([ "nginx@" + A ], B), "update");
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

const ps = (rows : [string, string, string][]) => parseComposePs(JSON.stringify(rows.map(([ Service, Image, ID ]) => ({ Service,
    Name: "s-" + Service + "-1",
    Image,
    ID }))));

test("checkContainers flags only the container whose remote digest moved", async () => {
    const lookup : RemoteDigestFn = async (image) => (image === "nginx:1" ? B : A);
    const res = await checkContainers(fakeExec({ c1: [ "nginx@" + A ],
        c2: [ "postgres@" + A ] }), ps([[ "web", "nginx:1", "c1" ], [ "db", "postgres:16", "c2" ]]), "/tmp", lookup);
    assert.deepEqual(res.map((c) => [ c.service, c.status ]), [[ "web", "update" ], [ "db", "current" ]]);
});

test("multi-arch: compares the index digest, not a per-platform digest", async () => {
    const INDEX = "sha256:" + "1".repeat(64);
    const PLATFORM = "sha256:" + "2".repeat(64);
    // Local RepoDigests records the index digest. Registry still serves the same index.
    const same = await checkContainers(fakeExec({ c1: [ "nginx@" + INDEX ] }), ps([[ "web", "nginx", "c1" ]]), "/tmp", async () => INDEX);
    assert.equal(same[0].status, "current");
    // A per-platform digest must never be what we compare against: it would read as "update"
    const wrong = await checkContainers(fakeExec({ c1: [ "nginx@" + INDEX ] }), ps([[ "web", "nginx", "c1" ]]), "/tmp", async () => PLATFORM);
    assert.equal(wrong[0].status, "update");
    // Several RepoDigests (pulled from two repos): any match counts
    assert.equal(compareDigests([ "a/b@" + PLATFORM, "nginx@" + INDEX ], INDEX), "current");
});

test("checkContainers: local build, pinned, lookup failures; failures are never an update", async () => {
    const mk = (kind : "rate-limited" | "needs-login" | "timeout" | "not-found" | "unexpected") : RemoteDigestFn => async () => {
        throw new RegistryLookupError(kind, kind === "rate-limited" ? "rate limited by the registry" : "reason " + kind);
    };
    const rows = ps([[ "app", "local-app", "c1" ], [ "pin", "x@" + A, "c2" ], [ "hub", "nginx", "c3" ]]);
    const local = fakeExec({ c1: [],
        c3: [ "nginx@" + A ] });

    const res = await checkContainers(local, rows, "/tmp", mk("rate-limited"));
    assert.deepEqual(res.map((c) => c.status), [ "local", "skipped", "unknown" ]);
    assert.match(res[0].reason ?? "", /no local digest, image built locally/);
    assert.match(res[2].reason ?? "", /rate limited/);
    assert.equal(buildStackResult("s", 1, res, []).updateAvailable, false);

    for (const kind of [ "needs-login", "timeout" ] as const) {
        assert.equal((await checkContainers(local, rows, "/tmp", mk(kind)))[2].status, "unknown");
    }
    assert.equal((await checkContainers(local, rows, "/tmp", mk("not-found")))[2].status, "error");
    assert.equal((await checkContainers(local, rows, "/tmp", async () => {
        throw new Error("boom");
    }))[2].status, "error");
});

test("badge data does not depend on auto update: update is detected and described with it off", () => {
    const result = buildStackResult("s", 1, [
        { service: "web",
            container: "c",
            image: "nginx",
            status: "update" },
        { service: "db",
            container: "d",
            image: "pg",
            status: "unknown",
            reason: "rate limited by the registry" },
    ], [{ repo: "app",
        behind: 4 }]);
    // Nothing is applied while the global switch is off ...
    assert.deepEqual(planAutoUpdate(false, withFlag(emptyFlags(), "container", "s", "web", true), result), { services: [],
        pullGit: false });
    // ... but the update is still detected, shown and explained
    assert.equal(result.updateAvailable, true);
    assert.equal(describeUpdates(result), "New image: web; Git behind: app (4); Could not check: db (rate limited by the registry)");
    assert.equal(stackUpdateFields(result).updateAvailable, true);
    assert.equal(stackUpdateFields(undefined).updateAvailable, false);
});

test("compareDigests: only digests of the image's own repo count when the image is known", () => {
    // Same digest recorded for a different repo must not make nginx look current
    assert.equal(compareDigests([ "other/thing@" + A, "nginx@" + B ], A, "nginx"), "update");
    assert.equal(compareDigests([ "other/thing@" + A, "nginx@" + A ], A, "nginx:1.27"), "current");
    assert.equal(compareDigests([ "docker.io/library/nginx@" + A ], A, "nginx"), "current");
    assert.equal(compareDigests([ "ghcr.io/foo/bar@" + A ], A, "ghcr.io/foo/bar:v2"), "current");
    // Nothing matches the repo name (mirror / retag): fall back to any-digest match
    assert.equal(compareDigests([ "mirror/x@" + A ], A, "nginx"), "current");
});

test("setFlagIfEnabled: global off refuses every flag change and keeps stored flags", () => {
    const stored = withFlag(withFlag(emptyFlags(), "container", "s", "web", true), "git", "s", null, true);
    assert.throws(() => setFlagIfEnabled(false, stored, "container", "s", "db", true), /Auto update is off/);
    assert.throws(() => setFlagIfEnabled(false, stored, "container", "s", "web", false), /Auto update is off/);
    assert.throws(() => setFlagIfEnabled(false, stored, "git", "s", null, false), /Auto update is off/);
    assert.throws(() => setFlagIfEnabled(undefined as unknown as boolean, stored, "git", "s", null, false), /Auto update is off/);
    assert.deepEqual(stored.containers, { "s/web": true });
    assert.deepEqual(stored.git, { s: true });
});

test("global switch: off plans nothing even with flags on; on plans only flagged items and accepts flag changes", () => {
    const result = buildStackResult("s", 1, [
        { service: "web",
            container: "s-web-1",
            image: "nginx",
            status: "update" },
        { service: "db",
            container: "s-db-1",
            image: "pg",
            status: "update" },
    ], [{ repo: "app",
        behind: 2 }]);
    let flags = withFlag(withFlag(emptyFlags(), "container", "s", "web", true), "git", "s", null, true);
    assert.deepEqual(planAutoUpdate(false, flags, result), { services: [],
        pullGit: false });
    // stored flags survive the switch being off, and apply again when it is back on
    assert.deepEqual(flags.containers, { "s/web": true });
    assert.deepEqual(planAutoUpdate(true, flags, result), { services: [ "web" ],
        pullGit: true });
    flags = setFlagIfEnabled(true, flags, "git", "s", null, false);
    assert.deepEqual(planAutoUpdate(true, flags, result), { services: [ "web" ],
        pullGit: false });
    flags = setFlagIfEnabled(true, flags, "container", "s", "db", true);
    assert.deepEqual(planAutoUpdate(true, flags, result).services.sort(), [ "db", "web" ]);
});

// ---- Round 2: bulk flags, double gate, apply path ----
import { applyAutoUpdates, setAllFlags, KnownStack } from "../backend/update-check-logic";
import { bulkButtonsVisible } from "../frontend/src/update-ui";

const KNOWN : KnownStack[] = [
    { name: "web",
        services: [ "app", "db" ],
        hasGit: true },
    { name: "tools",
        services: [ "x" ],
        hasGit: false },
];

function updResult(stack : string, service : string, behind = 0) {
    return buildStackResult(stack, 1, [ { service,
        container: stack + "-" + service,
        image: "i",
        status: "update" } ], behind ? [ { repo: ".",
        behind } ] : []);
}

test("setAllFlags enable sets every known container and git flag", () => {
    const next = setAllFlags(true, emptyFlags(), KNOWN, true);
    assert.deepEqual(next.containers, { "web/app": true,
        "web/db": true,
        "tools/x": true });
    assert.deepEqual(next.git, { web: true });
});

test("setAllFlags disable clears every flag", () => {
    const on = setAllFlags(true, emptyFlags(), KNOWN, true);
    assert.deepEqual(setAllFlags(true, on, KNOWN, false), emptyFlags());
});

test("setAllFlags is refused while global is off, with a clear error", () => {
    assert.throws(() => setAllFlags(false, emptyFlags(), KNOWN, true), /global Auto update switch/);
    assert.throws(() => setAllFlags(false, emptyFlags(), KNOWN, false), /Auto update is off/);
});

test("bulk buttons are only visible while the global switch is on, and follow it live", () => {
    assert.equal(bulkButtonsVisible({ autoUpdate: true }), true);
    assert.equal(bulkButtonsVisible({ autoUpdate: false }), false);
    assert.equal(bulkButtonsVisible({}), false);
    assert.equal(bulkButtonsVisible(null), false);
});

test("planner plans nothing when global is off, even with all flags stored on", () => {
    const flags = setAllFlags(true, emptyFlags(), KNOWN, true);
    assert.deepEqual(planAutoUpdate(false, flags, updResult("web", "app", 2)), { services: [],
        pullGit: false });
});

test("apply path applies nothing when global is off, even with stored flags on", async () => {
    const flags = setAllFlags(true, emptyFlags(), KNOWN, true);
    const calls : string[] = [];
    const applied = await applyAutoUpdates([ updResult("web", "app", 2) ], async () => false, async () => flags, async (s) => {
        calls.push(s);
    });
    assert.deepEqual(calls, []);
    assert.deepEqual(applied, []);
});

test("apply path stops when global is switched off between plan and apply", async () => {
    const flags = setAllFlags(true, emptyFlags(), KNOWN, true);
    let reads = 0;
    const calls : string[] = [];
    await applyAutoUpdates([ updResult("web", "app"), updResult("tools", "x") ], async () => ++reads <= 1, async () => flags, async (s) => {
        calls.push(s);
    });
    assert.deepEqual(calls, [ "web" ]);
});

test("apply path respects a flag cleared after planning, and only touches flagged services", async () => {
    let flags = withFlag(emptyFlags(), "container", "web", "app", true);
    const calls : string[][] = [];
    const r = buildStackResult("web", 1, [
        { service: "app",
            container: "a",
            image: "i",
            status: "update" },
        { service: "db",
            container: "d",
            image: "i",
            status: "update" },
    ], []);
    await applyAutoUpdates([ r ], async () => true, async () => flags, async (_s, services) => {
        calls.push(services);
    });
    assert.deepEqual(calls, [ [ "app" ] ]);
    flags = emptyFlags();
    await applyAutoUpdates([ r ], async () => true, async () => flags, async (_s, services) => {
        calls.push(services);
    });
    assert.equal(calls.length, 1);
});
