// Browser driver for a blind UX audit. Holds one Chromium page and takes plain-text commands over local HTTP.
// The auditor never sees this file: its only tool is the `drv` client, and guard.py denies everything else.
// Usage: node server.mjs <appUrl> <runDir> <port>
import { createServer } from "node:http";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";

const [appUrl, runDir, port] = process.argv.slice(2);
const shots = join(runDir, "shots");
mkdirSync(shots, { recursive: true });
const log = (line) =>
  appendFileSync(join(runDir, "actions.log"), `${new Date().toISOString()} ${line}\n`);

const browser = await chromium.launch();
let scheme = "light";
let size = { width: 1280, height: 800 };
let context;
let page;
let shotNo = 0;

async function open() {
  await context?.close();
  context = await browser.newContext({ viewport: size, colorScheme: scheme });
  page = await context.newPage();
  await page.goto(appUrl);
}
await open();

const TAG = `(() => {
  document.querySelectorAll("[data-drv-i]").forEach((e) => e.removeAttribute("data-drv-i"));
  const sel = 'button,a[href],input,textarea,select,summary,[role=button],[role=tab],[role=menuitem],[role=checkbox],[role=switch],[role=link],[role=option],[role=combobox],[tabindex]:not([tabindex="-1"]),.react-flow__node';
  const out = [];
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (r.width < 2 || r.height < 2 || cs.visibility === "hidden" || cs.display === "none") continue;
    if (r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
    const label = (el.getAttribute("aria-label") || el.innerText || el.getAttribute("placeholder") || el.getAttribute("title") || el.value || "").replace(/\\s+/g, " ").trim().slice(0, 70);
    const kind = el.getAttribute("role") || (el.classList.contains("react-flow__node") ? "canvas-card" : el.tagName.toLowerCase() + (el.type && el.tagName === "INPUT" ? ":" + el.type : ""));
    const i = out.length + 1;
    el.setAttribute("data-drv-i", String(i));
    const val = ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) && el.value ? " value=" + JSON.stringify(String(el.value).slice(0, 40)) : "";
    out.push("[" + i + "] " + kind + " " + JSON.stringify(label) + val + (el.disabled ? " (disabled)" : ""));
  }
  return out.slice(0, 140);
})()`;

async function see(tag) {
  await page.waitForTimeout(450);
  const n = String(++shotNo).padStart(3, "0");
  const file = join(shots, `${n}-${tag.replace(/\W+/g, "-").slice(0, 24)}.png`);
  await page.screenshot({ path: file });
  const controls = await page.evaluate(TAG);
  const text = (await page.evaluate("document.body.innerText"))
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 2500);
  return [
    `PAGE: ${await page.title()}  |  window ${size.width}x${size.height}, ${scheme} theme`,
    `SCREENSHOT (open it with Read): ${file}`,
    "",
    "VISIBLE TEXT:",
    text,
    "",
    "CONTROLS ON SCREEN (use the number):",
    ...controls,
  ].join("\n");
}

const target = (i) => page.locator(`[data-drv-i="${i}"]`).first();

const commands = {
  see: async () => see("see"),
  click: async ([i]) => {
    await target(i).click({ timeout: 4000 });
    return see(`click-${i}`);
  },
  dblclick: async ([i]) => {
    await target(i).dblclick({ timeout: 4000 });
    return see(`dblclick-${i}`);
  },
  hover: async ([i]) => {
    await target(i).hover({ timeout: 4000 });
    return see(`hover-${i}`);
  },
  type: async ([i, ...t]) => {
    await target(i).fill(t.join(" "), { timeout: 4000 });
    return see(`type-${i}`);
  },
  press: async ([k]) => {
    await page.keyboard.press(k);
    return see(`press-${k}`);
  },
  scroll: async ([d]) => {
    await page.mouse.wheel(0, d === "up" ? -600 : 600);
    return see(`scroll-${d}`);
  },
  drag: async ([i, dx, dy]) => {
    const b = await target(i).boundingBox();
    if (!b) throw new Error("not on screen");
    const x = b.x + b.width / 2,
      y = b.y + b.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + Number(dx), y + Number(dy), { steps: 12 });
    await page.mouse.up();
    return see(`drag-${i}`);
  },
  resize: async ([w, h]) => {
    size = { width: Number(w), height: Number(h) };
    await page.setViewportSize(size);
    return see("resize");
  },
  theme: async ([t]) => {
    scheme = t === "dark" ? "dark" : "light";
    await page.emulateMedia({ colorScheme: scheme });
    return see(`theme-${scheme}`);
  },
  back: async () => {
    await page.goBack();
    return see("back");
  },
  reload: async () => {
    await page.reload();
    return see("reload");
  },
  restart: async () => {
    await open();
    return see("restart");
  },
};

createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const { cmd, args = [] } = JSON.parse(body || "{}");
  log(`${cmd} ${args.join(" ")}`.trim());
  try {
    if (!commands[cmd])
      throw new Error(`unknown command "${cmd}". Commands: ${Object.keys(commands).join(", ")}`);
    res.end(await commands[cmd](args));
  } catch (e) {
    res.end(
      `COMMAND FAILED: ${String(e.message).split("\n")[0]}\n(That is what happened when you tried it; treat it like a person would.)\n\n${await see("failed").catch(() => "")}`,
    );
  }
}).listen(Number(port), "127.0.0.1", () => console.log(`driver listening on ${port}`));
