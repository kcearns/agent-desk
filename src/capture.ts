import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";

/**
 * Screenshots (desktop + mobile) and a short scroll-through video of a page, for attaching to reviews.
 *
 *   node src/capture.ts http://localhost:5173 /path/to/outdir [--no-video]
 *
 * Uses the system Chromium (AGENT_DESK_CHROMIUM overrides the path). Only http(s) URLs.
 */

export async function capture(url: string, outDir: string, video = true) {
  if (!/^https?:\/\//i.test(url)) throw new Error("only http(s) URLs");
  const out = resolve(outDir);
  mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.AGENT_DESK_CHROMIUM ?? "/usr/bin/chromium" });
  const files: { screenshots: string[]; video?: string } = { screenshots: [] };
  try {
    for (const [name, viewport, isMobile] of [
      ["desktop", { width: 1440, height: 900 }, false],
      ["mobile", { width: 390, height: 844 }, true],
    ] as const) {
      const ctx = await browser.newContext({ viewport, isMobile, deviceScaleFactor: isMobile ? 2 : 1 });
      const page = await ctx.newPage();
      await page.goto(url, { waitUntil: "networkidle", timeout: 30000 });
      const file = join(out, `${name}.png`);
      await page.screenshot({ path: file, fullPage: true });
      files.screenshots.push(file);
      await ctx.close();
    }
    if (video) {
      const dir = join(out, "video-tmp");
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, recordVideo: { dir, size: { width: 1280, height: 720 } } });
      const page = await ctx.newPage();
      await page.goto(url, { waitUntil: "networkidle", timeout: 30000 });
      await page.waitForTimeout(1200);
      const height = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
      const steps = Math.min(40, Math.max(1, Math.ceil(height / 200)));
      for (let i = 1; i <= steps; i++) {
        await page.evaluate((y) => scrollTo({ top: y, behavior: "smooth" }), (height * i) / steps);
        await page.waitForTimeout(250);
      }
      await page.waitForTimeout(800);
      await ctx.close();
      const recorded = readdirSync(dir).find((f) => f.endsWith(".webm"));
      if (recorded) {
        files.video = join(out, "demo.webm");
        renameSync(join(dir, recorded), files.video);
      }
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    await browser.close();
  }
  return files;
}

if (import.meta.main) {
  const [url, outDir, ...flags] = process.argv.slice(2);
  if (!url || !outDir) {
    console.error("usage: node src/capture.ts <url> <outdir> [--no-video]");
    process.exit(2);
  }
  try {
    console.log(JSON.stringify(await capture(url, outDir, !flags.includes("--no-video")), null, 2));
  } catch (e) {
    console.error(JSON.stringify({ error: (e as Error).message }));
    process.exit(1);
  }
}
