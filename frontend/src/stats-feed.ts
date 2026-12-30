import type { ContainerStatsSample } from "../../common/container-stats";

/** The server sends a poll every ~4 s; data older than this is not shown as live (dashes instead). */
export const STATS_STALE_MS = 15000;

type StackStats = Record<string, ContainerStatsSample | null>;

/** Latest stats per "<endpoint>:<stack>", each with its arrival time. */
export class StatsFeed {
    private entries = new Map<string, { stats : StackStats, at : number }>();

    set(key : string, stats : StackStats, now : number = Date.now()) {
        this.entries.set(key, { stats,
            at: now });
    }

    /** Fresh stats, or an empty object (dashes) when unknown or stale */
    get(key : string, now : number = Date.now()) : StackStats {
        const e = this.entries.get(key);
        if (!e || now - e.at > STATS_STALE_MS) {
            return {};
        }
        return e.stats;
    }

    clear() {
        this.entries.clear();
    }
}

export interface StatsSubscriberOptions {
    /** The stack of the open page, null when there is none (add mode) */
    stack : () => string | null;
    send : (kind : "subscribe" | "unsubscribe", stack : string) => void;
    /** Called when the connection drops: the page must forget its numbers */
    onReset : () => void;
}

/**
 * Subscribes to the live stats of the open stack page. It only sends once the login has completed:
 * after a reconnect the raw "connect" event races loginByToken, and the server drops a subscribe from a
 * socket that is not logged in yet.
 */
export class StatsSubscriber {
    private loggedIn = false;
    private subscribed : string | null = null;
    private stopped = false;

    constructor(private opt : StatsSubscriberOptions) {
    }

    start(loggedIn : boolean) {
        this.loggedIn = loggedIn;
        this.sync();
    }

    /** The socket connected. The login is not done yet, so nothing is sent. */
    onConnect() {
        this.loggedIn = false;
    }

    onDisconnect() {
        this.loggedIn = false;
        this.subscribed = null;
        this.opt.onReset();
    }

    /** The app's own "login completed" signal */
    onLoggedIn() {
        this.loggedIn = true;
        this.sync();
    }

    stop() {
        if (this.stopped) {
            return;
        }
        this.stopped = true;
        if (this.subscribed) {
            this.opt.send("unsubscribe", this.subscribed);
            this.subscribed = null;
        }
    }

    private sync() {
        const stack = this.opt.stack();
        if (this.stopped || !this.loggedIn || !stack) {
            return;
        }
        // A login event can repeat; the server treats a duplicate subscribe as a no-op, but do not send it
        if (this.subscribed === stack) {
            return;
        }
        this.subscribed = stack;
        this.opt.send("subscribe", stack);
    }
}
