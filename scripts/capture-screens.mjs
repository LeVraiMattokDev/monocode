// Capture the real workspace UI in headless Chromium with native services
// mocked (tests/browser/screens.tsx). Usage:
//   node scripts/capture-screens.mjs <outDir> [--url http://127.0.0.1:1436]
// Requires a running `npx vite --mode benchmark --port 1436`.
import { chromium } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const outDir = process.argv[2] ?? "screens";
const urlIndex = process.argv.indexOf("--url");
const base =
  urlIndex > 0 ? process.argv[urlIndex + 1] : "http://127.0.0.1:1436";
const only = process.env.SCREENS_ONLY?.split(",");
mkdirSync(outDir, { recursive: true });

const sizes = [
  ["1280x800", 1280, 800],
  ["1920x1080", 1920, 1080],
  ["small-900x600", 900, 600],
];
// Each scenario: query string for screens.html plus optional steps.
const scenarios = JSON.parse(process.env.SCREENS_SCENARIOS ?? "null") ?? [
  { name: "classic", query: "" },
  { name: "focused", query: "ls.insetLayout=1" },
  { name: "wallpaper-classic", query: "wallpaper" },
  { name: "wallpaper-focused", query: "wallpaper&ls.insetLayout=1" },
  {
    name: "pixel-new-thread",
    query: "wallpaper&ls.insetLayout=1&ls.newThreadBackgroundEffect=dither",
    steps: [{ press: "Control+t", wait: 1200 }],
  },
  { name: "light", query: "ls.colorScheme=light", colorScheme: "light" },
  { name: "empty", query: "empty" },
  {
    // One thread waiting on an approval, one working, and one that finishes
    // while another thread is focused.
    name: "focused-statuses",
    query: "ls.insetLayout=1&statuses",
    steps: [
      { type: "Ajoute les groupes par statut.", wait: 200 },
      { press: "Enter", wait: 600 },
      { press: "Control+4", wait: 3500 },
    ],
  },
  {
    name: "settings-mcp",
    query: "ls.externalMcpAccess=1",
    steps: [
      { press: "Control+,", wait: 800 },
      { click: "text=MCP", wait: 1000 },
    ],
  },
];

const browser = await chromium.launch({
  executablePath: process.env.SCREENS_CHROMIUM || undefined,
});
for (const scenario of scenarios) {
  if (only && !only.includes(scenario.name)) continue;
  for (const [label, width, height] of sizes) {
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
      colorScheme: scenario.colorScheme ?? "dark",
    });
    const page = await context.newPage();
    // Render as the Windows build would: Ctrl shortcuts, Windows title bar.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "platform", { get: () => "Win32" });
      Object.defineProperty(navigator, "userAgent", {
        get: () =>
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36",
      });
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${base}/tests/browser/screens.html?${scenario.query}`);
    // A cold Vite start can serve the page before React mounts; wait for
    // real UI so no capture comes out as a single flat colour.
    await page.waitForFunction(
      () => (document.getElementById("root")?.innerText.trim().length ?? 0) > 0,
      undefined,
      { timeout: 30000 },
    );
    await page.waitForTimeout(1500);
    for (const step of scenario.steps ?? []) {
      if (step.type) await page.keyboard.type(step.type);
      if (step.press) await page.keyboard.press(step.press);
      if (step.click) await page.locator(step.click).first().click();
      if (step.wait) await page.waitForTimeout(step.wait);
    }
    await page.waitForTimeout(400);
    const file = join(outDir, `${scenario.name}-${label}.png`);
    await page.screenshot({ path: file });
    console.log(file, errors.length ? `errors: ${errors.join(" | ")}` : "");
    await context.close();
  }
}
await browser.close();
