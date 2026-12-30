import { test } from "node:test";
import assert from "node:assert/strict";
import { ContainerStatsHub, StatsFetchResult, StatsPayload } from "../backend/container-stats";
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
    const calls = { list: 0,
        fetch: [] as string[] };
    const hub = new ContainerStatsHub({
        intervalMs: 20,
        emitDebounceMs: 2,
        relistEveryMs: 1000,
        concurrency: 2,
        listRunning: async () => {
            calls.list++;
            return [ "s-a-1", "s-b-1" ];
        },
        fetchStats: async (name : string) : Promise<StatsFetchResult> => {
            calls.fetch.push(name);
            return { sample: SAMPLE };
        },
        ...over,
    });
    return { hub,
        calls };
}

test("nothing runs until someone subscribes, and it stops after the last unsubscribe", async () => {
    const { hub, calls } = makeHub();
    await sleep(60);
    assert.equal(calls.list, 0);
    assert.equal(hub.activeStackCount(), 0);

    const got : StatsPayload[] = [];
    hub.subscribe("s", "sock1", (p) => got.push(p));
    await sleep(70);
    assert.ok(got.length >= 2, "polls repeatedly");
    assert.deepEqual(Object.keys(got[0].stats).sort(), [ "s-a-1", "s-b-1" ]);
    assert.equal(got[0].stack, "s");

    hub.unsubscribe("s", "sock1");
    assert.equal(hub.activeStackCount(), 0);
    await sleep(40);
    const n = calls.fetch.length;
    await sleep(80);
    assert.equal(calls.fetch.length, n, "no more fetches after unsubscribe");
});

test("two sockets on one stack share one poller; it lives until both leave", async () => {
    const { hub } = makeHub();
    const a : StatsPayload[] = [];
    const b : StatsPayload[] = [];
    hub.subscribe("s", "1", (p) => a.push(p));
    hub.subscribe("s", "2", (p) => b.push(p));
    assert.equal(hub.activeStackCount(), 1);
    await sleep(50);
    assert.ok(a.length > 0 && b.length > 0);
    hub.unsubscribe("s", "1");
    assert.equal(hub.activeStackCount(), 1);
    hub.unsubscribeAll("2");
    assert.equal(hub.activeStackCount(), 0);
});

test("disconnect cleanup: unsubscribeAll drops every stack of that socket", () => {
    const { hub } = makeHub();
    hub.subscribe("x", "sock", () => {});
    hub.subscribe("y", "sock2", () => {});
    assert.equal(hub.activeStackCount(), 2);
    hub.unsubscribeAll("sock");
    assert.equal(hub.activeStackCount(), 1);
    hub.unsubscribeAll("sock2");
    assert.equal(hub.activeStackCount(), 0);
});

test("fetch concurrency is capped and polls never overlap", async () => {
    let inFlight = 0;
    let max = 0;
    const { hub } = makeHub({
        concurrency: 2,
        listRunning: async () => [ "a", "b", "c", "d", "e" ],
        fetchStats: async () => {
            inFlight++;
            max = Math.max(max, inFlight);
            await sleep(15);
            inFlight--;
            return { sample: SAMPLE };
        },
    });
    hub.subscribe("s", "1", () => {});
    await sleep(200);
    hub.unsubscribeAll("1");
    assert.equal(max, 2);
});

test("a container that disappears mid-poll becomes null for it, the others still report, and the list is refreshed", async () => {
    let lists = 0;
    const { hub } = makeHub({
        relistEveryMs: 100000,
        listRunning: async () => {
            lists++;
            return [ "here", "gone" ];
        },
        fetchStats: async (name : string) : Promise<StatsFetchResult> => (name === "gone" ? { gone: true } : { sample: SAMPLE }),
    });
    const got : StatsPayload[] = [];
    hub.subscribe("s", "1", (p) => got.push(p));
    await sleep(70);
    hub.unsubscribeAll("1");
    assert.deepEqual(got[0].stats.here, SAMPLE);
    assert.equal(got[0].stats.gone, null);
    assert.ok(lists >= 2, "relisted after a container vanished");
});

test("daemon error: dashes (null), no throw, keeps polling; a throwing fetcher or list is contained", async () => {
    let n = 0;
    const { hub } = makeHub({
        fetchStats: async () => {
            n++;
            if (n % 2) {
                throw new Error("daemon down");
            }
            return { error: true };
        },
    });
    const got : StatsPayload[] = [];
    hub.subscribe("s", "1", (p) => got.push(p));
    await sleep(80);
    hub.unsubscribeAll("1");
    assert.ok(got.length >= 2);
    assert.equal(got[0].stats["s-a-1"], null);

    const h2 = makeHub({ listRunning: async () => {
        throw new Error("compose failed");
    } });
    const got2 : StatsPayload[] = [];
    h2.hub.subscribe("s", "1", (p) => got2.push(p));
    await sleep(60);
    h2.hub.unsubscribeAll("1");
    assert.ok(got2.length >= 1);
    assert.deepEqual(got2[0].stats, {});
});

test("a throwing subscriber callback does not kill the poller", async () => {
    const { hub } = makeHub();
    let calls = 0;
    hub.subscribe("s", "1", () => {
        calls++;
        throw new Error("socket closed");
    });
    await sleep(80);
    hub.unsubscribeAll("1");
    assert.ok(calls >= 2);
});
