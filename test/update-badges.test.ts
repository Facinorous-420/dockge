import { test } from "node:test";
import assert from "node:assert/strict";
import { attachGitBehind, buildStackResult, planAutoUpdate, emptyFlags, withFlag, ContainerUpdate } from "../backend/update-check-logic";
import { containerNeedsUpdate, containerBadge, findContainerStatus, stackListBadge } from "../frontend/src/update-ui";

const local = (service : string) : ContainerUpdate => ({ service,
    container: "s-" + service + "-1",
    image: "s-" + service,
    status: "local",
    reason: "no local digest, image built locally" });
const upd = (service : string) : ContainerUpdate => ({ service,
    container: "s-" + service + "-1",
    image: "x/" + service + ":latest",
    status: "update" });
const cur = (service : string) : ContainerUpdate => ({ service,
    container: "s-" + service + "-1",
    image: "x/" + service + ":latest",
    status: "current" });

test("single-container git stack: the one container shows the update badge when its repo is behind", () => {
    const containers = attachGitBehind([ local("arr") ], [{ repo: "app",
        behind: 3 }], { arr: "app" });
    const result = buildStackResult("arrbitrator", 1, containers, [{ repo: "app",
        behind: 3 }]);
    assert.equal(result.updateAvailable, true);
    const c = findContainerStatus([ result ], "arrbitrator", "arr");
    assert.ok(c, "the container is found by service name");
    assert.equal(containerNeedsUpdate(c), true);
    const badge = containerBadge(c);
    assert.equal(badge.kind, "update");
    assert.match(badge.tooltip, /app/);
    assert.match(badge.tooltip, /3/);
});

test("single-container registry stack: the container badge shows", () => {
    const result = buildStackResult("one", 1, [ upd("web") ], []);
    assert.equal(containerBadge(findContainerStatus([ result ], "one", "web")).kind, "update");
});

test("multi-container: only the container that needs the update is flagged", () => {
    const containers = attachGitBehind([ local("app"), cur("db"), local("worker") ], [{ repo: "app",
        behind: 1 }], { app: "app" });
    assert.equal(containerNeedsUpdate(containers[0]), true);
    assert.equal(containerNeedsUpdate(containers[1]), false);
    assert.equal(containerNeedsUpdate(containers[2]), false);
});

test("a repo that is not behind flags nothing; no service mapping flags nothing", () => {
    assert.equal(containerNeedsUpdate(attachGitBehind([ local("a") ], [{ repo: ".",
        behind: 0 }], { a: "." })[0]), false);
    assert.equal(containerNeedsUpdate(attachGitBehind([ local("a") ], [{ repo: ".",
        behind: 2 }], {})[0]), false);
});

test("git behind never turns a local build into a registry pull (auto update plan unchanged)", () => {
    const containers = attachGitBehind([ local("arr") ], [{ repo: "app",
        behind: 3 }], { arr: "app" });
    assert.equal(containers[0].status, "local");
    const result = buildStackResult("arrbitrator", 1, containers, [{ repo: "app",
        behind: 3 }]);
    let flags = withFlag(emptyFlags(), "container", "arrbitrator", "arr", true);
    assert.deepEqual(planAutoUpdate(true, flags, result), { services: [],
        buildServices: [],
        pullGit: false });
    assert.deepEqual(planAutoUpdate(false, flags, result), { services: [],
        buildServices: [],
        pullGit: false });
    flags = withFlag(flags, "git", "arrbitrator", null, true);
    assert.deepEqual(planAutoUpdate(true, flags, result), { services: [],
        buildServices: [ "arr" ],
        pullGit: true });
});

test("failed or unknown lookups never show as an update", () => {
    assert.equal(containerNeedsUpdate({ status: "error" }), false);
    assert.equal(containerNeedsUpdate({ status: "unknown" }), false);
    assert.equal(containerNeedsUpdate(null), false);
    assert.equal(containerBadge({ status: "unknown",
        reason: "rate limited" }).kind, "unknown");
});

test("stack list badge: any container needing an update, or git behind, shows it; independent of settings", () => {
    assert.deepEqual(stackListBadge({ updateAvailable: true,
        updateInfo: "New image: web" }), { show: true,
        tooltip: "New image: web" });
    assert.equal(stackListBadge({ updateAvailable: false,
        updateInfo: "" }).show, false);
    assert.equal(stackListBadge(null).show, false);
    const one = buildStackResult("s", 1, [ cur("a"), upd("b") ], []);
    assert.equal(one.updateAvailable, true);
});
