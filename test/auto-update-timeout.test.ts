import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnCapped, childEnv, commandTimeoutMs, GIT_TIMEOUT_MS, COMPOSE_TIMEOUT_MS, BUILD_TIMEOUT_MS, describeTimeout } from "../backend/auto-update";

const alive = (pid : number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};
const sleep = (ms : number) => new Promise((r) => setTimeout(r, ms));

test("timeouts: git ~2 min, compose pull/up ~10 min, compose build ~30 min", () => {
    assert.equal(GIT_TIMEOUT_MS, 2 * 60 * 1000);
    assert.equal(COMPOSE_TIMEOUT_MS, 10 * 60 * 1000);
    assert.equal(BUILD_TIMEOUT_MS, 30 * 60 * 1000);
    assert.equal(commandTimeoutMs("git", [ "-c", "safe.directory=*", "pull", "--ff-only" ]), GIT_TIMEOUT_MS);
    assert.equal(commandTimeoutMs("docker", [ "compose", "build", "app" ]), BUILD_TIMEOUT_MS);
    assert.equal(commandTimeoutMs("docker", [ "compose", "up", "-d", "--no-deps", "app" ]), COMPOSE_TIMEOUT_MS);
    assert.equal(commandTimeoutMs("docker", [ "compose", "pull", "app" ]), COMPOSE_TIMEOUT_MS);
});

test("describeTimeout names the command and the limit in minutes", () => {
    assert.equal(describeTimeout("git", [ "-c", "safe.directory=*", "pull", "--ff-only" ], 120000), "git pull timed out after 2 min");
    assert.equal(describeTimeout("docker", [ "compose", "build", "app" ], 1800000), "docker build timed out after 30 min");
});

test("a real hanging child is stopped at the timeout and rejects with a short reason", async () => {
    const t = Date.now();
    await assert.rejects(spawnCapped("sleep", [ "60" ], undefined, { timeoutMs: 300,
        killGraceMs: 200 }), /sleep 60 timed out after/);
    assert.ok(Date.now() - t < 3000, "returned promptly");
});

test("a child that ignores SIGTERM is killed with SIGKILL", async () => {
    const t = Date.now();
    await assert.rejects(spawnCapped("sh", [ "-c", "trap '' TERM; while true; do sleep 1; done" ], undefined, { timeoutMs: 300,
        killGraceMs: 300 }), /timed out/);
    assert.ok(Date.now() - t < 4000);
});

test("a grandchild is killed with its parent (process group)", async () => {
    const dir = process.env.TMPDIR || "/tmp";
    const file = `${dir}/dockge-gc-${process.pid}-${Date.now()}`;
    await assert.rejects(spawnCapped("sh", [ "-c", `sleep 60 & echo $! > ${file}; wait` ], undefined, { timeoutMs: 400,
        killGraceMs: 200 }), /timed out/);
    const { readFileSync, unlinkSync } = await import("node:fs");
    const pid = parseInt(readFileSync(file, "utf-8").trim(), 10);
    unlinkSync(file);
    await sleep(300);
    assert.equal(alive(pid), false, "grandchild must be dead");
});

test("a normal command still resolves and a failing one still reports its exit code", async () => {
    assert.equal((await spawnCapped("echo", [ "hi" ])).trim(), "hi");
    await assert.rejects(spawnCapped("sh", [ "-c", "echo boom >&2; exit 3" ]), /exited with code 3: boom/);
});

test("git never waits for input: prompt env is disabled", async () => {
    const env = childEnv("git");
    assert.equal(`${env.GIT_TERMINAL_PROMPT} ${env.GIT_ASKPASS}`, "0 true");
    // docker/compose children are not given git settings (they get the UI terminal environment)
    assert.equal((await spawnCapped("sh", [ "-c", "echo [$GIT_TERMINAL_PROMPT]" ])).trim(), process.env.GIT_TERMINAL_PROMPT === undefined ? "[]" : `[${process.env.GIT_TERMINAL_PROMPT}]`);
});
