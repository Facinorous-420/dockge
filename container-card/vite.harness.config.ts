import { defineConfig, mergeConfig } from "vite";
import base from "./vite.config.ts";
const out = process.env.OUT ?? "/tmp/t189/dist-before";
export default mergeConfig(base, defineConfig({ root: "/home/agent/repos/dockge-wt-t_189d7dc2/frontend", build: { outDir: out, emptyOutDir: true, rollupOptions: { input: "/home/agent/repos/dockge-wt-t_189d7dc2/frontend/harness.html" } } }));
