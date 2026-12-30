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
