/**
 * Ask a registry directly (HTTPS, anonymous pull token) which digest a tag points to.
 * No docker CLI / buildx needed. The injected `fetch` makes it testable.
 */
import { createHash } from "crypto";

export interface FetchResponse {
    status : number;
    ok : boolean;
    headers : { get(name : string) : string | null };
    arrayBuffer() : Promise<ArrayBuffer>;
    text() : Promise<string>;
    json() : Promise<unknown>;
}
export type FetchFn = (url : string, init? : { method? : string, headers? : Record<string, string>, signal? : AbortSignal }) => Promise<FetchResponse>;

export const MANIFEST_ACCEPT = [
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

export type LookupErrorKind = "rate-limited" | "needs-login" | "not-found" | "timeout" | "unavailable" | "unexpected";

/** All kinds except "not-found"/"unexpected" are transient: the result is "unknown, will retry". */
export class RegistryLookupError extends Error {
    constructor(public kind : LookupErrorKind, message : string) {
        super(message);
        this.name = "RegistryLookupError";
    }
}

export type ParsedRef = { registry : string, repository : string, tag : string } | { pinned : true };

const DOCKER_HUB_HOSTS = [ "docker.io", "index.docker.io", "registry-1.docker.io", "registry.hub.docker.com" ];

/**
 * Split an image reference. Digest-pinned references return { pinned: true }.
 */
export function parseImageRef(image : string) : ParsedRef {
    if (image.includes("@")) {
        return { pinned: true };
    }
    let rest = image;
    let registry = "registry-1.docker.io";
    const slash = rest.indexOf("/");
    if (slash > 0) {
        const first = rest.slice(0, slash);
        if (first.includes(".") || first.includes(":") || first === "localhost") {
            registry = DOCKER_HUB_HOSTS.includes(first) ? "registry-1.docker.io" : first;
            rest = rest.slice(slash + 1);
        }
    }
    let tag = "latest";
    const lastSlash = rest.lastIndexOf("/");
    const colon = rest.indexOf(":", lastSlash + 1);
    if (colon >= 0) {
        tag = rest.slice(colon + 1) || "latest";
        rest = rest.slice(0, colon);
    }
    if (registry === "registry-1.docker.io" && !rest.includes("/")) {
        rest = "library/" + rest;
    }
    return { registry,
        repository: rest,
        tag };
}

export function parseBearerChallenge(header : string | null) : { realm : string, service? : string, scope? : string } | null {
    if (!header || !/^bearer\s/i.test(header)) {
        return null;
    }
    const params : Record<string, string> = {};
    for (const m of header.matchAll(/(\w+)="([^"]*)"/g)) {
        params[m[1]] = m[2];
    }
    if (!params.realm) {
        return null;
    }
    return { realm: params.realm,
        service: params.service,
        scope: params.scope };
}

const TIMEOUT_MS = 15000;

function statusError(status : number, what : string) : RegistryLookupError {
    if (status === 429) {
        return new RegistryLookupError("rate-limited", "rate limited by the registry");
    }
    if (status === 401 || status === 403) {
        return new RegistryLookupError("needs-login", "needs login (private or unauthorized image)");
    }
    if (status === 404) {
        return new RegistryLookupError("not-found", "image or tag not found in the registry");
    }
    if (status >= 500) {
        return new RegistryLookupError("unavailable", `registry unavailable (HTTP ${status})`);
    }
    return new RegistryLookupError("unexpected", `unexpected registry response (HTTP ${status}) for ${what}`);
}

/** Short, single-line, URL-free cause of a failed fetch (undici hides it in e.cause). */
function networkCause(e : unknown) : string {
    const cause = e instanceof Error ? (e as { cause? : unknown }).cause : undefined;
    const c = (cause && typeof cause === "object" ? cause : {}) as { code? : unknown, message? : unknown };
    const code = typeof c.code === "string" ? c.code : "";
    const msg = typeof c.message === "string" ? c.message : "";
    let text = code && msg && !msg.includes(code) ? `${code}: ${msg}` : (msg || code);
    if (!text) {
        text = e instanceof Error ? e.message : "unknown";
    }
    // One line, no URLs (they could carry credentials or tokens)
    return text.split("\n")[0].replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, "").replace(/\s+/g, " ").trim().slice(0, 100) || "unknown";
}

function wrapNetwork(e : unknown) : RegistryLookupError {
    if (e instanceof RegistryLookupError) {
        return e;
    }
    const name = e instanceof Error ? e.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
        return new RegistryLookupError("timeout", "registry timed out");
    }
    return new RegistryLookupError("unavailable", "registry not reachable: " + networkCause(e));
}

/**
 * Bearer tokens per registry + repository, kept until they expire. One cache lives for the whole
 * update checker, so images of the same repo (different tags) and later sweeps do not ask again.
 */
export class TokenCache {
    protected map = new Map<string, { token : string, expires : number }>();

    constructor(protected now : () => number = () => Date.now()) {
    }

    get(registry : string, repository : string) : string | undefined {
        const key = registry + "|" + repository;
        const hit = this.map.get(key);
        if (!hit) {
            return undefined;
        }
        if (hit.expires <= this.now()) {
            this.map.delete(key);
            return undefined;
        }
        return hit.token;
    }

    set(registry : string, repository : string, token : string, ttlSeconds : number) {
        this.map.set(registry + "|" + repository, { token,
            expires: this.now() + Math.max(0, ttlSeconds - 10) * 1000 });
    }

    delete(registry : string, repository : string) {
        this.map.delete(registry + "|" + repository);
    }

    get size() : number {
        return this.map.size;
    }
}

export interface LookupOptions {
    /** Shared token cache. Without one, tokens are only reused inside a single lookup. */
    tokens? : TokenCache;
    timeoutMs? : number;
}

/**
 * One authenticated manifest request. Sends a cached token right away (one request instead of three),
 * and only does the 401 -> token -> retry dance when there is none or it was rejected.
 */
async function manifestRequest(ref : { registry : string, repository : string, tag : string }, method : string, fetchFn : FetchFn, opts : LookupOptions) : Promise<FetchResponse> {
    const tokens = opts.tokens ?? new TokenCache();
    const url = `https://${ref.registry}/v2/${ref.repository}/manifests/${ref.tag}`;
    const signal = () => AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS);

    const get = (token? : string) => {
        const headers : Record<string, string> = { Accept: MANIFEST_ACCEPT };
        if (token) {
            headers.Authorization = "Bearer " + token;
        }
        return fetchFn(url, { method,
            headers,
            signal: signal() });
    };

    const cached = tokens.get(ref.registry, ref.repository);
    let res = await get(cached);
    if (res.status !== 401) {
        return res;
    }

    // No token, or the cached one was rejected: ask for a new one
    tokens.delete(ref.registry, ref.repository);
    const challenge = parseBearerChallenge(res.headers.get("www-authenticate"));
    if (!challenge) {
        throw statusError(401, "manifest");
    }
    const q = new URLSearchParams();
    if (challenge.service) {
        q.set("service", challenge.service);
    }
    q.set("scope", challenge.scope ?? `repository:${ref.repository}:pull`);
    const tokenRes = await fetchFn(`${challenge.realm}?${q.toString()}`, { signal: signal() });
    if (!tokenRes.ok) {
        throw statusError(tokenRes.status, "token");
    }
    const body = await tokenRes.json() as { token? : string, access_token? : string, expires_in? : number };
    const token = body.token ?? body.access_token;
    if (!token) {
        throw new RegistryLookupError("unexpected", "registry returned no token");
    }
    tokens.set(ref.registry, ref.repository, token, typeof body.expires_in === "number" ? body.expires_in : 60);
    return get(token);
}

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * Digest of the manifest (or index / manifest list for multi-arch images) the tag points to.
 * That is the value docker records in the local image's RepoDigests.
 */
export async function fetchRemoteDigest(image : string, fetchFn : FetchFn = fetch as unknown as FetchFn, opts : LookupOptions = {}) : Promise<string> {
    const ref = parseImageRef(image);
    if ("pinned" in ref) {
        throw new RegistryLookupError("unexpected", "pinned by digest");
    }
    const tokens = opts.tokens ?? new TokenCache();
    const o = { ...opts,
        tokens };

    try {
        const res = await manifestRequest(ref, "HEAD", fetchFn, o);
        if (!res.ok) {
            throw statusError(res.status, "manifest");
        }

        const header = res.headers.get("docker-content-digest");
        if (header && DIGEST_RE.test(header)) {
            return header;
        }

        // Registry did not send the digest on HEAD: hash the manifest body ourselves
        const full = await manifestRequest(ref, "GET", fetchFn, o);
        if (!full.ok) {
            throw statusError(full.status, "manifest");
        }
        const fromGet = full.headers.get("docker-content-digest");
        if (fromGet && DIGEST_RE.test(fromGet)) {
            return fromGet;
        }
        return "sha256:" + createHash("sha256").update(Buffer.from(await full.arrayBuffer())).digest("hex");
    } catch (e) {
        throw wrapNetwork(e);
    }
}

/**
 * Digests of the per-platform manifests an index / manifest list points to ([] for a plain manifest).
 * Used only to double check a mismatch: a local image recorded under a platform digest is not outdated.
 */
export async function fetchIndexChildren(image : string, fetchFn : FetchFn = fetch as unknown as FetchFn, opts : LookupOptions = {}) : Promise<string[]> {
    const ref = parseImageRef(image);
    if ("pinned" in ref) {
        return [];
    }
    try {
        const res = await manifestRequest(ref, "GET", fetchFn, { ...opts,
            tokens: opts.tokens ?? new TokenCache() });
        if (!res.ok) {
            throw statusError(res.status, "manifest");
        }
        const body = await res.json() as { manifests? : { digest? : unknown }[] };
        return (body.manifests ?? []).map((m) => m.digest).filter((d) : d is string => typeof d === "string" && DIGEST_RE.test(d));
    } catch (e) {
        throw wrapNetwork(e);
    }
}
