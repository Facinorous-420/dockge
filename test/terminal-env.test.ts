import { test } from "node:test";
import assert from "node:assert/strict";
import * as pty from "@homebridge/node-pty-prebuilt-multiarch";
import { Terminal } from "../backend/terminal";
import { DockgeServer } from "../backend/dockge-server";

const LEAKY = { COLUMNS: "199",
    LINES: "77",
    TMUX: "/tmp/tmux-1/default,1,0",
    TMUX_PANE: "%1",
    STY: "1.pts",
    WINDOW: "0",
    WINDOWID: "42",
    TERMCAP: "x",
    DOCKGE_TEST_KEEP: "kept" };

/** Run `env` in a real pty and parse its output to a map. */
function envOf(start : (done : (out : string) => void) => void) : Promise<Record<string, string>> {
    return new Promise((resolve) => start((out) => {
        const env : Record<string, string> = {};
        for (const line of out.replace(/\r/g, "").split("\n")) {
            const i = line.indexOf("=");
            if (i > 0) {
                env[line.slice(0, i)] = line.slice(i + 1);
            }
        }
        resolve(env);
    }));
}

test("a Dockge terminal child sees exactly the environment node-pty gives by default (as on master): no COLUMNS, LINES, TMUX leaks", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, LEAKY);
    try {
        // Before this PR: pty.spawn without an env option (node-pty uses and sanitises process.env)
        const master = await envOf((done) => {
            let out = "";
            const p = pty.spawn("/usr/bin/env", [], { name: "t-env-test",
                cwd: "/tmp",
                cols: 80,
                rows: 10 });
            p.onData((d) => (out += d));
            p.onExit(() => done(out));
        });
        // After: the real Terminal class
        const ours = await envOf((done) => {
            const t = new Terminal({} as DockgeServer, "t-env-test", "/usr/bin/env", [], "/tmp");
            let out = "";
            t.onExit(() => done(out));
            t.start();
            t.ptyProcess!.onData((d) => (out += d));
        });
        for (const k of [ "COLUMNS", "LINES", "TMUX", "TMUX_PANE", "STY", "WINDOW", "WINDOWID", "TERMCAP" ]) {
            assert.ok(!(k in ours), k + " must not reach the terminal");
        }
        assert.equal(ours.DOCKGE_TEST_KEEP, "kept");
        assert.deepEqual(ours, master);
    } finally {
        for (const k of Object.keys(LEAKY)) {
            if (k in saved) {
                process.env[k] = saved[k];
            } else {
                delete process.env[k];
            }
        }
    }
});
