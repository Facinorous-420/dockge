import { containerNeedsUpdate, shortDigest, timeAgo } from "../../common/update-status";
export { containerNeedsUpdate, shortDigest, timeAgo };

/** Whether the Enable all / Disable all buttons are shown (and enabled): only while global Auto update is on. */
export function bulkButtonsVisible(settings : { autoUpdate? : unknown } | null | undefined) : boolean {
    return settings?.autoUpdate === true;
}

interface ContainerLike {
    service? : string;
    status? : string;
    reason? : string;
    gitRepo? : string;
    gitBehind? : number;
    localDigest? : string;
    remoteDigest? : string;
}

/** The check result of one service of a stack, matched by stack and service name only (not by how many services the stack has). */
export function findContainerStatus<T extends ContainerLike>(results : { stack : string, containers : T[] }[], stack : string, service : string) : T | null {
    const result = results.find((r) => r.stack === stack);
    return result?.containers.find((c) => c.service === service) ?? null;
}

/** When the stack was last checked (ms), or null. */
export function findCheckedAt(results : { stack : string, checkedAt? : number }[], stack : string) : number | null {
    return results.find((r) => r.stack === stack)?.checkedAt ?? null;
}

/** "Why" line: the short local and registry digests and when it was checked. No full digests, no secrets. */
export function whyText(c : ContainerLike, checkedAt? : number | null, now : number = Date.now()) : string {
    const parts : string[] = [];
    if (c.localDigest || c.remoteDigest) {
        parts.push(`local ${shortDigest(c.localDigest) || "?"}, registry ${shortDigest(c.remoteDigest) || "?"}`);
    }
    const ago = timeAgo(checkedAt, now);
    if (ago) {
        parts.push("checked " + ago);
    }
    return parts.join(", ");
}

/** What the per-container badge shows. `update` is the yellow "Update available" badge. */
export function containerBadge(c : ContainerLike | null | undefined, checkedAt? : number | null, now : number = Date.now()) : { kind : "none" | "update" | "local" | "unknown" | "error", tooltip : string } {
    if (!c) {
        return { kind: "none",
            tooltip: "" };
    }
    const why = whyText(c, checkedAt, now);
    if (containerNeedsUpdate(c)) {
        const parts : string[] = [];
        if (c.status === "update") {
            parts.push(c.reason ? `New image available (${c.reason})` : "New image available");
        }
        if (typeof c.gitBehind === "number" && c.gitBehind > 0) {
            parts.push(`Git behind: ${c.gitRepo ?? "repo"} (${c.gitBehind})`);
        }
        if (why) {
            parts.push(why);
        }
        return { kind: "update",
            tooltip: parts.join("; ") };
    }
    if (c.status === "local" || c.status === "unknown" || c.status === "error") {
        const ago = timeAgo(checkedAt, now);
        const text = [ c.reason ?? "", c.status === "unknown" && why ? why : (ago ? "checked " + ago : "") ].filter(Boolean).join("; ");
        return { kind: c.status,
            tooltip: text };
    }
    return { kind: "none",
        tooltip: "" };
}

/** The "update" badge in the stack list: driven by the stack's updateAvailable, never by auto update settings. */
export function stackListBadge(stack : { updateAvailable? : boolean, updateInfo? : string, updateCheckedAt? : number | null } | null | undefined, now : number = Date.now()) : { show : boolean, tooltip : string } {
    const ago = timeAgo(stack?.updateCheckedAt, now);
    const info = stack?.updateInfo ?? "";
    return {
        show: stack?.updateAvailable === true,
        tooltip: ago && info ? `${info}; checked ${ago}` : info,
    };
}

/** Text next to the Check now button: progress while a sweep runs, else when it last ran. */
export function checkStatusText(status : { checking? : boolean, lastCheck? : number | null, progress? : { done : number, total : number } | null }, now : number = Date.now()) : string {
    if (status.checking) {
        const p = status.progress;
        return p && p.total > 0 ? `Checking... ${p.done}/${p.total}` : "Checking...";
    }
    return status.lastCheck ? `Last checked ${timeAgo(status.lastCheck, now)}` : "Never checked";
}

export interface AutoUpdateRecordLike {
    kind : "updated" | "failed" | "skipped";
    at : number;
    message : string;
}

/** The small status line on the stack page: what the last auto update of the stack did. Empty when it never ran. */
export function autoUpdateLine(record : AutoUpdateRecordLike | null | undefined) : string {
    if (!record) {
        return "";
    }
    if (record.kind === "updated") {
        const d = new Date(record.at);
        const pad = (n : number) => String(n).padStart(2, "0");
        return `Auto updated ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    return `Auto update ${record.kind === "failed" ? "failed" : "skipped"}: ${record.message}`;
}
