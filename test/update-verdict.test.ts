import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateDigests, checkContainers, compareDigests, describeUpdates, buildStackResult, stackUpdateFields, ExecFn, ComposePsRow } from "../backend/update-check-logic";
import { shortDigest, timeAgo } from "../common/update-status";
import { containerBadge, stackListBadge } from "../frontend/src/update-ui";

const A = "sha256:" + "a1".repeat(32);
const B = "sha256:" + "b2".repeat(32);
const C = "sha256:" + "c3".repeat(32);

test("evaluateDigests: remote digest among the local digests means current, whatever repo name recorded it", () => {
    assert.equal(evaluateDigests([ "mirror/x@" + A ], A, "nginx").status, "current");
    assert.equal(evaluateDigests([ "other/thing@" + A, "nginx@" + B ], A, "nginx").status, "current");
});

test("evaluateDigests: own repo digests that do not match are a real update, with the local digest to show", () => {
    const v = evaluateDigests([ "nginx@" + B ], A, "nginx");
    assert.equal(v.status, "update");
    assert.equal(v.localDigest, B);
});

test("evaluateDigests: no digest for this repo (retag or mirror) and no match is unknown, never update", () => {
    const v = evaluateDigests([ "mirror/x@" + B ], A, "nginx");
    assert.equal(v.status, "unknown");
    assert.match(v.reason ?? "", /cannot compare|no digest/i);
    assert.equal(compareDigests([ "mirror/x@" + B ], A, "nginx"), "unknown");
});

test("evaluateDigests: tag already pulled newer than the container's image is an update that says so", () => {
    const v = evaluateDigests([ "nginx@" + B ], A, "nginx", [ "nginx@" + A ]);
    assert.equal(v.status, "update");
    assert.match(v.reason ?? "", /already pulled|recreate/i);
});

function exec(local : Record<string, string[]>, tag : Record<string, string[]> = {}) : ExecFn {
    return async (cmd, args) => {
        if (args[0] === "inspect") {
            return "sha256:img-" + args[args.length - 1] + "\n";
        }
        if (args[0] === "image") {
            const last = args[args.length - 1];
            if (last.startsWith("sha256:img-")) {
                return JSON.stringify(local[last.replace("sha256:img-", "")] ?? []);
            }
            if (tag[last]) {
                return JSON.stringify(tag[last]);
            }
            throw new Error("No such image");
        }
        throw new Error("unexpected");
    };
}
const row = (service : string, image : string) : ComposePsRow => ({ Service: service,
    Name: "s-" + service + "-1",
    Image: image,
    ID: service });

test("checkContainers: multi-arch index children count: a local platform digest under the remote index is current", async () => {
    const out = await checkContainers(exec({ web: [ "nginx@" + B ] }), [ row("web", "nginx") ], "/x", async () => A, {
        lookupChildren: async () => [ B, C ],
    });
    assert.equal(out[0].status, "current");
});

test("checkContainers: update when the children do not contain the local digest either, and the why fields are set", async () => {
    const out = await checkContainers(exec({ web: [ "nginx@" + B ] }), [ row("web", "nginx") ], "/x", async () => A, {
        lookupChildren: async () => [ C ],
    });
    assert.equal(out[0].status, "update");
    assert.equal(out[0].localDigest, B);
    assert.equal(out[0].remoteDigest, A);
});

test("checkContainers: failing to read the index children makes it unknown, not update", async () => {
    const out = await checkContainers(exec({ web: [ "nginx@" + B ] }), [ row("web", "nginx") ], "/x", async () => A, {
        lookupChildren: async () => {
            throw new Error("boom");
        },
    });
    assert.equal(out[0].status, "unknown");
});

test("checkContainers: container on an old image while the tag is already newer locally says why", async () => {
    const out = await checkContainers(exec({ web: [ "nginx@" + B ] }, { nginx: [ "nginx@" + A ] }), [ row("web", "nginx") ], "/x", async () => A);
    assert.equal(out[0].status, "update");
    assert.match(out[0].reason ?? "", /already pulled|recreate/i);
});

test("checkContainers: rows are checked concurrently and results stay in input order", async () => {
    let inFlight = 0;
    let max = 0;
    const rows = [ "a", "b", "c", "d" ].map((s) => row(s, "img/" + s));
    const local = Object.fromEntries(rows.map((r) => [ r.ID, [ `img/${r.ID}@${A}` ]]));
    const out = await checkContainers(exec(local), rows, "/x", async () => {
        inFlight++;
        max = Math.max(max, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
        return A;
    });
    assert.deepEqual(out.map((c) => c.service), [ "a", "b", "c", "d" ]);
    assert.ok(max >= 4, "all four lookups overlap, saw " + max);
});

test("shortDigest and timeAgo", () => {
    assert.equal(shortDigest(A), "a1a1a1a1a1a1");
    assert.equal(shortDigest(undefined), "");
    assert.equal(timeAgo(1000, 1000 + 20 * 1000), "just now");
    assert.equal(timeAgo(1000, 1000 + 5 * 60 * 1000), "5 min ago");
    assert.equal(timeAgo(1000, 1000 + 3 * 3600 * 1000), "3 h ago");
    assert.equal(timeAgo(1000, 1000 + 2 * 86400 * 1000), "2 d ago");
    assert.equal(timeAgo(null, 5), "");
});

test("why: container and stack tooltips show local digest, registry digest and when it was checked", () => {
    const c = { service: "web",
        container: "c",
        image: "nginx",
        status: "update" as const,
        localDigest: B,
        remoteDigest: A };
    const t = containerBadge(c, 1000, 1000 + 5 * 60 * 1000).tooltip;
    assert.match(t, /b2b2b2b2b2b2/);
    assert.match(t, /a1a1a1a1a1a1/);
    assert.match(t, /5 min ago/);
    assert.ok(!t.includes(A), "only the short form is shown");

    const r = buildStackResult("s", 1000, [ c ], []);
    assert.match(describeUpdates(r), /b2b2b2b2b2b2/);
    assert.match(describeUpdates(r), /a1a1a1a1a1a1/);
    assert.equal(stackUpdateFields(r).updateCheckedAt, 1000);
    const badge = stackListBadge({ ...stackUpdateFields(r) }, 1000 + 3600 * 1000);
    assert.match(badge.tooltip, /1 h ago/);
    assert.match(badge.tooltip, /New image: web/);
});

test("why: an unknown container shows its reason and when", () => {
    const t = containerBadge({ service: "w",
        status: "unknown",
        reason: "registry timed out" }, 1000, 61 * 1000).tooltip;
    assert.match(t, /registry timed out/);
    assert.match(t, /1 min ago/);
});

// ---- Plex (lscr.io/linuxserver/plex:latest), real short digests seen from the registry on 2026-12-29 ----
// lscr.io only fronts ghcr.io: its auth realm is ghcr.io/token and both serve the same OCI index 61b02a5581f5
// for :latest, whatever the Accept order. Padded with zeros to a full digest for the fixtures.
const pad = (s : string) => "sha256:" + s.padEnd(64, "0");
const PLEX_INDEX = pad("61b02a5581f5");
const PLEX_AMD64_CHILD = pad("cc2a96077da2");
const PLEX_OLD_INDEX = pad("0a1d0a1d0a1d");
const PLEX = "lscr.io/linuxserver/plex:latest";

test("plex: pulled via lscr.io, the local RepoDigests carry the lscr.io name and the index digest: current", () => {
    assert.equal(evaluateDigests([ "lscr.io/linuxserver/plex@" + PLEX_INDEX ], PLEX_INDEX, PLEX).status, "current");
});

test("plex: pulled via ghcr.io, compose says lscr.io (same registry behind it): current, not a mismatch", () => {
    assert.equal(evaluateDigests([ "ghcr.io/linuxserver/plex@" + PLEX_INDEX ], PLEX_INDEX, PLEX).status, "current");
});

test("plex: local digest is the amd64 platform manifest below the registry's index: current, via the index children", async () => {
    // Without the children check this read as "update" forever, and pulling found nothing new
    assert.equal(evaluateDigests([ "lscr.io/linuxserver/plex@" + PLEX_AMD64_CHILD ], PLEX_INDEX, PLEX).status, "update");
    const out = await checkContainers(exec({ plex: [ "lscr.io/linuxserver/plex@" + PLEX_AMD64_CHILD ] }), [ row("plex", PLEX) ], "/x", async () => PLEX_INDEX, {
        lookupChildren: async () => [ PLEX_AMD64_CHILD, pad("be0ebd5512c0") ],
    });
    assert.equal(out[0].status, "current");
});

test("plex: image only recorded under the other registry name and the digest differs: unknown, never update", () => {
    const v = evaluateDigests([ "ghcr.io/linuxserver/plex@" + PLEX_OLD_INDEX ], PLEX_INDEX, PLEX);
    assert.equal(v.status, "unknown");
});

test("plex: a real new index under the same registry name is an update, with both digests to show", () => {
    const v = evaluateDigests([ "lscr.io/linuxserver/plex@" + PLEX_OLD_INDEX ], PLEX_INDEX, PLEX);
    assert.equal(v.status, "update");
    assert.equal(shortDigest(v.localDigest), shortDigest(PLEX_OLD_INDEX));
});

test("plex: the program updating itself inside the container is invisible: only image digests are ever read", async () => {
    const seen : string[] = [];
    const spy : ExecFn = async (cmd, args) => {
        seen.push(cmd + " " + args.slice(0, 2).join(" "));
        return exec({ plex: [ "lscr.io/linuxserver/plex@" + PLEX_INDEX ] })(cmd, args);
    };
    const out = await checkContainers(spy, [ row("plex", PLEX) ], "/x", async () => PLEX_INDEX);
    assert.equal(out[0].status, "current");
    assert.ok(seen.every((s) => /^docker (inspect|image inspect)/.test(s)), "no docker exec / logs / version probes: " + seen.join(" | "));
});
