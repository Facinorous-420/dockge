import { test } from "node:test";
import assert from "node:assert/strict";
import { formatBytes, computeCpuPercent, ringArc, cpuLevel, parseStatsSample, memLimitOrNull, statsView, RING_RADIUS } from "../common/container-stats";

const DASH = "–";

test("formatBytes: short units per value with sensible decimals", () => {
    assert.deepEqual(formatBytes(0), { value: "0",
        unit: "B" });
    assert.deepEqual(formatBytes(512), { value: "512",
        unit: "B" });
    assert.deepEqual(formatBytes(1024), { value: "1",
        unit: "K" });
    assert.deepEqual(formatBytes(5.8 * 1024 * 1024), { value: "5.8",
        unit: "M" });
    assert.deepEqual(formatBytes(33 * 1024 * 1024), { value: "33",
        unit: "M" });
    assert.deepEqual(formatBytes(10 * 1024 ** 3), { value: "10",
        unit: "G" });
    assert.deepEqual(formatBytes(2.5 * 1024 ** 4), { value: "2.5",
        unit: "T" });
});

test("formatBytes: rounding never shows 1024 of a unit and never a trailing .0", () => {
    assert.deepEqual(formatBytes(1023.9 * 1024), { value: "1",
        unit: "M" });
    assert.deepEqual(formatBytes(9.97 * 1024 * 1024), { value: "10",
        unit: "M" });
    assert.deepEqual(formatBytes(2 * 1024 * 1024), { value: "2",
        unit: "M" });
});

test("formatBytes: missing or invalid values are a dash", () => {
    for (const v of [ null, undefined, NaN, -1, Infinity ]) {
        assert.deepEqual(formatBytes(v as number), { value: DASH,
            unit: "" });
    }
});

test("computeCpuPercent: standard delta formula times online CPUs", () => {
    const p = computeCpuPercent({ cpuTotal: 2_000_000,
        preCpuTotal: 1_000_000,
        system: 20_000_000,
        preSystem: 10_000_000,
        onlineCpus: 4 });
    assert.equal(p, 40);
});

test("computeCpuPercent: first sample (no previous counters) is null", () => {
    assert.equal(computeCpuPercent({ cpuTotal: 5,
        preCpuTotal: 0,
        system: 100,
        preSystem: 0,
        onlineCpus: 2 }), null);
    assert.equal(computeCpuPercent({ cpuTotal: 5,
        preCpuTotal: undefined,
        system: 100,
        preSystem: undefined,
        onlineCpus: 2 }), null);
});

test("computeCpuPercent: counter reset or no elapsed system time is null, idle is 0", () => {
    assert.equal(computeCpuPercent({ cpuTotal: 10,
        preCpuTotal: 500,
        system: 2000,
        preSystem: 1000,
        onlineCpus: 2 }), null);
    assert.equal(computeCpuPercent({ cpuTotal: 10,
        preCpuTotal: 5,
        system: 1000,
        preSystem: 1000,
        onlineCpus: 2 }), null);
    assert.equal(computeCpuPercent({ cpuTotal: 500,
        preCpuTotal: 500,
        system: 2000,
        preSystem: 1000,
        onlineCpus: 2 }), 0);
});

test("computeCpuPercent: falls back to 1 CPU when the count is unknown, can exceed 100", () => {
    assert.equal(computeCpuPercent({ cpuTotal: 200,
        preCpuTotal: 100,
        system: 200,
        preSystem: 100,
        onlineCpus: 0 }), 100);
    assert.equal(computeCpuPercent({ cpuTotal: 400,
        preCpuTotal: 100,
        system: 200,
        preSystem: 100,
        onlineCpus: 2 }), 600);
});

test("ringArc: 0, 50, 100 and over 100 (clamped)", () => {
    const c = 2 * Math.PI * RING_RADIUS;
    const a0 = ringArc(0);
    assert.equal(a0.visible, false);
    assert.equal(a0.dash, 0);
    const a50 = ringArc(50);
    assert.ok(Math.abs(a50.dash - c / 2) < 1e-9);
    assert.equal(a50.circumference, c);
    const a100 = ringArc(100);
    assert.ok(Math.abs(a100.dash - c) < 1e-9);
    const a250 = ringArc(250);
    assert.ok(Math.abs(a250.dash - c) < 1e-9);
    assert.equal(a250.visible, true);
});

test("ringArc: starts at 6 o'clock and runs clockwise; no value means no arc", () => {
    assert.equal(ringArc(10).rotate, 90);
    for (const v of [ null, NaN, -5 ]) {
        const a = ringArc(v as number);
        assert.equal(a.visible, false);
        assert.equal(a.dash, 0);
    }
});

test("cpuLevel: green, amber above 80, red above 95", () => {
    assert.equal(cpuLevel(0), "ok");
    assert.equal(cpuLevel(80), "ok");
    assert.equal(cpuLevel(80.1), "warning");
    assert.equal(cpuLevel(95), "warning");
    assert.equal(cpuLevel(95.1), "danger");
    assert.equal(cpuLevel(400), "danger");
    assert.equal(cpuLevel(null), "none");
});

test("parseStatsSample: reads a Docker stats document (cgroup v2, one network, blkio)", () => {
    const s = parseStatsSample({
        cpu_stats: { cpu_usage: { total_usage: 2_000_000 },
            system_cpu_usage: 20_000_000,
            online_cpus: 4 },
        precpu_stats: { cpu_usage: { total_usage: 1_000_000 },
            system_cpu_usage: 10_000_000 },
        memory_stats: { usage: 100 * 1024 * 1024,
            limit: 512 * 1024 * 1024,
            stats: { inactive_file: 40 * 1024 * 1024 } },
        blkio_stats: { io_service_bytes_recursive: [{ major: 8,
            minor: 0,
            op: "read",
            value: 1000 }, { major: 8,
            minor: 0,
            op: "write",
            value: 2000 }, { major: 8,
            minor: 16,
            op: "Read",
            value: 24 }, { op: "total",
            value: 9999 }] },
        networks: { eth0: { rx_bytes: 10,
            tx_bytes: 20 },
        eth1: { rx_bytes: 5,
            tx_bytes: 1 } },
    }, 64 * 1024 ** 3);
    assert.equal(s.cpu, 40);
    assert.equal(s.memUsage, 60 * 1024 * 1024);
    assert.equal(s.memLimit, 512 * 1024 * 1024);
    assert.equal(s.blkRead, 1024);
    assert.equal(s.blkWrite, 2000);
    assert.equal(s.netRx, 15);
    assert.equal(s.netTx, 21);
});

test("parseStatsSample: cgroup v1 cache, missing blkio and networks (host network) give null I/O", () => {
    const s = parseStatsSample({
        cpu_stats: { cpu_usage: { total_usage: 1 },
            system_cpu_usage: 1 },
        precpu_stats: {},
        memory_stats: { usage: 50,
            limit: 2 ** 62,
            stats: { total_inactive_file: 20 } },
    }, 1024);
    assert.equal(s.cpu, null);
    assert.equal(s.memUsage, 30);
    assert.equal(s.memLimit, null);
    assert.equal(s.blkRead, null);
    assert.equal(s.blkWrite, null);
    assert.equal(s.netRx, null);
    assert.equal(s.netTx, null);
});

test("parseStatsSample: junk input never throws", () => {
    for (const raw of [ null, undefined, 5, "x", [], {}]) {
        const s = parseStatsSample(raw, 1024);
        assert.equal(s.cpu, null);
        assert.equal(s.memUsage, null);
    }
});

test("memLimitOrNull: a limit at or above host memory means no limit is set", () => {
    assert.equal(memLimitOrNull(512, 1024), 512);
    assert.equal(memLimitOrNull(1024, 1024), null);
    assert.equal(memLimitOrNull(0, 1024), null);
    assert.equal(memLimitOrNull(undefined, 1024), null);
});

test("statsView: running container with a limit", () => {
    const v = statsView(true, { cpu: 16.4,
        memUsage: 33 * 1024 * 1024,
        memLimit: 100 * 1024 * 1024,
        blkRead: 5.8 * 1024 * 1024,
        blkWrite: 10 * 1024 ** 3,
        netTx: 2048,
        netRx: 0 });
    assert.equal(v.cpuText, "16%");
    assert.equal(v.cpuLabel, "CPU 16%");
    assert.equal(v.cpuLevel, "ok");
    assert.equal(v.arc.visible, true);
    assert.deepEqual(v.mem, { value: "33",
        unit: "M" });
    assert.ok(Math.abs((v.memFraction as number) - 0.33) < 1e-9);
    assert.deepEqual(v.read, { value: "5.8",
        unit: "M" });
    assert.deepEqual(v.write, { value: "10",
        unit: "G" });
    assert.deepEqual(v.tx, { value: "2",
        unit: "K" });
    assert.deepEqual(v.rx, { value: "0",
        unit: "B" });
});

test("statsView: no limit means no memory bar; over-100 CPU shows the real number with a clamped arc", () => {
    const v = statsView(true, { cpu: 250.4,
        memUsage: 1,
        memLimit: null,
        blkRead: 0,
        blkWrite: 0,
        netTx: 0,
        netRx: 0 });
    assert.equal(v.memFraction, null);
    assert.equal(v.cpuText, "250");
    assert.equal(v.cpuLevel, "danger");
    assert.equal(v.arc.dash, v.arc.circumference);
});

test("statsView: stopped container, or no sample yet, shows dashes and no arc", () => {
    for (const v of [ statsView(false, { cpu: 50,
        memUsage: 5,
        memLimit: 10,
        blkRead: 1,
        blkWrite: 1,
        netTx: 1,
        netRx: 1 }), statsView(true, null) ]) {
        assert.equal(v.cpuText, DASH);
        assert.equal(v.cpuLabel, "CPU –");
        assert.equal(v.arc.visible, false);
        assert.equal(v.cpuLevel, "none");
        assert.equal(v.mem.value, DASH);
        assert.equal(v.read.value, DASH);
        assert.equal(v.tx.value, DASH);
        assert.equal(v.memFraction, null);
    }
});

test("parseStatsSample: online_cpus missing falls back to the length of percpu_usage (as the docker CLI)", () => {
    const doc = {
        cpu_stats: { cpu_usage: { total_usage: 300,
            percpu_usage: [ 1, 1, 1, 1 ] },
        system_cpu_usage: 2000 },
        precpu_stats: { cpu_usage: { total_usage: 100 },
            system_cpu_usage: 1000 },
    };
    // 200 / 1000 * 4 cpus * 100
    assert.equal(parseStatsSample(doc, 1e12).cpu, 80);
    // an explicit online_cpus wins
    const withOnline = { ...doc,
        cpu_stats: { ...doc.cpu_stats,
            online_cpus: 2 } };
    assert.equal(parseStatsSample(withOnline, 1e12).cpu, 40);
});

test("statsView: the ring label always fits: no percent sign from 100, '>999' beyond, full value in the accessible label", () => {
    const mk = (cpu : number) => statsView(true, { cpu,
        memUsage: 1,
        memLimit: null,
        blkRead: 0,
        blkWrite: 0,
        netRx: 0,
        netTx: 0 });
    assert.equal(mk(16).cpuText, "16%");
    assert.equal(mk(99.4).cpuText, "99%");
    assert.equal(mk(100).cpuText, "100");
    assert.equal(mk(250).cpuText, "250");
    assert.equal(mk(1235).cpuText, ">999");
    assert.equal(mk(1235).cpuLabel, "CPU 1235%");
    assert.equal(mk(250).cpuLabel, "CPU 250%");
});
