import { test } from "node:test";
import assert from "node:assert/strict";
import {
    parseImageRef, fetchRemoteDigest, parseBearerChallenge, RegistryLookupError, MANIFEST_ACCEPT, FetchFn,
} from "../backend/registry-digest";

const A = "sha256:" + "a".repeat(64);
const INDEX = "sha256:" + "1".repeat(64);

test("parseImageRef: official images get library/, default tag latest", () => {
    assert.deepEqual(parseImageRef("nginx"), { registry: "registry-1.docker.io",
        repository: "library/nginx",
        tag: "latest" });
    assert.deepEqual(parseImageRef("nginx:1.27"), { registry: "registry-1.docker.io",
        repository: "library/nginx",
        tag: "1.27" });
    assert.deepEqual(parseImageRef("louislam/dockge:1"), { registry: "registry-1.docker.io",
        repository: "louislam/dockge",
        tag: "1" });
    assert.deepEqual(parseImageRef("docker.io/library/redis"), { registry: "registry-1.docker.io",
        repository: "library/redis",
        tag: "latest" });
    assert.deepEqual(parseImageRef("docker.io/grafana/grafana:11"), { registry: "registry-1.docker.io",
        repository: "grafana/grafana",
        tag: "11" });
});

test("parseImageRef: other registries, ports, pinned digests", () => {
    assert.deepEqual(parseImageRef("ghcr.io/foo/bar:v2"), { registry: "ghcr.io",
        repository: "foo/bar",
        tag: "v2" });
    assert.deepEqual(parseImageRef("lscr.io/linuxserver/plex"), { registry: "lscr.io",
        repository: "linuxserver/plex",
        tag: "latest" });
    assert.deepEqual(parseImageRef("quay.io/a/b/c:1"), { registry: "quay.io",
        repository: "a/b/c",
        tag: "1" });
    assert.deepEqual(parseImageRef("localhost:5000/app"), { registry: "localhost:5000",
        repository: "app",
        tag: "latest" });
    assert.deepEqual(parseImageRef("nginx:1@" + A), { pinned: true });
    assert.deepEqual(parseImageRef("x@" + A), { pinned: true });
});

test("parseBearerChallenge reads realm, service, scope", () => {
    assert.deepEqual(
        parseBearerChallenge("Bearer realm=\"https://auth.docker.io/token\",service=\"registry.docker.io\",scope=\"repository:library/nginx:pull\""),
        { realm: "https://auth.docker.io/token",
            service: "registry.docker.io",
            scope: "repository:library/nginx:pull" });
    assert.equal(parseBearerChallenge("Basic realm=x"), null);
});

type Call = { url : string, method : string, headers : Record<string, string> };

function mockFetch(handler : (c : Call) => { status : number, headers? : Record<string, string>, body? : string }) : { fn : FetchFn, calls : Call[] } {
    const calls : Call[] = [];
    const fn : FetchFn = async (url, init) => {
        const call = { url,
            method: init?.method ?? "GET",
            headers: init?.headers ?? {} };
        calls.push(call);
        const r = handler(call);
        return {
            status: r.status,
            ok: r.status >= 200 && r.status < 300,
            headers: { get: (k : string) => r.headers?.[k.toLowerCase()] ?? null },
            text: async () => r.body ?? "",
            arrayBuffer: async () => new TextEncoder().encode(r.body ?? "").buffer as ArrayBuffer,
            json: async () => JSON.parse(r.body ?? "{}"),
        };
    };
    return { fn,
        calls };
}

test("fetchRemoteDigest: Docker Hub anonymous token flow returns the index digest", async () => {
    const { fn, calls } = mockFetch((c) => {
        if (c.url.startsWith("https://auth.docker.io/token")) {
            return { status: 200,
                body: JSON.stringify({ token: "tok" }) };
        }
        if (c.headers.Authorization !== "Bearer tok") {
            return { status: 401,
                headers: { "www-authenticate": "Bearer realm=\"https://auth.docker.io/token\",service=\"registry.docker.io\",scope=\"repository:library/nginx:pull\"" } };
        }
        return { status: 200,
            headers: { "docker-content-digest": INDEX } };
    });
    const d = await fetchRemoteDigest("nginx:1", fn);
    assert.equal(d, INDEX);
    const manifestCall = calls[calls.length - 1];
    assert.equal(manifestCall.url, "https://registry-1.docker.io/v2/library/nginx/manifests/1");
    assert.match(manifestCall.headers.Accept, /application\/vnd\.oci\.image\.index\.v1\+json/);
    assert.match(manifestCall.headers.Accept, /application\/vnd\.docker\.distribution\.manifest\.list\.v2\+json/);
    assert.match(manifestCall.headers.Accept, /application\/vnd\.docker\.distribution\.manifest\.v2\+json/);
    assert.equal(MANIFEST_ACCEPT.includes("application/vnd.oci.image.manifest.v1+json"), true);
    const tokenCall = calls.find((c) => c.url.startsWith("https://auth.docker.io"))!;
    assert.match(tokenCall.url, /service=registry\.docker\.io/);
    assert.match(tokenCall.url, /scope=repository%3Alibrary%2Fnginx%3Apull/);
});

test("fetchRemoteDigest: no auth needed, falls back to hashing the body without a digest header", async () => {
    const body = "{\"schemaVersion\":2}";
    const { fn } = mockFetch((c) => (c.method === "HEAD" ? { status: 200 } : { status: 200,
        body }));
    const { createHash } = await import("node:crypto");
    assert.equal(await fetchRemoteDigest("ghcr.io/foo/bar:v2", fn), "sha256:" + createHash("sha256").update(body).digest("hex"));
});

test("fetchRemoteDigest: failures map to clear reasons and never return a digest", async () => {
    const run = async (status : number, headers : Record<string, string> = {}) => {
        const { fn } = mockFetch(() => ({ status,
            headers }));
        return fetchRemoteDigest("foo/bar", fn).then(() => null, (e) => e as RegistryLookupError);
    };
    const rl = await run(429);
    assert.equal(rl?.kind, "rate-limited");
    assert.match(rl?.message ?? "", /rate limited/);
    assert.equal((await run(404))?.kind, "not-found");
    assert.equal((await run(401))?.kind, "needs-login");
    assert.equal((await run(503))?.kind, "unavailable");

    const timeout : FetchFn = async () => {
        const e = new Error("aborted");
        e.name = "TimeoutError";
        throw e;
    };
    assert.equal((await fetchRemoteDigest("foo/bar", timeout).then(() => null, (e) => e))?.kind, "timeout");

    // Token endpoint refuses (private repo): needs login
    const { fn } = mockFetch((c) => (c.url.includes("/token") ? { status: 401 } : { status: 401,
        headers: { "www-authenticate": "Bearer realm=\"https://ghcr.io/token\",service=\"ghcr.io\"" } }));
    assert.equal((await fetchRemoteDigest("ghcr.io/foo/private", fn).then(() => null, (e) => e))?.kind, "needs-login");
});

test("fetchRemoteDigest: network failures name the real cause, not just 'fetch failed'", async () => {
    const reject = (cause : unknown) : FetchFn => async () => {
        const e = new TypeError("fetch failed");
        (e as { cause? : unknown }).cause = cause;
        throw e;
    };
    const run = async (fn : FetchFn) => fetchRemoteDigest("ghcr.io/foo/bar:v2", fn).then(() => null, (e) => e as RegistryLookupError);

    const dns = await run(reject(Object.assign(new Error("getaddrinfo ENOTFOUND ghcr.io"), { code: "ENOTFOUND" })));
    assert.equal(dns?.kind, "unavailable");
    assert.match(dns?.message ?? "", /ENOTFOUND/);

    const tls = await run(reject(Object.assign(new Error("self-signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" })));
    assert.match(tls?.message ?? "", /DEPTH_ZERO_SELF_SIGNED_CERT/);

    const refused = await run(reject(Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:443"), { code: "ECONNREFUSED" })));
    assert.match(refused?.message ?? "", /ECONNREFUSED/);

    // no code: use the cause message, one line, bounded, and never a URL
    const odd = await run(reject(new Error("weird failure https://u:secret@host/x?token=abc\nsecond line")));
    assert.match(odd?.message ?? "", /weird failure/);
    assert.doesNotMatch(odd?.message ?? "", /secret|token=abc|second line|https?:/);

    // no cause at all keeps the old behaviour
    const bare = await run(async () => {
        throw new TypeError("fetch failed");
    });
    assert.match(bare?.message ?? "", /fetch failed/);
});

test("fetchRemoteDigest: digest fallback hashes the raw bytes", async () => {
    const bytes = Uint8Array.from([ 0x7b, 0xff, 0xfe, 0x7d ]);
    const fn : FetchFn = async (_u, init) => ({
        status: 200,
        ok: true,
        headers: { get: () => null },
        text: async () => "decoded-differently",
        json: async () => ({}),
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    });
    const { createHash } = await import("node:crypto");
    assert.equal(await fetchRemoteDigest("ghcr.io/foo/bar:v2", fn), "sha256:" + createHash("sha256").update(bytes).digest("hex"));
});
