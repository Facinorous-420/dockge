/**
 * Pure helpers for the live container stats on the stack page (used by the backend poller and by the
 * Container card). No I/O here. All numbers come from Docker's stats document.
 */

/** Shown instead of a number when there is no value (stopped container, no sample yet, daemon error). */
export const DASH = "–";

/** Ring radius in SVG units: a 40 unit box with a 3 unit stroke leaves r = 20 - 1.5 - 1 = 17.5; 17 keeps the stroke inside. */
export const RING_RADIUS = 17;

export interface ContainerStatsSample {
    /** CPU in percent of one core (can exceed 100 on multi-core hosts), null before the second sample */
    cpu : number | null;
    /** Memory in use, without the page cache, in bytes */
    memUsage : number | null;
    /** Memory limit in bytes, null when no limit is set */
    memLimit : number | null;
    /** Cumulative bytes since the container started */
    blkRead : number | null;
    blkWrite : number | null;
    netRx : number | null;
    netTx : number | null;
}

export interface Humanized {
    value : string;
    unit : string;
}

const UNITS = [ "B", "K", "M", "G", "T", "P" ];

function isNum(v : unknown) : v is number {
    return typeof v === "number" && Number.isFinite(v);
}

/** Round to one decimal below 10, to an integer from 10 up; never a trailing ".0". */
function roundShort(n : number) : string {
    if (n < 10) {
        return String(Math.round(n * 10) / 10);
    }
    return String(Math.round(n));
}

/** Bytes to a short value and a unit chosen per value: 5.8 M, 33 M, 10 G. 1024 based. */
export function formatBytes(bytes : number | null | undefined) : Humanized {
    if (!isNum(bytes) || bytes < 0) {
        return { value: DASH,
            unit: "" };
    }
    let n = bytes;
    let i = 0;
    while (n >= 1024 && i < UNITS.length - 1) {
        n /= 1024;
        i++;
    }
    // Rounding can carry into the next unit (1023.9 K -> 1024 K): move up once.
    if (i < UNITS.length - 1 && Number(roundShort(n)) >= 1024) {
        n /= 1024;
        i++;
    }
    return { value: i === 0 ? String(Math.round(n)) : roundShort(n),
        unit: UNITS[i] };
}

export interface CpuInput {
    cpuTotal? : number;
    preCpuTotal? : number;
    system? : number;
    preSystem? : number;
    onlineCpus? : number;
}

/**
 * CPU % the standard way (as `docker stats`): cpu delta / system delta * online CPUs * 100.
 * Null when there is no previous sample (first sample), a counter went backwards (container restarted),
 * or no system time elapsed.
 */
export function computeCpuPercent(i : CpuInput) : number | null {
    if (!isNum(i.cpuTotal) || !isNum(i.preCpuTotal) || !isNum(i.system) || !isNum(i.preSystem)) {
        return null;
    }
    if (i.preSystem <= 0) {
        return null;
    }
    const cpuDelta = i.cpuTotal - i.preCpuTotal;
    const sysDelta = i.system - i.preSystem;
    if (cpuDelta < 0 || sysDelta <= 0) {
        return null;
    }
    const cpus = isNum(i.onlineCpus) && i.onlineCpus > 0 ? i.onlineCpus : 1;
    return (cpuDelta / sysDelta) * cpus * 100;
}

export type CpuLevel = "ok" | "warning" | "danger" | "none";

/** Green by default, amber above 80 %, red above 95 %. */
export function cpuLevel(cpu : number | null | undefined) : CpuLevel {
    if (!isNum(cpu) || cpu < 0) {
        return "none";
    }
    if (cpu > 95) {
        return "danger";
    }
    if (cpu > 80) {
        return "warning";
    }
    return "ok";
}

export interface RingArc {
    circumference : number;
    /** Length of the drawn arc */
    dash : number;
    /** False when there is nothing to draw (no value or 0) */
    visible : boolean;
    /** Degrees to rotate the circle: SVG circles start at 3 o'clock, this moves the start to 6 o'clock; the arc runs clockwise */
    rotate : number;
}

/** Arc geometry for a CPU ring. Values above 100 are clamped (multi-core); the label still shows the real number. */
export function ringArc(percent : number | null | undefined, r : number = RING_RADIUS) : RingArc {
    const circumference = 2 * Math.PI * r;
    const p = isNum(percent) && percent > 0 ? Math.min(percent, 100) : 0;
    const dash = (p / 100) * circumference;
    return { circumference,
        dash,
        visible: dash > 0,
        rotate: 90 };
}

/** No limit set: Docker reports the host memory (or a huge number) as the limit. */
export function memLimitOrNull(limit : unknown, hostMem : number) : number | null {
    if (!isNum(limit) || limit <= 0 || limit >= hostMem || limit >= 2 ** 60) {
        return null;
    }
    return limit;
}

type Obj = Record<string, unknown>;

function obj(v : unknown) : Obj | null {
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Obj : null;
}

function num(v : unknown) : number | undefined {
    return isNum(v) ? v : undefined;
}

function sumBlk(list : unknown, op : string) : number | null {
    if (!Array.isArray(list)) {
        return null;
    }
    let total = 0;
    let found = false;
    for (const e of list) {
        const o = obj(e);
        if (o && typeof o.op === "string" && o.op.toLowerCase() === op && isNum(o.value)) {
            total += o.value;
            found = true;
        }
    }
    return found ? total : null;
}

/** Turn one Docker `GET /containers/{id}/stats?stream=false` document into a sample. Never throws. */
export function parseStatsSample(raw : unknown, hostMem : number) : ContainerStatsSample {
    const d = obj(raw) ?? {};
    const cpu = obj(d.cpu_stats) ?? {};
    const pre = obj(d.precpu_stats) ?? {};
    const mem = obj(d.memory_stats) ?? {};
    const memStats = obj(mem.stats) ?? {};
    const blk = obj(d.blkio_stats) ?? {};
    const nets = obj(d.networks);

    const cpuPct = computeCpuPercent({
        cpuTotal: num(obj(cpu.cpu_usage)?.total_usage),
        preCpuTotal: num(obj(pre.cpu_usage)?.total_usage),
        system: num(cpu.system_cpu_usage),
        preSystem: num(pre.system_cpu_usage),
        onlineCpus: num(cpu.online_cpus) ?? percpuCount(cpu),
    });

    // Same as the docker CLI: usage minus the inactive file cache (cgroup v1 name, then v2 name)
    let memUsage : number | null = null;
    const usage = num(mem.usage);
    if (usage !== undefined) {
        const cache = num(memStats.total_inactive_file) ?? num(memStats.inactive_file) ?? 0;
        memUsage = cache < usage ? usage - cache : usage;
    }

    let netRx : number | null = null;
    let netTx : number | null = null;
    if (nets) {
        for (const k of Object.keys(nets)) {
            const n = obj(nets[k]);
            if (!n) {
                continue;
            }
            if (isNum(n.rx_bytes)) {
                netRx = (netRx ?? 0) + n.rx_bytes;
            }
            if (isNum(n.tx_bytes)) {
                netTx = (netTx ?? 0) + n.tx_bytes;
            }
        }
    }

    return {
        cpu: cpuPct,
        memUsage,
        memLimit: memLimitOrNull(mem.limit, hostMem),
        blkRead: sumBlk(blk.io_service_bytes_recursive, "read"),
        blkWrite: sumBlk(blk.io_service_bytes_recursive, "write"),
        netRx,
        netTx,
    };
}

export interface StatsView {
    cpuText : string;
    /** Accessible label of the ring, e.g. "CPU 16%" */
    cpuLabel : string;
    cpuLevel : CpuLevel;
    arc : RingArc;
    mem : Humanized;
    /** Memory use against the limit, 0..1, null when no limit is set */
    memFraction : number | null;
    read : Humanized;
    write : Humanized;
    tx : Humanized;
    rx : Humanized;
}

/** Everything the card shows, as strings. A stopped container (or no sample) is all dashes with no arc. */
export function statsView(running : boolean, s : ContainerStatsSample | null | undefined) : StatsView {
    const live = running && s ? s : null;
    const cpu = live && isNum(live.cpu) ? live.cpu : null;
    const cpuText = cpu === null ? DASH : ringText(cpu);
    const memFraction = live && isNum(live.memUsage) && isNum(live.memLimit) && live.memLimit > 0
        ? Math.min(1, live.memUsage / live.memLimit)
        : null;
    return {
        cpuText,
        cpuLabel: "CPU " + (cpu === null ? DASH : Math.round(cpu) + "%"),
        cpuLevel: cpuLevel(cpu),
        arc: ringArc(cpu),
        mem: formatBytes(live?.memUsage),
        memFraction,
        read: formatBytes(live?.blkRead),
        write: formatBytes(live?.blkWrite),
        tx: formatBytes(live?.netTx),
        rx: formatBytes(live?.netRx),
    };
}

/** Text inside the 31px ring: "16%" up to 99, then the bare number ("250") and ">999" beyond, so it always fits. */
export function ringText(cpu : number) : string {
    const n = Math.round(cpu);
    if (n < 100) {
        return n + "%";
    }
    return n > 999 ? ">999" : String(n);
}

/** Older daemons omit online_cpus: use the length of percpu_usage, like the docker CLI. */
function percpuCount(cpu : Record<string, unknown>) : number | undefined {
    const usage = obj(cpu.cpu_usage);
    const list = usage?.percpu_usage;
    return Array.isArray(list) && list.length > 0 ? list.length : undefined;
}
