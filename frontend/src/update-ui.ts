/** Whether the Enable all / Disable all buttons are shown (and enabled): only while global Auto update is on. */
export function bulkButtonsVisible(settings : { autoUpdate? : unknown } | null | undefined) : boolean {
    return settings?.autoUpdate === true;
}

import { containerNeedsUpdate } from "../../common/update-status";
export { containerNeedsUpdate };

interface ContainerLike { service? : string, status? : string, reason? : string, gitRepo? : string, gitBehind? : number }

/** The check result of one service of a stack, matched by stack and service name only (not by how many services the stack has). */
export function findContainerStatus<T extends ContainerLike>(results : { stack : string, containers : T[] }[], stack : string, service : string) : T | null {
    const result = results.find((r) => r.stack === stack);
    return result?.containers.find((c) => c.service === service) ?? null;
}

/** What the per-container badge shows. `update` is the yellow "Update available" badge. */
export function containerBadge(c : ContainerLike | null | undefined) : { kind : "none" | "update" | "local" | "unknown" | "error", tooltip : string } {
    if (!c) {
        return { kind: "none",
            tooltip: "" };
    }
    if (containerNeedsUpdate(c)) {
        const parts : string[] = [];
        if (c.status === "update") {
            parts.push("New image available");
        }
        if (typeof c.gitBehind === "number" && c.gitBehind > 0) {
            parts.push(`Git behind: ${c.gitRepo ?? "repo"} (${c.gitBehind})`);
        }
        return { kind: "update",
            tooltip: parts.join("; ") };
    }
    if (c.status === "local" || c.status === "unknown" || c.status === "error") {
        return { kind: c.status,
            tooltip: c.reason ?? "" };
    }
    return { kind: "none",
        tooltip: "" };
}

/** The "update" badge in the stack list: driven by the stack's updateAvailable, never by auto update settings. */
export function stackListBadge(stack : { updateAvailable? : boolean, updateInfo? : string } | null | undefined) : { show : boolean, tooltip : string } {
    return {
        show: stack?.updateAvailable === true,
        tooltip: stack?.updateInfo ?? "",
    };
}
