/**
 * Update check interval. Stored in seconds (setting `updateCheckIntervalSeconds`).
 * The older setting `updateCheckIntervalHours` is read as a fallback so nothing is lost on upgrade.
 */
export const MIN_INTERVAL_SECONDS = 5 * 60;
export const MAX_INTERVAL_SECONDS = 30 * 86400;
export const DEFAULT_INTERVAL_SECONDS = 6 * 3600;

export type IntervalUnit = "minutes" | "hours" | "days";
const UNIT_SECONDS : Record<IntervalUnit, number> = { minutes: 60,
    hours: 3600,
    days: 86400 };

/** Clamp to the allowed range; anything unusable becomes the default. */
export function normalizeIntervalSeconds(value : unknown) : number {
    const n = Number(value);
    if (value === null || value === undefined || value === "" || !Number.isFinite(n)) {
        return DEFAULT_INTERVAL_SECONDS;
    }
    return Math.min(Math.max(Math.floor(n), MIN_INTERVAL_SECONDS), MAX_INTERVAL_SECONDS);
}

/** Strict version for user input: out of range is an error with a readable message. */
export function validateIntervalSeconds(value : unknown) : number {
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
        throw new Error("The update check interval must be a number");
    }
    const n = value;
    if (n < MIN_INTERVAL_SECONDS) {
        throw new Error("The update check interval must be at least 5 minutes");
    }
    if (n > MAX_INTERVAL_SECONDS) {
        throw new Error("The update check interval must be at most 30 days");
    }
    return Math.floor(n);
}

/** Effective interval from the stored settings: seconds win, else the old hours value, else the default. */
export function intervalFromSettings(settings : { updateCheckIntervalSeconds? : unknown, updateCheckIntervalHours? : unknown } | null | undefined) : number {
    const s = Number(settings?.updateCheckIntervalSeconds);
    if (settings?.updateCheckIntervalSeconds !== null && settings?.updateCheckIntervalSeconds !== undefined && Number.isFinite(s) && s > 0) {
        return normalizeIntervalSeconds(s);
    }
    const h = Number(settings?.updateCheckIntervalHours);
    if (Number.isFinite(h) && h >= 1) {
        return normalizeIntervalSeconds(h * 3600);
    }
    return DEFAULT_INTERVAL_SECONDS;
}

/** Largest unit that divides the interval evenly. */
export function splitInterval(seconds : number) : { value : number, unit : IntervalUnit } {
    for (const unit of [ "days", "hours", "minutes" ] as IntervalUnit[]) {
        if (seconds % UNIT_SECONDS[unit] === 0) {
            return { value: seconds / UNIT_SECONDS[unit],
                unit };
        }
    }
    return { value: Math.round(seconds / 60),
        unit: "minutes" };
}

export function toIntervalSeconds(value : number, unit : IntervalUnit) : number {
    return Math.round(value * UNIT_SECONDS[unit]);
}

/** "every 6 hours", "every day", "every 30 minutes". */
export function describeInterval(seconds : number) : string {
    const { value, unit } = splitInterval(seconds);
    const singular = unit.slice(0, -1);
    if (value === 1) {
        return singular === "hour" || singular === "day" || singular === "minute" ? `every ${singular}` : `every ${value} ${unit}`;
    }
    return `every ${value} ${unit}`;
}

/** Is a new check due? `intervalSeconds` is clamped to the allowed range. */
export function isCheckDue(lastCheck : number | null, now : number, intervalSeconds : unknown) : boolean {
    if (!lastCheck) {
        return true;
    }
    return now - lastCheck >= normalizeIntervalSeconds(intervalSeconds) * 1000;
}
