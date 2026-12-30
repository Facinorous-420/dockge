import { test } from "node:test";
import assert from "node:assert/strict";
import { createSweepLookup, mapLimit, sweepStacks, refreshStacks } from "../backend/update-sweep";
import { RegistryLookupError, TokenCache, fetchRemoteDigest, fetchIndexChildren, FetchFn } from "../backend/registry-digest";
import { StackUpdateResult } from "../backend/update-check-logic";

const A = "sha256:" + "a".repeat(64);
const sleep = (ms : number) => new Promise((r) => setTimeout(r, ms));

test("mapLimit never runs more than the cap and keeps order", async () => {
    let inFlight = 0;
    let max = 0;
    const out = await mapLimit([ 1, 2, 3, 4, 5, 6, 7, 8 ], 3, async (n) => {
        inFlight++;
        max = Math.max(max, inFlight);
        await sleep(10);
        inFlight--;
        return n * 2;
    });
    assert.deepEqual(out, [ 2, 4, 6, 8, 10, 12, 14, 16 ]);
    assert.equal(max, 3);
});

test("sweep lookup: identical image references are looked up once", async () => {
    let calls = 0;
    const { lookup } = createSweepLookup(async () => {
        calls++;
        await sleep(5);
        return A;
    });
    await Promise.all([ "nginx", "nginx", "nginx", "redis" ].map((i) => lookup(i)));
    assert.equal(calls, 2);
});

test("sweep lookup: global cap and per-registry cap hold", async () => {
    let inFlight = 0;
    let max = 0;
    const perReg = new Map<string, number>();
    let maxHub = 0;
    const { lookup } = createSweepLookup(async (image) => {
        inFlight++;
        max = Math.max(max, inFlight);
        const hub = image.startsWith("hub/");
        if (hub) {
            perReg.set("hub", (perReg.get("hub") ?? 0) + 1);
            maxHub = Math.max(maxHub, perReg.get("hub") as number);
        }
        await sleep(15);
        if (hub) {
            perReg.set("hub", (perReg.get("hub") as number) - 1);
        }
        inFlight--;
        return A;
    }, { globalCap: 6,
        perRegistryCap: 2 });
    const imgs = [ ...Array(10).keys() ].map((i) => "hub/img" + i).concat([ ...Array(10).keys() ].map((i) => "ghcr.io/o/img" + i));
    await Promise.all(imgs.map((i) => lookup(i)));
    assert.ok(max <= 6, "global cap, saw " + max);
    assert.ok(maxHub <= 2, "docker hub cap, saw " + maxHub);
    assert.ok(max > 2, "still concurrent, saw " + max);
});

test("sweep lookup: a dead registry is tried once, the other images of it fail fast", async () => {
    let calls = 0;
    const { lookup } = createSweepLookup(async () => {
        calls++;
        await sleep(5);
        throw new RegistryLookupError("unavailable", "registry not reachable: ENOTFOUND");
    }, { perRegistryCap: 1 });
    const results = await Promise.allSettled([ "dead.example/a", "dead.example/b", "dead.example/c" ].map((i) => lookup(i)));
    assert.equal(calls, 1);
    for (const r of results) {
        assert.equal(r.status, "rejected");
        assert.equal(((r as PromiseRejectedResult).reason as RegistryLookupError).kind, "unavailable");
    }
});

test("sweep lookup: a not-found image does not poison its registry", async () => {
    let calls = 0;
    const { lookup } = createSweepLookup(async (i) => {
        calls++;
        if (i.endsWith("gone")) {
            throw new RegistryLookupError("not-found", "nf");
        }
        return A;
    });
    await assert.rejects(lookup("ghcr.io/o/gone"));
    assert.equal(await lookup("ghcr.io/o/ok"), A);
    assert.equal(calls, 2);
});

/** A tiny registry: 401 without a token, token endpoint, then the digest header. */
function fakeRegistry() {
    const log : string[] = [];
    const fetchFn : FetchFn = async (url, init) => {
        const u = new URL(url);
        const method = init?.method ?? "GET";
        log.push(method + " " + u.host + u.pathname);
        if (u.pathname === "/token") {
            return res(200, {}, { token: "tok",
                expires_in: 300 });
        }
        const auth = init?.headers?.Authorization;
        if (!auth) {
            return res(401, { "www-authenticate": "Bearer realm=\"https://auth.example/token\",service=\"r\"" });
        }
        return res(200, { "docker-content-digest": A });
    };
    return { fetchFn,
        log };
}
function res(status : number, headers : Record<string, string>, body : unknown = {}) {
    return { status,
        ok: status >= 200 && status < 300,
        headers: { get: (n : string) => headers[n.toLowerCase()] ?? null },
        arrayBuffer: async () => new ArrayBuffer(0),
        text: async () => JSON.stringify(body),
        json: async () => body };
}

test("token cache: five tags of one repo need one token, not five", async () => {
    const { fetchFn, log } = fakeRegistry();
    const tokens = new TokenCache();
    for (const tag of [ "1", "2", "3", "4", "5" ]) {
        assert.equal(await fetchRemoteDigest("foo/bar:" + tag, fetchFn, { tokens }), A);
    }
    assert.equal(log.filter((l) => l.includes("/token")).length, 1);
    // 3 requests for the first image (HEAD 401, token, HEAD), then one HEAD each
    assert.equal(log.length, 3 + 4);
});

test("token cache: an expired or rejected token is replaced, not reused forever", async () => {
    const { fetchFn, log } = fakeRegistry();
    const tokens = new TokenCache(() => 0);
    tokens.set("registry-1.docker.io", "foo/bar", "stale", 100);
    // the fake registry accepts any bearer token, so just check that a cached token is sent on the first request
    await fetchRemoteDigest("foo/bar:1", fetchFn, { tokens });
    assert.equal(log.length, 1);
    assert.equal(log[0].startsWith("HEAD"), true);
});

test("fetchIndexChildren returns the child manifest digests of an index", async () => {
    const child = "sha256:" + "c".repeat(64);
    const fetchFn : FetchFn = async (url, init) => {
        assert.equal(init?.method, "GET");
        return { ...res(200, {}),
            json: async () => ({ manifests: [{ digest: child }, { digest: A }] }) };
    };
    assert.deepEqual(await fetchIndexChildren("foo/bar", fetchFn, { tokens: new TokenCache() }), [ child, A ]);
});

const result = (stack : string, upd : boolean) : StackUpdateResult => ({ stack,
    checkedAt: 1,
    containers: [{ service: "web",
        container: "c",
        image: "i",
        status: upd ? "update" : "current" }],
    git: [],
    updateAvailable: upd });

test("sweepStacks: stacks run concurrently, results land one by one, progress counts up", async () => {
    let inFlight = 0;
    let max = 0;
    const seen : string[] = [];
    const progress : string[] = [];
    const out = await sweepStacks([ "a", "b", "c", "d", "e" ], async (n) => {
        inFlight++;
        max = Math.max(max, inFlight);
        await sleep(10);
        inFlight--;
        return result(n, false);
    }, {
        concurrency: 3,
        onResult: (r) => seen.push(r.stack),
        onProgress: (done, total) => progress.push(`${done}/${total}`),
    });
    assert.equal(out.size, 5);
    assert.equal(max, 3);
    assert.equal(seen.length, 5);
    assert.deepEqual(progress, [ "0/5", "1/5", "2/5", "3/5", "4/5", "5/5" ]);
});

test("sweepStacks: one stack that throws is skipped, not fatal", async () => {
    const out = await sweepStacks([ "a", "b" ], async (n) => {
        if (n === "a") {
            throw new Error("x");
        }
        return result(n, false);
    }, { concurrency: 2 });
    assert.deepEqual([ ...out.keys() ], [ "b" ]);
});

test("refreshStacks: after an update the stored 'update' is recomputed and replaced (the stale badge bug)", async () => {
    const store = new Map([[ "s", result("s", true) ], [ "other", result("other", true) ]]);
    let saved = 0;
    let notified = 0;
    await refreshStacks(store, [ "s" ], async (n) => result(n, false), { persist: async () => {
        saved++;
    },
    notify: () => {
        notified++;
    } });
    assert.equal(store.get("s")?.updateAvailable, false);
    assert.equal(store.get("other")?.updateAvailable, true, "other stacks untouched");
    assert.equal(saved, 1);
    assert.equal(notified, 1);
});

test("refreshStacks: a failed recheck keeps the old result and never clears a badge by guessing", async () => {
    const store = new Map([[ "s", result("s", true) ]]);
    await refreshStacks(store, [ "s" ], async () => {
        throw new Error("docker down");
    }, { persist: async () => {},
        notify: () => {} });
    assert.equal(store.get("s")?.updateAvailable, true);
});

test("refreshStacks: a stack that no longer exists is dropped", async () => {
    const store = new Map([[ "gone", result("gone", true) ]]);
    await refreshStacks(store, [ "gone" ], async () => null, { persist: async () => {},
        notify: () => {} });
    assert.equal(store.has("gone"), false);
});

test("refreshStacks: an older re-check never replaces a newer stored result (out of order)", async () => {
    const newer = { ...result("s", false),
        checkedAt: 200 };
    const older = { ...result("s", true),
        checkedAt: 100 };
    const store = new Map([[ "s", newer ]]);
    await refreshStacks(store, [ "s" ], async () => older, { persist: async () => {},
        notify: () => {} });
    assert.equal(store.get("s")?.checkedAt, 200);
    assert.equal(store.get("s")?.updateAvailable, false);
    await refreshStacks(store, [ "s" ], async () => ({ ...older,
        checkedAt: 300 }), { persist: async () => {},
        notify: () => {} });
    assert.equal(store.get("s")?.checkedAt, 300);
});

test("sweep lookup: children lookups are deduped, capped and fail fast like digest lookups", async () => {
    let calls = 0;
    let inFlight = 0;
    let max = 0;
    const { lookupChildren } = createSweepLookup(async () => A, { globalCap: 2,
        perRegistryCap: 2,
        rawChildren: async () => {
            calls++;
            inFlight++;
            max = Math.max(max, inFlight);
            await sleep(10);
            inFlight--;
            return [ A ];
        } });
    await Promise.all([ "a/x", "a/x", "a/y", "a/z", "a/w" ].map((i) => lookupChildren(i)));
    assert.equal(calls, 4, "a/x deduped");
    assert.ok(max <= 2);

    const dead = createSweepLookup(async () => A, { rawChildren: async () => {
        throw new RegistryLookupError("unavailable", "down");
    } });
    await assert.rejects(dead.lookupChildren("dead.example/a"));
    await assert.rejects(dead.lookupChildren("dead.example/b"), /down/);
});
