import { test } from "node:test";
import assert from "node:assert/strict";
import { StatsFeed, StatsSubscriber, STATS_STALE_MS } from "../frontend/src/stats-feed";

const S = { cpu: 5 } as never;

test("feed: fresh data shows, data older than the stale window turns into dashes (empty)", () => {
    const feed = new StatsFeed();
    feed.set("e:s", { c: S }, 1000);
    assert.deepEqual(feed.get("e:s", 1000 + STATS_STALE_MS - 1), { c: S });
    assert.deepEqual(feed.get("e:s", 1000 + STATS_STALE_MS + 1), {});
    assert.deepEqual(feed.get("other", 1000), {});
});

test("feed: clear drops everything", () => {
    const feed = new StatsFeed();
    feed.set("e:s", { c: S }, 1000);
    feed.clear();
    assert.deepEqual(feed.get("e:s", 1001), {});
});

// A fake server: the subscribe is only accepted on a logged-in connection (like the agent proxy checkLogin).
function rig() {
    const log : string[] = [];
    let serverLoggedIn = false;
    let cleared = 0;
    const sub = new StatsSubscriber({
        stack: () => "web",
        send: (kind, stack) => {
            if (!serverLoggedIn) {
                log.push("DROPPED " + kind + " " + stack + " (not logged in)");
                return;
            }
            log.push(kind + " " + stack);
        },
        onReset: () => {
            cleared++;
        },
    });
    return { sub,
        log,
        login: () => {
            serverLoggedIn = true;
        },
        drop: () => {
            serverLoggedIn = false;
        },
        cleared: () => cleared };
}

test("subscriber: nothing is sent before login completes; one subscribe after it", () => {
    const r = rig();
    r.sub.start(false);
    r.sub.onConnect();
    assert.deepEqual(r.log, [], "the raw connect event must not subscribe");
    r.login();
    r.sub.onLoggedIn();
    r.sub.onLoggedIn();
    assert.deepEqual(r.log, [ "subscribe web" ]);
});

test("subscriber: starting already logged in subscribes at once", () => {
    const r = rig();
    r.login();
    r.sub.start(true);
    assert.deepEqual(r.log, [ "subscribe web" ]);
});

test("subscriber: simulated reconnect clears the feed, does not resubscribe on connect, resubscribes after login", () => {
    const r = rig();
    r.login();
    r.sub.start(true);
    r.drop();
    r.sub.onDisconnect();
    assert.equal(r.cleared(), 1);
    r.sub.onConnect(); // the raw connect races loginByToken
    assert.deepEqual(r.log, [ "subscribe web" ], "no subscribe attempt before the login");
    r.login();
    r.sub.onLoggedIn();
    assert.deepEqual(r.log, [ "subscribe web", "subscribe web" ]);
});

test("subscriber: after stop nothing more is sent, and a late login does not subscribe", () => {
    const r = rig();
    r.login();
    r.sub.start(true);
    r.sub.stop();
    r.sub.onLoggedIn();
    assert.deepEqual(r.log, [ "subscribe web", "unsubscribe web" ]);
});
