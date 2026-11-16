// Reproducible README screenshots. Run `npm run dev` in another terminal, then `npm run screenshots`.
import { createRequire } from "node:module";
const { chromium, devices } = createRequire(import.meta.url)("playwright");
const base = process.env.BASE || "http://127.0.0.1:5186/";
const out = process.env.OUT || "docs";
const browser = await chromium.launch();
const errors = [];

async function shot(name, url, { device, viewport = { width: 1400, height: 1000 }, full = false, clip, waitFor = "body[data-state=done]" } = {}) {
  const ctx = await browser.newContext(device ? { ...devices[device], deviceScaleFactor: 2 } : { viewport, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on("console", (m) => m.type() === "error" && errors.push(`${name}: ${m.text()}`));
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  await page.goto(base + url, { waitUntil: "networkidle" });
  await page.waitForSelector(waitFor, { timeout: 15000 });
  await page.waitForTimeout(400);
  const target = clip ? page.locator(clip) : page;
  await target.screenshot({ path: `${out}/${name}.png`, fullPage: full && !clip });
  await ctx.close();
}

await shot("overview", "?run=refund-large&approve=yes&pace=0", { viewport: { width: 1400, height: 1000 }, full: true });
await shot("approval", "?run=refund-large&pace=0", { viewport: { width: 1000, height: 900 }, clip: "section[aria-labelledby=h-run]", waitFor: "#approval:not([hidden])" });
await shot("injection", "?run=injection&pace=0", { viewport: { width: 1000, height: 1200 }, clip: "section[aria-labelledby=h-run]" });
await shot("loop", "?run=loop&pace=0", { viewport: { width: 1000, height: 900 }, clip: "section[aria-labelledby=h-run]" });
await shot("evaluation", "?pace=0", { viewport: { width: 1400, height: 1000 }, clip: "aside section:first-child", waitFor: "body[data-state=ready]" });
await shot("mobile", "?run=oversize&pace=0", { device: "iPhone 13", full: true });
await browser.close();
if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
console.log("no console errors");
