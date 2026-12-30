/**
 * Concurrency helpers for the update sweep. Pure (no docker / database / socket imports) so they
 * can be tested with mocked lookups.
 *
 * Why the old sweep was slow (see the PR description): stacks, containers and registry lookups all ran
 * one after another, every image paid three requests (HEAD, token, HEAD) because tokens were never
 * kept, and a dead registry cost a full timeout per image.
 */
import { RegistryLookupError, parseImageRef } from "./registry-digest";
import type { RemoteChildrenFn, RemoteDigestFn, StackUpdateResult } from "./update-check-logic";

/** Run `fn` over `items` with at most `limit` in flight. Results keep the input order. */
export async function mapLimit<T, R>(items : T[], limit : number, fn : (item : T, index : number) => Promise<R>) : Promise<R[]> {
    const out : R[] = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i], i);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
    return out;
}

/** Semaphore with a global cap and an optional cap per key (for example per registry). */
export function createLimiter(globalCap : number, perKeyCap : number = globalCap) {
    let active = 0;
    const perKey = new Map<string, number>();
    const waiting : { key : string, start : () => void }[] = [];

    const canStart = (key : string) => active < globalCap && (perKey.get(key) ?? 0) < perKeyCap;
    const pump = () => {
        for (let i = 0; i < waiting.length;) {
            if (canStart(waiting[i].key)) {
                const [ w ] = waiting.splice(i, 1);
                w.start();
            } else {
                i++;
            }
        }
    };

    return {
        run<T>(key : string, fn : () => Promise<T>) : Promise<T> {
            return new Promise<T>((resolve, reject) => {
                const start = () => {
                    active++;
                    perKey.set(key, (perKey.get(key) ?? 0) + 1);
                    fn().then(resolve, reject).finally(() => {
                        active--;
                        perKey.set(key, (perKey.get(key) as number) - 1);
                        pump();
                    });
                };
                if (canStart(key)) {
                    start();
                } else {
                    waiting.push({ key,
                        start });
                }
            });
        },
    };
}

export interface SweepLookupOptions {
    globalCap? : number;
    perRegistryCap? : number;
    /** Index children lookup (multi-arch mismatch check); shares the caps, the dedupe and the dead-registry fail-fast */
    rawChildren? : RemoteChildrenFn;
}

export function registryOf(image : string) : string {
    const ref = parseImageRef(image);
    return "pinned" in ref ? "pinned" : ref.registry;
}

/**
 * Wrap a registry lookup for one sweep:
 *  - the same image reference is looked up once, however many containers use it;
 *  - at most `globalCap` lookups at once and `perRegistryCap` per registry (Docker Hub is not hammered);
 *  - once a registry is unreachable or times out, its other images fail fast with the same error
 *    instead of each waiting out a timeout.
 */
export function createSweepLookup(raw : RemoteDigestFn, opts : SweepLookupOptions = {}) {
    const limiter = createLimiter(opts.globalCap ?? 8, opts.perRegistryCap ?? 4);
    const cache = new Map<string, Promise<string>>();
    const dead = new Map<string, RegistryLookupError>();
    const stats = { calls: 0 };

    // One guarded call: shared limiter, dead-registry fail-fast
    const guarded = <T>(image : string, fn : () => Promise<T>) : Promise<T> => limiter.run(registryOf(image), async () => {
        const down = dead.get(registryOf(image));
        if (down) {
            throw down;
        }
        stats.calls++;
        try {
            return await fn();
        } catch (e) {
            if (e instanceof RegistryLookupError && (e.kind === "unavailable" || e.kind === "timeout")) {
                dead.set(registryOf(image), e);
            }
            throw e;
        }
    });
    const childCache = new Map<string, Promise<string[]>>();
    const lookupChildren : RemoteChildrenFn = (image) => {
        const hit = childCache.get(image);
        if (hit) {
            return hit;
        }
        const p = guarded(image, () => (opts.rawChildren ? opts.rawChildren(image) : Promise.resolve([] as string[])));
        childCache.set(image, p);
        p.catch(() => undefined);
        return p;
    };

    const lookup : RemoteDigestFn = (image) => {
        const hit = cache.get(image);
        if (hit) {
            return hit;
        }
        const p = guarded(image, () => raw(image));
        cache.set(image, p);
        // A rejected shared promise must not become an unhandled rejection when nobody awaits it yet
        p.catch(() => undefined);
        return p;
    };
    return { lookup,
        lookupChildren,
        stats };
}

export interface SweepHooks {
    concurrency? : number;
    onResult? : (result : StackUpdateResult) => void;
    onProgress? : (done : number, total : number) => void;
}

/** Check stacks concurrently. A stack that throws is skipped. Results are reported as they arrive. */
export async function sweepStacks(names : string[], checkOne : (name : string) => Promise<StackUpdateResult | null>, hooks : SweepHooks = {}) : Promise<Map<string, StackUpdateResult>> {
    const out = new Map<string, StackUpdateResult>();
    let done = 0;
    hooks.onProgress?.(0, names.length);
    await mapLimit(names, hooks.concurrency ?? 4, async (name) => {
        try {
            const r = await checkOne(name);
            if (r) {
                out.set(name, r);
                hooks.onResult?.(r);
            }
        } catch (e) {
            // one broken stack must not stop the sweep
        }
        done++;
        hooks.onProgress?.(done, names.length);
    });
    // Keep the input order
    return new Map(names.filter((n) => out.has(n)).map((n) => [ n, out.get(n) as StackUpdateResult ]));
}

/**
 * Re-check some stacks right now and replace their stored results (after an update, so the badges
 * clear without waiting for the next interval). A failed re-check keeps the old result;
 * `checkOne` returning null means the stack is gone and its result is dropped.
 */
export async function refreshStacks(
    store : Map<string, StackUpdateResult>,
    names : string[],
    checkOne : (name : string) => Promise<StackUpdateResult | null>,
    hooks : { persist : () => Promise<void>, notify : () => void },
) : Promise<void> {
    let changed = false;
    await mapLimit(names, 4, async (name) => {
        try {
            const r = await checkOne(name);
            if (r) {
                // Never replace a newer result with an older one (two re-checks of the same stack can finish out of order)
                const old = store.get(name);
                if (old && old.checkedAt > r.checkedAt) {
                    return;
                }
                store.set(name, r);
            } else {
                store.delete(name);
            }
            changed = true;
        } catch (e) {
            // keep the old result, never clear a badge by guessing
        }
    });
    if (changed) {
        await hooks.persist();
        hooks.notify();
    }
}
