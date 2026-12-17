import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { evaluateRawSnapshot, summarizeDomAudit, type RawDomSnapshot } from "./dom-audit.js";
import type { Brief, CapturedState, RenderResult, StateAction, ViewportAudit, ViewportSpec } from "./types.js";

export function resolveBrowserExecutable(): string | undefined {
  const override = process.env.DI_BROWSER_PATH?.trim();
  if (override && existsSync(override)) return override;

  const cacheDirs = [
    join(homedir(), "Library/Caches/ms-playwright"),
    join(homedir(), ".cache/ms-playwright"),
  ];
  for (const cacheDir of cacheDirs) {
    if (!existsSync(cacheDir)) continue;
    const entries = readdirSync(cacheDir).filter((e) => e.startsWith("chromium-")).sort().reverse();
    for (const entry of entries) {
      const candidates = [
        join(cacheDir, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        join(cacheDir, entry, "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        join(cacheDir, entry, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
        join(cacheDir, entry, "chrome-linux/chrome"),
      ];
      const hit = candidates.find((p) => existsSync(p));
      if (hit) return hit;
    }
  }

  const systemCandidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ];
  return systemCandidates.find((p) => existsSync(p));
}

export async function launchBrowser(): Promise<Browser> {
  const executablePath = resolveBrowserExecutable();
  if (!executablePath) {
    throw new Error(
      "No Chromium/Chrome executable found. Install Chrome, run `npx playwright-core install chromium`, or set DI_BROWSER_PATH."
    );
  }
  return chromium.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
}

async function applyNetworkIsolation(ctx: BrowserContext, allowedLocalOrigin?: string): Promise<void> {
  await ctx.route("**/*", (route) => {
    const reqUrl = route.request().url();
    if (reqUrl.startsWith("file://") || reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")) {
      return route.continue();
    }
    if (allowedLocalOrigin && reqUrl.startsWith(allowedLocalOrigin)) {
      return route.continue();
    }
    return route.abort("blockedbyclient");
  });
}

async function runAction(page: Page, action: StateAction): Promise<string | null> {
  try {
    if (action.type === "wait") {
      await page.waitForTimeout(action.ms);
      return null;
    }
    if (action.type === "press") {
      await page.keyboard.press(action.key);
      await page.waitForTimeout(150);
      return null;
    }
    const loc = page.locator(action.selector).first();
    await loc.waitFor({ state: "visible", timeout: 2000 });
    if (action.type === "click") await loc.click({ timeout: 2000 });
    else if (action.type === "fill") await loc.fill(action.value, { timeout: 2000 });
    else if (action.type === "hover") await loc.hover({ timeout: 2000 });
    await page.waitForTimeout(200);
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
    return `Action ${action.type} failed: ${msg}`;
  }
}

// Raw JS string prevents esbuild/tsx keepNames (__name) from transforming browser-evaluated code.
const COLLECT_DOM_JS = String.raw`
(function collectDom(isMobile) {
  const probeCanvas = document.createElement("canvas");
  probeCanvas.width = 1;
  probeCanvas.height = 1;
  const probeCtx = probeCanvas.getContext("2d", { willReadFrequently: true });

  function toRgba(colorStr) {
    if (!colorStr || colorStr === "transparent") return [0, 0, 0, 0];
    if (!probeCtx) return [0, 0, 0, 1];
    probeCtx.clearRect(0, 0, 1, 1);
    probeCtx.fillStyle = "rgba(0,0,0,0)";
    probeCtx.fillStyle = colorStr;
    probeCtx.fillRect(0, 0, 1, 1);
    const d = probeCtx.getImageData(0, 0, 1, 1).data;
    return [d[0] || 0, d[1] || 0, d[2] || 0, (d[3] === undefined ? 255 : d[3]) / 255];
  }
  function blend(fg, bg) {
    const a = fg[3] + bg[3] * (1 - fg[3]);
    if (a === 0) return [0, 0, 0, 0];
    return [
      (fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / a,
      (fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / a,
      (fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / a,
      a,
    ];
  }
  function lum(c) {
    const lin = function (v) {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
  }
  function ratio(fg, bg) {
    const eff = fg[3] < 1 ? blend(fg, bg) : fg;
    const l1 = lum(eff);
    const l2 = lum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }
  function effectiveBg(el) {
    const chain = [];
    let cur = el;
    while (cur) {
      const bg = toRgba(getComputedStyle(cur).backgroundColor);
      if (bg[3] > 0) chain.push(bg);
      if (bg[3] >= 0.999) break;
      cur = cur.parentElement;
    }
    const prefersDark =
      getComputedStyle(document.documentElement).colorScheme.includes("dark") &&
      window.matchMedia("(prefers-color-scheme: dark)").matches;
    let acc = prefersDark ? [18, 18, 18, 1] : [255, 255, 255, 1];
    for (let i = chain.length - 1; i >= 0; i--) acc = blend(chain[i], acc);
    return acc;
  }
  function isVisible(el) {
    if (el.closest("[hidden], template, script, style, noscript")) return false;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0.5 || r.height <= 0.5) return false;
    if (r.width <= 1.5 && r.height <= 1.5 && cs.overflow === "hidden") return false;
    return true;
  }
  function describe(el) {
    const tag = el.tagName.toLowerCase();
    const aria = (el.getAttribute("aria-label") || "").trim();
    const text = (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 28);
    const id = el.id ? "#" + el.id : "";
    return aria ? tag + ' "' + aria + '"' : text ? tag + ' "' + text + '"' : tag + id;
  }
  function hasDirectText(el) {
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && (node.textContent || "").trim().length > 0) return true;
    }
    return false;
  }

  const typeStyleSet = new Set();
  const lowContrast = [];
  const truncatedText = [];
  const skipTags = new Set(["script", "style", "noscript", "svg", "path", "circle", "rect", "line", "polygon", "title"]);

  for (const el of document.querySelectorAll("body *")) {
    const tag = el.tagName.toLowerCase();
    if (skipTags.has(tag) || !isVisible(el)) continue;
    const cs = getComputedStyle(el);
    if (hasDirectText(el)) {
      const size = Math.round(parseFloat(cs.fontSize) * 10) / 10;
      const weight = cs.fontWeight;
      const transform = cs.textTransform === "none" ? "" : " " + cs.textTransform;
      const style = cs.fontStyle === "normal" ? "" : " " + cs.fontStyle;
      typeStyleSet.add(size + "px/" + weight + transform + style);

      const text = (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 32);
      if (text.length > 0 && !el.closest(":disabled, [aria-disabled='true']")) {
        const cr = ratio(toRgba(cs.color), effectiveBg(el));
        const nw = Number(weight) || (weight === "bold" ? 700 : 400);
        const req = size >= 24 || (size >= 18.66 && nw >= 700) ? 3.0 : 4.5;
        if (cr < req - 0.05) {
          lowContrast.push({ text, ratio: cr, required: req, fg: cs.color, bg: "" });
        }
      }
      if (
        (cs.overflowX === "hidden" || cs.overflowX === "clip") &&
        cs.whiteSpace === "nowrap" &&
        el.scrollWidth > el.clientWidth + 2 &&
        el.clientWidth > 10
      ) {
        truncatedText.push('"' + text + '"');
      }
    }
  }

  const minTarget = isMobile ? 44 : 24;
  const smallTouchTargets = [];
  let interactiveCount = 0;
  for (const el of document.querySelectorAll("a[href], button, input:not([type='hidden']), select, textarea, [role='button'], [role='tab'], summary, [tabindex='0']")) {
    if (!isVisible(el)) continue;
    interactiveCount++;
    const r = el.getBoundingClientRect();
    if (el.tagName.toLowerCase() === "a" && getComputedStyle(el).display === "inline") continue;
    if (r.width < minTarget - 0.5 || r.height < minTarget - 0.5) {
      smallTouchTargets.push({ label: describe(el), width: Math.round(r.width), height: Math.round(r.height) });
    }
  }

  const smallMobileInputs = [];
  const missingEnterKeyHint = [];
  const unlabeledInputs = [];
  const textInputTypes = new Set(["text", "email", "search", "password", "url", "tel"]);
  const noZoomInputTypes = new Set(["file", "checkbox", "radio", "range", "color"]);
  for (const el of document.querySelectorAll("input:not([type='hidden']):not([type='submit']):not([type='button']), textarea, select")) {
    if (!isVisible(el)) continue;
    const cs = getComputedStyle(el);
    const fs = Math.round(parseFloat(cs.fontSize) * 10) / 10;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "text").toLowerCase();
    if (isMobile && fs < 16 && !(tag === "input" && noZoomInputTypes.has(type))) {
      smallMobileInputs.push({ label: describe(el), fontSize: fs });
    }
    if (isMobile && (tag === "textarea" || (tag === "input" && textInputTypes.has(type))) && !el.getAttribute("enterkeyhint")) {
      missingEnterKeyHint.push(describe(el));
    }
    const id = el.getAttribute("id");
    const hasFor = id ? Boolean(document.querySelector('label[for="' + CSS.escape(id) + '"]')) : false;
    const hasWrap = Boolean(el.closest("label"));
    const hasAria = Boolean((el.getAttribute("aria-label") || "").trim() || (el.getAttribute("aria-labelledby") || "").trim());
    if (!hasFor && !hasWrap && !hasAria) unlabeledInputs.push(describe(el));
  }

  const unlabeledButtons = [];
  for (const el of document.querySelectorAll("button, a[href], [role='button']")) {
    if (!isVisible(el)) continue;
    const text = (el.textContent || "").trim();
    const aria = (el.getAttribute("aria-label") || "").trim() || (el.getAttribute("aria-labelledby") || "").trim();
    const imgEl = el.querySelector("img[alt]");
    const imgAlt = imgEl ? (imgEl.getAttribute("alt") || "").trim() : "";
    const svgTitleEl = el.querySelector("svg title");
    const svgTitle = svgTitleEl ? (svgTitleEl.textContent || "").trim() : "";
    if (!text && !aria && !imgAlt && !svgTitle) unlabeledButtons.push(describe(el));
  }

  let positiveTabIndexCount = 0;
  for (const el of document.querySelectorAll("[tabindex]")) {
    if (Number(el.getAttribute("tabindex")) > 0) positiveTabIndexCount++;
  }

  const styleText = Array.from(document.querySelectorAll("style")).map((s) => s.textContent || "").join("\n");
  const uses100VhWithoutDvh = /\b100vh\b/.test(styleText) && !/\b100dvh\b/.test(styleText);
  const maxScrollWidth = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0);

  return {
    horizontalOverflowPx: Math.max(0, maxScrollWidth - window.innerWidth),
    maxScrollWidth,
    typeStyles: Array.from(typeStyleSet).sort(),
    smallTouchTargets,
    smallMobileInputs,
    missingEnterKeyHint,
    lowContrast,
    unlabeledInputs,
    unlabeledButtons,
    truncatedText,
    positiveTabIndexCount,
    mainCount: document.querySelectorAll("main").length,
    h1Count: document.querySelectorAll("h1").length,
    hasLang: Boolean((document.documentElement.getAttribute("lang") || "").trim()),
    hasTitle: document.title.trim().length > 0,
    hasColorSchemeMeta: Boolean(document.querySelector("meta[name='color-scheme']")),
    redundantDialogRoleCount: document.querySelectorAll("dialog[role='dialog'], dialog[aria-modal]").length,
    customDialogRoleCount: document.querySelectorAll("[role='dialog']:not(dialog)").length,
    uses100VhWithoutDvh,
    interactiveCount,
  };
})
`;

type CollectedMetrics = Omit<
  RawDomSnapshot,
  "viewport" | "width" | "height" | "isMobile" | "consoleErrors" | "pageErrors"
> & { maxScrollWidth: number };

async function collectRawSnapshot(
  page: Page,
  vp: ViewportSpec,
  consoleErrors: string[],
  pageErrors: string[]
): Promise<RawDomSnapshot> {
  const metrics = (await page.evaluate(`${COLLECT_DOM_JS}(${vp.isMobile ? "true" : "false"})`)) as CollectedMetrics;
  const { maxScrollWidth, ...rest } = metrics;
  const horizontalOverflowPx = Math.max(rest.horizontalOverflowPx, maxScrollWidth - vp.width);
  return {
    viewport: vp.name,
    width: vp.width,
    height: vp.height,
    isMobile: vp.isMobile,
    ...rest,
    horizontalOverflowPx,
    consoleErrors: [...consoleErrors],
    pageErrors: [...pageErrors],
  };
}

export interface RenderOptions {
  target: string;
  outDir: string;
  relativeBaseDir: string;
  viewports: ViewportSpec[];
  states?: Brief["states"];
  recordVideo?: boolean;
  blockNetwork?: boolean;
  browser?: Browser;
}

export async function renderAndAudit(opts: RenderOptions): Promise<RenderResult> {
  mkdirSync(opts.outDir, { recursive: true });
  const isRemote = /^https?:\/\//i.test(opts.target);
  const url = isRemote ? opts.target : pathToFileURL(resolve(opts.target)).toString();
  const blockNetwork = opts.blockNetwork ?? !isRemote;

  const ownBrowser = !opts.browser;
  const browser = opts.browser ?? (await launchBrowser());
  const allConsoleErrors: string[] = [];
  const allPageErrors: string[] = [];
  const capturedStates: CapturedState[] = [];
  const viewportAudits: ViewportAudit[] = [];
  let videoPath: string | undefined;

  const vpMap = new Map(opts.viewports.map((v) => [v.name, v]));
  const states =
    opts.states && opts.states.length > 0
      ? opts.states
      : opts.viewports.map((v) => ({ name: v.name, viewport: v.name, actions: [] as StateAction[] }));

  const makeCtx = async (vp: ViewportSpec, extra?: Parameters<Browser["newContext"]>[0]) => {
    const ctx = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      isMobile: vp.isMobile,
      hasTouch: vp.isMobile,
      deviceScaleFactor: vp.isMobile ? 2 : 1,
      ...extra,
    });
    if (blockNetwork) await applyNetworkIsolation(ctx);
    return ctx;
  };

  try {
    for (const vp of opts.viewports) {
      const vpConsole: string[] = [];
      const vpErrors: string[] = [];
      const ctx = await makeCtx(vp);
      const page = await ctx.newPage();
      page.on("console", (m) => {
        if (m.type() === "error") {
          const txt = m.text();
          if (blockNetwork && txt.includes("ERR_BLOCKED_BY_CLIENT")) return;
          vpConsole.push(txt);
          allConsoleErrors.push(`[${vp.name}] ${txt}`);
        }
      });
      page.on("pageerror", (e) => {
        vpErrors.push(e.message);
        allPageErrors.push(`[${vp.name}] ${e.message}`);
      });
      await page.goto(url, { waitUntil: "networkidle", timeout: 15000 }).catch(async () => {
        await page.goto(url, { waitUntil: "load", timeout: 15000 });
      });
      await page.waitForTimeout(250);
      viewportAudits.push(evaluateRawSnapshot(await collectRawSnapshot(page, vp, vpConsole, vpErrors)));
      await ctx.close();
    }

    for (const st of states) {
      const vp = vpMap.get(st.viewport) ?? opts.viewports[0]!;
      const ctx = await makeCtx(vp);
      const page = await ctx.newPage();
      await page.goto(url, { waitUntil: "networkidle", timeout: 15000 }).catch(async () => {
        await page.goto(url, { waitUntil: "load", timeout: 15000 });
      });
      await page.waitForTimeout(250);
      const warnings: string[] = [];
      for (const action of st.actions) {
        const w = await runAction(page, action);
        if (w) warnings.push(w);
      }
      const pngAbs = join(opts.outDir, `${st.name}.png`);
      await page.screenshot({ path: pngAbs, fullPage: true });
      capturedStates.push({
        name: st.name,
        viewport: vp.name,
        screenshotPath: relative(opts.relativeBaseDir, pngAbs).replace(/\\/g, "/"),
        actionWarnings: warnings,
      });
      await ctx.close();
    }

    if (opts.recordVideo) {
      const primaryVp = opts.viewports[0]!;
      const primaryStates = states.filter((s) => s.viewport === primaryVp.name && s.actions.length > 0);
      if (primaryStates.length > 0) {
        const tmpVideoDir = join(opts.outDir, ".tmp-video");
        mkdirSync(tmpVideoDir, { recursive: true });
        try {
          const ctx = await makeCtx(primaryVp, {
            recordVideo: {
              dir: tmpVideoDir,
              size: { width: Math.min(primaryVp.width, 1280), height: Math.min(primaryVp.height, 900) },
            },
          });
          const page = await ctx.newPage();
          await page.goto(url, { waitUntil: "load", timeout: 15000 });
          await page.waitForTimeout(600);
          for (const st of primaryStates) {
            for (const action of st.actions) await runAction(page, action);
            await page.waitForTimeout(600);
          }
          const vid = page.video();
          await ctx.close();
          if (vid) {
            const recorded = await vid.path();
            const finalAbs = join(opts.outDir, "walkthrough.webm");
            if (existsSync(recorded)) {
              renameSync(recorded, finalAbs);
              videoPath = relative(opts.relativeBaseDir, finalAbs).replace(/\\/g, "/");
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
          console.warn(`Video recording skipped (${msg}). Run \`npx playwright-core install ffmpeg\` to enable.`);
        } finally {
          rmSync(tmpVideoDir, { recursive: true, force: true });
        }
      }
    }
  } finally {
    if (ownBrowser) await browser.close();
  }

  return {
    states: capturedStates,
    videoPath,
    audit: summarizeDomAudit(viewportAudits),
    consoleErrors: allConsoleErrors,
    pageErrors: allPageErrors,
  };
}

export async function captureUrlScreenshot(
  url: string,
  outPath: string,
  mobile = false,
  browser?: Browser
): Promise<string> {
  mkdirSync(dirname(resolve(outPath)), { recursive: true });
  const own = !browser;
  const b = browser ?? (await launchBrowser());
  try {
    const ctx = await b.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile,
      hasTouch: mobile,
      deviceScaleFactor: mobile ? 2 : 1,
    });
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: "networkidle", timeout: 20000 }).catch(async () => {
      await page.goto(url, { waitUntil: "load", timeout: 20000 });
    });
    await page.waitForTimeout(400);
    await page.screenshot({ path: resolve(outPath), fullPage: false });
    await ctx.close();
    return resolve(outPath);
  } finally {
    if (own) await b.close();
  }
}
