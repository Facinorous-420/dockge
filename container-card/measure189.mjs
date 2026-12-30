// usage: node measure189.mjs <port> <label> [shotsDir]
import { chromium } from "playwright-core";
import fs from "node:fs";
const [ , , port, label, shots ] = process.argv;
const b = await chromium.launch({ executablePath: "/tmp/chromium", args: ["--no-sandbox","--use-gl=angle","--use-angle=swiftshader","--no-zygote","--single-process"] });
const widths = [320, 375, 768, 1024, 1366, 1920];
const results = [];
const p = await b.newPage({ viewport: { width: 1000, height: 900 }, deviceScaleFactor: 1 });
p.on("pageerror", e => console.log("ERR", e.message));
for (const theme of ["dark", "light"]) for (const scenario of ["worst", "normal", "stopped"]) for (const w of widths) {
  await p.setViewportSize({ width: w, height: 900 });
  await p.goto(`http://localhost:${port}/harness.html?theme=${theme}&scenario=${scenario}`);
  await p.waitForTimeout(500);
  const r = await p.evaluate(() => {
    const rect = (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
    const inter = (a, c) => Math.min(a.right, c.right) - Math.max(a.left, c.left) > 1.5 && Math.min(a.bottom, c.bottom) - Math.max(a.top, c.top) > 1.5;
    const nm = (el) => (el.getAttribute("data-testid") || el.className?.toString().split(" ").slice(0,3).join(".") || el.tagName.toLowerCase()) + ":" + (el.textContent || "").trim().slice(0, 14);
    const card = document.querySelector("#cards .shadow-box.container");
    const cr = rect(card);
    const hits = [];
    const els = [...card.querySelectorAll("h4, .image, .badge, a.btn, button.btn, .btn-group, [data-testid=update-status], a[target]")].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    for (let i = 0; i < els.length; i++) for (let j = i + 1; j < els.length; j++) {
      const a = els[i], c = els[j];
      if (a.contains(c) || c.contains(a)) continue;
      if (inter(rect(a), rect(c))) hits.push(nm(a) + " x " + nm(c));
    }
    const outside = els.filter(e => { const r = rect(e); return r.right > cr.right + 0.5 || r.left < cr.left - 0.5; }).map(nm);
    const btns = [...card.querySelectorAll(".btn")].map(e => Math.round(e.getBoundingClientRect().height));
    return { hits, outside, cardW: Math.round(cr.right - cr.left), cardH: Math.round(cr.bottom - cr.top), scrollW: document.documentElement.scrollWidth, btnHeights: [...new Set(btns)] };
  });
  results.push({ theme, scenario, w, ...r });
  if (shots && scenario === "worst") { const el = await p.$("#cards"); await el.screenshot({ path: `${shots}/${label}-${scenario}-${theme}-${w}.png` }); }
}
fs.writeFileSync(`/tmp/t189/${label}.json`, JSON.stringify(results, null, 1));
let bad = 0;
for (const r of results) { if (r.hits.length || r.outside.length || r.scrollW > r.w) { bad++; console.log(r.theme, r.scenario, r.w, "card", r.cardW, "hits:", [...new Set(r.hits)].join(" | "), "outside:", r.outside.join(","), r.scrollW > r.w ? "HSCROLL " + r.scrollW : ""); } }
console.log(label, "cases", results.length, "failing", bad);
await b.close(); process.exit(bad ? 1 : 0);
