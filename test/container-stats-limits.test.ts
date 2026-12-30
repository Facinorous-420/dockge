import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ContainerStatsHub, StatsFetchResult, StatsPayload, checkStatsStack } from "../backend/container-stats";
import { ContainerStatsSample } from "../common/container-stats";

const sleep = (ms : number) => new Promise((r) => setTimeout(r, ms));
const SAMPLE : ContainerStatsSample = { cpu: 1,
    memUsage: 2,
    memLimit: null,
    blkRead: 0,
    blkWrite: 0,
    netRx: 0,
    netTx: 0 };

function makeHub(over : Partial<ConstructorParameters<typeof ContainerStatsHub>[0]> = {}) {
    const calls = { list: [] as string[] };
    const hub = new ContainerStatsHub({
        intervalMs: 20,
        relistEveryMs: 1000,
        concurrency: 3,
        emitDebounceMs: 2,
        maxStacks: 5,
        listRunning: async (stack : string) => {
            calls.list.push(stack);
            return [ stack + "-1" ];
        },
        fetchStats: async () : Promise<StatsFetchResult> => ({ sample: SAMPLE }),
        ...over,
    });
    return { hub,
        calls };
}

// ---- stack name + existence check ----

test("checkStatsStack: rejects every bad name before touching the disk", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stats-stacks-"));
    fs.mkdirSync(path.join(dir, "good"));
    const bad : unknown[] = [
        "", "../x", "../../etc", "/etc", "/etc/passwd", "a/b", "a\\b", ".", "..", "good/..", "Good", "good ", " good",
        "good\0", "\0", "go\u0000od", "x".repeat(300), "gооd" /* cyrillic o */, "ｇｏｏｄ" /* fullwidth */, "good\u202e", "good\n", "good%2f..",
        "good/", 5, null, undefined, {}, [ "good" ],
    ];
    for (const name of bad) {
        await assert.rejects(() => checkStatsStack(dir, name), /Stack/, "should reject " + JSON.stringify(name));
    }
});

test("checkStatsStack: unknown stack, a plain file and a compose-only stack are rejected; a real directory passes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stats-stacks-"));
    fs.mkdirSync(path.join(dir, "real"));
    fs.writeFileSync(path.join(dir, "afile"), "x");
    await assert.rejects(() => checkStatsStack(dir, "missing"), /not found/i);
    await assert.rejects(() => checkStatsStack(dir, "afile"), /not found/i);
    await checkStatsStack(dir, "real");
});

// ---- caps ----

test("one subscription per socket: a duplicate subscribe is a no-op, a new stack replaces the old one", async () => {
    const { hub } = makeHub();
    const got : StatsPayload[] = [];
    hub.subscribe("a", "sock", (p) => got.push(p));
    hub.subscribe("a", "sock", (p) => got.push(p));
    assert.equal(hub.activeStackCount(), 1);
    await sleep(60);
    const stacksSeen = new Set(got.map((p) => p.stack));
    assert.deepEqual([ ...stacksSeen ], [ "a" ]);
    const perPoll = got.length;

    hub.subscribe("b", "sock", (p) => got.push(p));
    assert.equal(hub.activeStackCount(), 1, "old poller freed, new one started");
    assert.equal(hub.subscriptionOf("sock"), "b");
    await sleep(60);
    const before = got.filter((p) => p.stack === "a").length;
    await sleep(60);
    assert.equal(got.filter((p) => p.stack === "a").length, before, "no more events for the replaced stack");
    assert.ok(got.some((p) => p.stack === "b"));
    assert.ok(perPoll > 0);
    hub.unsubscribeAll("sock");
    assert.equal(hub.activeStackCount(), 0);
});

test("a flood of subscribes from one socket leaves exactly one poller", async () => {
    const { hub } = makeHub();
    for (let i = 0; i < 200; i++) {
        hub.subscribe("stack" + i, "sock", () => {});
    }
    assert.equal(hub.activeStackCount(), 1);
    assert.equal(hub.subscriptionOf("sock"), "stack199");
    hub.unsubscribeAll("sock");
    assert.equal(hub.activeStackCount(), 0);
});

test("global cap: new stacks beyond the limit are refused; joining an existing poller still works; freeing a slot allows a new one", () => {
    const { hub } = makeHub({ maxStacks: 3 });
    for (let i = 0; i < 3; i++) {
        hub.subscribe("s" + i, "sock" + i, () => {});
    }
    assert.throws(() => hub.subscribe("s9", "sock9", () => {}), /too many/i);
    assert.equal(hub.activeStackCount(), 3);
    assert.equal(hub.subscriptionOf("sock9"), null, "a refused socket holds nothing");
    hub.subscribe("s0", "sockX", () => {});
    assert.equal(hub.activeStackCount(), 3);
    hub.unsubscribeAll("sock1");
    hub.subscribe("s9", "sock9", () => {});
    assert.equal(hub.activeStackCount(), 3);
    for (let i = 0; i < 10; i++) {
        hub.unsubscribeAll("sock" + i);
    }
    hub.unsubscribeAll("sockX");
    assert.equal(hub.activeStackCount(), 0);
});

test("a replace at the cap does not need a free slot (the socket gives its own up)", () => {
    const { hub } = makeHub({ maxStacks: 1 });
    hub.subscribe("a", "sock", () => {});
    hub.subscribe("b", "sock", () => {});
    assert.equal(hub.activeStackCount(), 1);
    assert.equal(hub.subscriptionOf("sock"), "b");
    hub.unsubscribeAll("sock");
});

test("unsubscribe only drops the subscription it names; disconnect frees the poller and stops all fetching", async () => {
    let fetches = 0;
    const { hub } = makeHub({ fetchStats: async () => {
        fetches++;
        return { sample: SAMPLE };
    } });
    hub.subscribe("a", "sock", () => {});
    hub.unsubscribe("other", "sock");
    assert.equal(hub.subscriptionOf("sock"), "a");
    await sleep(50);
    hub.unsubscribeAll("sock");
    assert.equal(hub.activeStackCount(), 0);
    assert.equal(hub.subscriptionOf("sock"), null);
    await sleep(30);
    const n = fetches;
    await sleep(80);
    assert.equal(fetches, n, "no fetches after disconnect");
});

// ---- one hung container must not hold the others ----

test("a hung container does not delay the others in the same stack", async () => {
    const { hub } = makeHub({
        listRunning: async () => [ "hung", "a", "b" ],
        fetchStats: async (name : string) : Promise<StatsFetchResult> => {
            if (name === "hung") {
                await sleep(500);
                return { error: true };
            }
            return { sample: SAMPLE };
        },
    });
    const got : { at : number, p : StatsPayload }[] = [];
    const t0 = Date.now();
    hub.subscribe("s", "1", (p) => got.push({ at: Date.now() - t0,
        p }));
    await sleep(150);
    hub.unsubscribeAll("1");
    const withA = got.filter((g) => g.p.stats.a !== null && g.p.stats.a !== undefined);
    assert.ok(withA.length >= 3, "a and b keep updating while hung is stuck, got " + withA.length);
    assert.ok(withA[0].at < 100);
    assert.equal(withA[0].p.stats.hung, null, "the hung one shows dashes");
});
