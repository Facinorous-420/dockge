import { test } from "node:test";
import assert from "node:assert/strict";
import {
    DEFAULT_INTERVAL_SECONDS, MIN_INTERVAL_SECONDS, MAX_INTERVAL_SECONDS, normalizeIntervalSeconds, validateIntervalSeconds,
    intervalFromSettings, splitInterval, toIntervalSeconds, describeInterval, isCheckDue,
} from "../common/update-interval";
import { buildServiceUpdateCommands, runServiceUpdate } from "../backend/update-check-logic";

test("bounds: minimum 5 minutes, maximum 30 days, default 6 hours", () => {
    assert.equal(MIN_INTERVAL_SECONDS, 300);
    assert.equal(MAX_INTERVAL_SECONDS, 30 * 86400);
    assert.equal(DEFAULT_INTERVAL_SECONDS, 6 * 3600);
});

test("normalizeIntervalSeconds clamps and falls back", () => {
    assert.equal(normalizeIntervalSeconds(undefined), DEFAULT_INTERVAL_SECONDS);
    assert.equal(normalizeIntervalSeconds("x"), DEFAULT_INTERVAL_SECONDS);
    assert.equal(normalizeIntervalSeconds(10), 300);
    assert.equal(normalizeIntervalSeconds(1e12), MAX_INTERVAL_SECONDS);
    assert.equal(normalizeIntervalSeconds(7200), 7200);
});

test("validateIntervalSeconds rejects out of range with a clear message", () => {
    assert.throws(() => validateIntervalSeconds(60), /5 minutes/);
    assert.throws(() => validateIntervalSeconds(31 * 86400), /30 days/);
    assert.throws(() => validateIntervalSeconds("abc"), /number/i);
    assert.equal(validateIntervalSeconds(900), 900);
});

test("migration: the old hours setting is converted, the new seconds setting wins", () => {
    assert.equal(intervalFromSettings({ updateCheckIntervalHours: 12 }), 12 * 3600);
    assert.equal(intervalFromSettings({ updateCheckIntervalHours: 12,
        updateCheckIntervalSeconds: 1800 }), 1800);
    assert.equal(intervalFromSettings({}), DEFAULT_INTERVAL_SECONDS);
    assert.equal(intervalFromSettings(null), DEFAULT_INTERVAL_SECONDS);
    assert.equal(intervalFromSettings({ updateCheckIntervalHours: 0 }), DEFAULT_INTERVAL_SECONDS);
});

test("splitInterval picks the largest unit that divides evenly; toIntervalSeconds is the inverse", () => {
    assert.deepEqual(splitInterval(6 * 3600), { value: 6,
        unit: "hours" });
    assert.deepEqual(splitInterval(2 * 86400), { value: 2,
        unit: "days" });
    assert.deepEqual(splitInterval(1800), { value: 30,
        unit: "minutes" });
    assert.deepEqual(splitInterval(5400), { value: 90,
        unit: "minutes" });
    assert.equal(toIntervalSeconds(6, "hours"), 21600);
    assert.equal(toIntervalSeconds(30, "minutes"), 1800);
    assert.equal(toIntervalSeconds(2, "days"), 172800);
});

test("describeInterval in plain words", () => {
    assert.equal(describeInterval(6 * 3600), "every 6 hours");
    assert.equal(describeInterval(3600), "every hour");
    assert.equal(describeInterval(1800), "every 30 minutes");
    assert.equal(describeInterval(86400), "every day");
    assert.equal(describeInterval(3 * 86400), "every 3 days");
});

test("isCheckDue uses seconds", () => {
    assert.equal(isCheckDue(null, 1, 3600), true);
    assert.equal(isCheckDue(1000, 1000 + 3599 * 1000, 3600), false);
    assert.equal(isCheckDue(1000, 1000 + 3600 * 1000, 3600), true);
    assert.equal(isCheckDue(1000, 1000 + 299 * 1000, 10), false, "clamped to the 5 minute minimum");
});

const compose = (command : string, ...args : string[]) => [ "compose", command, ...args ];

test("per-container update: pull and up -d --no-deps for exactly that one service", () => {
    const cmds = buildServiceUpdateCommands(compose, "web", true);
    assert.deepEqual(cmds, [[ "compose", "pull", "web" ], [ "compose", "up", "-d", "--no-deps", "web" ]]);
    for (const c of cmds) {
        assert.ok(!c.includes("--remove-orphans"));
    }
});

test("runServiceUpdate: success re-checks afterwards, only the one service is ever passed", async () => {
    const ran : string[][] = [];
    let rechecked = 0;
    await runServiceUpdate({
        compose,
        service: "web",
        isRunning: async () => true,
        run: async (args) => {
            ran.push(args);
            return 0;
        },
        afterSuccess: async () => {
            rechecked++;
        },
    });
    assert.equal(rechecked, 1);
    for (const args of ran) {
        const rest = args.slice(2).filter((a) => !a.startsWith("-"));
        assert.deepEqual(rest.filter((a) => a !== "-d"), [ "web" ]);
    }
});

test("runServiceUpdate: a failing pull stops, throws and leaves the badge (no re-check, no up)", async () => {
    const ran : string[][] = [];
    let rechecked = 0;
    await assert.rejects(runServiceUpdate({
        compose,
        service: "web",
        isRunning: async () => true,
        run: async (args) => {
            ran.push(args);
            return 1;
        },
        afterSuccess: async () => {
            rechecked++;
        },
    }), /web/);
    assert.equal(ran.length, 1);
    assert.equal(rechecked, 0);
});

test("runServiceUpdate: refuses a service name that is not a plain compose service name", async () => {
    await assert.rejects(runServiceUpdate({
        compose,
        service: "web --remove-orphans",
        isRunning: async () => true,
        run: async () => 0,
        afterSuccess: async () => {},
    }), /service/i);
});

test("per-container update: a stopped service is pulled and recreated without starting it", () => {
    const cmds = buildServiceUpdateCommands(compose, "web", false);
    assert.deepEqual(cmds, [[ "compose", "pull", "web" ], [ "compose", "up", "--no-start", "--no-deps", "web" ]]);
    for (const c of cmds) {
        assert.ok(!c.includes("--remove-orphans"));
        assert.ok(!c.includes("-d"), "never starts it");
    }
});

test("runServiceUpdate: reports what happened (running: recreated, stopped: recreated and still stopped)", async () => {
    const base = { compose,
        service: "web",
        run: async () => 0,
        afterSuccess: async () => {} };
    assert.equal(await runServiceUpdate({ ...base,
        isRunning: async () => true }), "recreated");
    assert.equal(await runServiceUpdate({ ...base,
        isRunning: async () => false }), "recreated-stopped");
});

test("runServiceUpdate: a stopped service gets re-checked afterwards so its badge clears; a failed recreate keeps it", async () => {
    let rechecked = 0;
    await runServiceUpdate({ compose,
        service: "web",
        isRunning: async () => false,
        run: async () => 0,
        afterSuccess: async () => {
            rechecked++;
        } });
    assert.equal(rechecked, 1);
    await assert.rejects(runServiceUpdate({ compose,
        service: "web",
        isRunning: async () => false,
        run: async (a) => a.includes("--no-start") ? 1 : 0,
        afterSuccess: async () => {
            rechecked++;
        } }), /web/);
    assert.equal(rechecked, 1, "no re-check after a failure");
});

test("validateIntervalSeconds only takes a finite integer number", () => {
    assert.equal(validateIntervalSeconds(600), 600);
    for (const bad of [[ 600 ], "600", { valueOf: () => 600 }, 600.5, NaN, Infinity, true, null, undefined ]) {
        assert.throws(() => validateIntervalSeconds(bad), /number/);
    }
});
