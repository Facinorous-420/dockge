/**
 * Shared (backend + frontend) rule for "does this container need an update".
 * A container needs one when the registry has a newer image, or when the git repo it is
 * built from is behind its upstream. Failed or unknown lookups never count.
 */
export function containerNeedsUpdate(c : { status? : string, gitBehind? : number } | null | undefined) : boolean {
    if (!c) {
        return false;
    }
    return c.status === "update" || (typeof c.gitBehind === "number" && c.gitBehind > 0);
}

/** First 12 hex characters of a digest, for tooltips. Never the full value. */
export function shortDigest(digest : string | undefined | null) : string {
    if (!digest) {
        return "";
    }
    return digest.replace(/^sha256:/, "").slice(0, 12);
}

/** "5 min ago" style text for a timestamp in ms. Empty when there is no timestamp. */
export function timeAgo(ts : number | null | undefined, now : number = Date.now()) : string {
    if (!ts) {
        return "";
    }
    const s = Math.max(0, Math.floor((now - ts) / 1000));
    if (s < 60) {
        return "just now";
    }
    if (s < 3600) {
        return `${Math.floor(s / 60)} min ago`;
    }
    if (s < 86400) {
        return `${Math.floor(s / 3600)} h ago`;
    }
    return `${Math.floor(s / 86400)} d ago`;
}
