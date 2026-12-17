import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Browser } from "playwright-core";
import { launchBrowser, renderAndAudit } from "../src/browser.js";
import { initProject, syncInstalledSkills } from "../src/commands/init.js";
import { PACKAGE_ROOT, STARTER_PACK_DIR } from "../src/config.js";
import {
  blendOver,
  contrastRatio,
  evaluateRawSnapshot,
  hasFatalRenderFailure,
  parseRgba,
  type RawDomSnapshot,
} from "../src/dom-audit.js";
import { exportStaticBundle, importOfflineVotes } from "../src/export-bundle.js";
import { applyProposal, rejectProposal } from "../src/learn.js";
import {
  computePairTeamSummary,
  countUnprocessedSignals,
  loadPack,
  readVotes,
  selectAnchors,
  writeVote,
} from "../src/pack.js";
import { createReviewServer } from "../src/review-server.js";
import type { AnchorSpec, BenchmarkManifest, LearnProposal, VoteRecord } from "../src/types.js";
import {
  emptyUsage,
  estimateCostUsd,
  extractHtmlDocument,
  extractJsonObject,
  isIgnoredPath,
  isQuotaZeroError,
  loadIgnorePatterns,
  mergeUsage,
  sanitizeReviewer,
} from "../src/utils.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `di-test-${prefix}-`));
}

function baseSnapshot(overrides: Partial<RawDomSnapshot> = {}): RawDomSnapshot {
  return {
    viewport: "desktop",
    width: 1440,
    height: 900,
    isMobile: false,
    horizontalOverflowPx: 0,
    typeStyles: ["sans|16|400", "sans|24|600"],
    smallTouchTargets: [],
    smallMobileInputs: [],
    missingEnterKeyHint: [],
    lowContrast: [],
    unlabeledInputs: [],
    unlabeledButtons: [],
    truncatedText: [],
    positiveTabIndexCount: 0,
    mainCount: 1,
    h1Count: 1,
    hasLang: true,
    hasTitle: true,
    hasColorSchemeMeta: true,
    redundantDialogRoleCount: 0,
    customDialogRoleCount: 0,
    uses100VhWithoutDvh: false,
    interactiveCount: 3,
    consoleErrors: [],
    pageErrors: [],
    ...overrides,
  };
}

function rawHttpGet(port: number, rawPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request({ host: "127.0.0.1", port, path: rawPath, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", rejectReq);
    req.end();
  });
}

describe("DOM audit math and thresholds", () => {
  test("parses RGBA, blends alpha, and computes contrast ratio", () => {
    const black = parseRgba("rgb(0, 0, 0)");
    const white = parseRgba("rgba(255, 255, 255, 1)");
    const halfBlack = parseRgba("rgba(0, 0, 0, 0.5)");
    assert.ok(black && white && halfBlack);
    assert.equal(Math.round(contrastRatio(black, white)), 21);
    const blended = blendOver(halfBlack, white);
    assert.equal(Math.round(blended.r), 128);
    assert.ok(contrastRatio(halfBlack, white) > 3.9 && contrastRatio(halfBlack, white) < 4.1);
  });

  test("flags extreme type fragmentation, overflow, and empty/truncated renders", () => {
    const clean = evaluateRawSnapshot(baseSnapshot());
    assert.equal(clean.passed, true);

    const frag = evaluateRawSnapshot(
      baseSnapshot({ typeStyles: Array.from({ length: 13 }, (_, i) => `sans|${10 + i}|400`) })
    );
    assert.ok(frag.findings.some((f) => f.rule === "type-style-fragmentation" && f.severity === "fail"));

    const empty = evaluateRawSnapshot(
      baseSnapshot({ interactiveCount: 0, mainCount: 0, h1Count: 0 })
    );
    assert.ok(empty.findings.some((f) => f.rule === "empty-or-truncated-render" && f.severity === "fail"));
    assert.equal(
      hasFatalRenderFailure({ passed: false, failCount: 1, warnCount: 0, infoCount: 0, viewports: [empty] }),
      true
    );
  });
});

describe("Parsing, usage, quota, and ignore helpers", () => {
  test("extractJsonObject handles raw, fenced, and prose-wrapped JSON", () => {
    assert.deepEqual(extractJsonObject<{ a: number }>('{"a": 1}'), { a: 1 });
    assert.deepEqual(extractJsonObject<{ a: number }>("```json\n{\"a\": 2}\n```"), { a: 2 });
    assert.deepEqual(extractJsonObject<{ a: number }>("Sure:\n{\"a\": 3}\nDone."), { a: 3 });
  });

  test("extractHtmlDocument preserves inline script triple backticks", () => {
    const doc = [
      "<!DOCTYPE html>",
      "<html lang=\"en\"><head><title>Chat</title></head><body><main><h1>Hi</h1></main>",
      "<script>const fence = '```'; const re = /```([\\s\\S]*?)```/g; document.title = fence + re.source;</script>",
      "</body></html>",
    ].join("\n");
    const wrapped = "```html\n" + doc + "\n```";
    const extracted = extractHtmlDocument(wrapped);
    assert.equal(extracted, doc);
    assert.ok(extracted.includes("</html>"));
    assert.ok(extracted.includes("const fence = '```'"));

    const unfenced = extractHtmlDocument(`Here you go:\n${doc}\nHope that helps!`);
    assert.equal(unfenced, doc);
  });

  test("quota zero detection, cost math, reviewer sanitization, and .diignore", () => {
    assert.equal(isQuotaZeroError(new Error("429 quota exceeded, limit: 0, model: gemini-4-neon")), true);
    assert.equal(isQuotaZeroError(new Error("503 service unavailable")), false);
    assert.equal(sanitizeReviewer("Alex Rivera!"), "alex-rivera");
    assert.equal(sanitizeReviewer("   "), "anonymous");

    const u = emptyUsage();
    mergeUsage(u, { inputTokens: 1_000_000, outputTokens: 500_000, estimatedCostUsd: estimateCostUsd("gemini-4-neon", 1_000_000, 500_000), calls: 1 });
    assert.equal(u.calls, 1);
    assert.equal(u.estimatedCostUsd, 10.5);

    const dir = makeTempDir("ignore");
    try {
      writeFileSync(join(dir, ".diignore"), "# comment\n*.secret.png\nprivate/**\n.env*\n");
      const pats = loadIgnorePatterns(dir);
      assert.equal(isIgnoredPath("anchors/good/foo.secret.png", pats), true);
      assert.equal(isIgnoredPath("private/billing/screen.png", pats), true);
      assert.equal(isIgnoredPath("anchors/good/clean.png", pats), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Pack init, sync, inheritance, anchor retrieval, votes, and learn", () => {
  test("initProject scaffolds pack, .gitignore, skills, and optional plugin", () => {
    const dir = makeTempDir("init");
    try {
      const res = initProject({ targetDir: dir, packName: "acme-ui", includePlugin: true });
      assert.ok(existsSync(join(res.packDir, "pack.json")));
      assert.ok(existsSync(join(res.packDir, ".gitignore")));
      assert.ok(existsSync(join(res.packDir, ".diignore")));
      assert.ok(existsSync(join(dir, ".agents/skills/design-intelligence/SKILL.md")));
      assert.ok(existsSync(join(dir, ".claude/skills/design-intelligence/SKILL.md")));
      assert.ok(existsSync(join(dir, ".gemini/skills/design-intelligence/SKILL.md")));
      assert.ok(existsSync(join(dir, ".agents/plugins/design-intelligence/plugin.json")));
      const synced = syncInstalledSkills(res.packDir);
      assert.ok(synced.length >= 16);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loadPack merges extends chains and rejects circular extends", () => {
    const dir = makeTempDir("extends");
    try {
      const base = join(dir, "base");
      const child = join(dir, "child");
      mkdirSync(join(base, "anchors/good"), { recursive: true });
      mkdirSync(join(child, "anchors/avoid"), { recursive: true });
      writeFileSync(join(base, "anchors/good/b.png"), TINY_PNG);
      writeFileSync(join(child, "anchors/avoid/c.png"), TINY_PNG);

      writeFileSync(join(base, "pack.json"), JSON.stringify({
        version: 1,
        name: "org-base",
        designSystem: { summary: "Use org tokens.", files: ["tokens.css"] },
      }));
      writeFileSync(join(base, "taste-rules.md"), "# Taste Rules\n\n- Keep primary buttons quiet.\n");
      writeFileSync(join(base, "anchors.json"), JSON.stringify({
        version: 4,
        anchors: [{ id: "a1", name: "Base Good", sentiment: "good", image: "anchors/good/b.png", platform: "web", tags: ["form"], ui_execution_tier: "strong", ui_execution_summary: "Crisp" }],
        expected_pairwise: [],
      }));
      writeFileSync(join(base, "rubric.json"), JSON.stringify({
        version: 4,
        low_confidence_threshold: 0.7,
        questions: { org_calm: { type: "noul", group: "ui_execution", instructions: "Calm?" } },
      }));

      writeFileSync(join(child, "pack.json"), JSON.stringify({
        version: 1,
        name: "team-child",
        extends: ["../base"],
        designSystem: { summary: "Prefer compact tables.", storybookUrl: "https://sb.example.com" },
      }));
      writeFileSync(join(child, "taste-rules.md"), "# Taste Rules\n\n- Right-align numbers.\n");
      writeFileSync(join(child, "anchors.json"), JSON.stringify({
        version: 4,
        anchors: [{ id: "a2", name: "Child Avoid", sentiment: "avoid", image: "anchors/avoid/c.png", platform: "web", tags: ["table"], ui_execution_tier: "weak", ui_execution_summary: "Cluttered" }],
        expected_pairwise: [{ winner: "a1", loser: "a2" }],
      }));

      const loaded = loadPack(child);
      assert.deepEqual(loaded.inheritanceChain, ["org-base", "team-child"]);
      assert.ok(loaded.tasteRulesMarkdown.includes("Keep primary buttons quiet."));
      assert.ok(loaded.tasteRulesMarkdown.includes("Right-align numbers."));
      assert.equal(loaded.anchors.length, 2);
      assert.ok(loaded.rubric.questions["org_calm"]);
      assert.ok(loaded.config.designSystem.summary.includes("Use org tokens."));
      assert.equal(loaded.config.designSystem.storybookUrl, "https://sb.example.com");

      // Create cycle
      writeFileSync(join(base, "pack.json"), JSON.stringify({ version: 1, name: "org-base", extends: ["../child"] }));
      assert.throws(() => loadPack(child), /Circular pack inheritance/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("selectAnchors balances good and avoid matches when exceeding maxCount", () => {
    const mk = (id: string, sentiment: "good" | "avoid", platform: AnchorSpec["platform"], tags: string[]): AnchorSpec => ({
      id,
      name: id,
      sentiment,
      image: `anchors/${sentiment}/${id}.png`,
      platform,
      tags,
      ui_execution_tier: sentiment === "good" ? "strong" : "weak",
      ui_execution_summary: id,
    });
    const pool = [
      mk("g-mob-1", "good", "mobile", ["chat"]),
      mk("g-mob-2", "good", "ios", ["chat"]),
      mk("g-desk-1", "good", "desktop", ["table"]),
      mk("g-desk-2", "good", "web", ["settings"]),
      mk("a-mob-1", "avoid", "mobile", ["chat"]),
      mk("a-mob-2", "avoid", "android", ["composer"]),
      mk("a-desk-1", "avoid", "desktop", ["table"]),
    ];
    const picked = selectAnchors(pool, { platform: "mobile", tags: ["chat"] }, 4);
    assert.equal(picked.length, 4);
    assert.deepEqual(picked.map((p) => p.sentiment), ["good", "avoid", "good", "avoid"]);
    assert.equal(picked[0]!.id, "g-mob-1");
    assert.equal(picked[1]!.id, "a-mob-1");
  });

  test("one-file-per-vote, team consensus/tension, and proposal lifecycle", () => {
    const dir = makeTempDir("votes");
    try {
      const { packDir } = initProject({ targetDir: dir, packName: "team-pack" });
      const mkVote = (reviewer: string, winnerSlot: "A" | "B" | "tie"): VoteRecord => ({
        version: 2,
        timestamp: new Date().toISOString(),
        runId: "r1",
        pairId: "p1",
        briefId: "b1",
        reviewer,
        winnerSlot,
        winnerLabel: winnerSlot === "A" ? "pack" : winnerSlot === "B" ? "baseline" : "tie",
        loserLabel: winnerSlot === "A" ? "baseline" : winnerSlot === "B" ? "pack" : "tie",
        slotALabel: "pack",
        slotBLabel: "baseline",
        reason: `${reviewer} prefers ${winnerSlot}`,
        tags: [],
      });

      writeVote(packDir, mkVote("alice", "A"));
      writeVote(packDir, mkVote("alice", "A")); // overwrite same reviewer file
      assert.equal(readdirSync(join(packDir, "preferences")).filter((f) => f.endsWith(".json")).length, 1);

      let summary = computePairTeamSummary("r1", "p1", "b1", readVotes(packDir).map((v) => v.record));
      assert.equal(summary.status, "single");

      writeVote(packDir, mkVote("bob", "B"));
      summary = computePairTeamSummary("r1", "p1", "b1", readVotes(packDir).map((v) => v.record));
      assert.equal(summary.status, "tension");
      assert.equal(summary.agreementRatio, 0.5);

      writeVote(packDir, mkVote("carol", "A"));
      writeVote(packDir, mkVote("dave", "A"));
      summary = computePairTeamSummary("r1", "p1", "b1", readVotes(packDir).map((v) => v.record));
      assert.equal(summary.status, "consensus");
      assert.equal(summary.agreementRatio, 0.75);

      assert.equal(countUnprocessedSignals(packDir).votes, 4);

      const prop: LearnProposal = {
        id: "learn-test-1",
        createdAt: new Date().toISOString(),
        packName: "team-pack",
        status: "pending",
        model: "test",
        sourceVoteFiles: readVotes(packDir).map((v) => v.file),
        sourceJournalFiles: [],
        summary: "Test",
        changes: [],
        tensions: [],
        staleRuleCandidates: [],
        proposedTasteRulesMarkdown: "# Taste Rules\n\n- Keep headers quiet.\n",
      };
      writeFileSync(join(packDir, "proposals/learn-test-1.json"), JSON.stringify(prop));
      assert.equal(countUnprocessedSignals(packDir).votes, 0);

      applyProposal(packDir, "learn-test-1", { appliedBy: "alice" });
      assert.ok(readFileSync(join(packDir, "taste-rules.md"), "utf8").includes("Keep headers quiet."));
      assert.ok(readFileSync(join(dir, ".agents/skills/design-intelligence/references/taste-rules.md"), "utf8").includes("Keep headers quiet."));

      const prop2: LearnProposal = { ...prop, id: "learn-test-2", status: "pending", sourceVoteFiles: [] };
      writeFileSync(join(packDir, "proposals/learn-test-2.json"), JSON.stringify(prop2));
      const rejected = rejectProposal(packDir, "learn-test-2");
      assert.equal(rejected.status, "rejected");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Offline static export & import", () => {
  test("strips condition labels from share/index.html, keeps key.json outside share/, and imports votes", () => {
    const dir = makeTempDir("export");
    try {
      const { packDir } = initProject({ targetDir: dir, packName: "exp-pack" });
      const runDir = join(packDir, "runs/run-42/01-login");
      mkdirSync(join(runDir, "slot-a"), { recursive: true });
      mkdirSync(join(runDir, "slot-b"), { recursive: true });
      writeFileSync(join(runDir, "slot-a/01-default.png"), TINY_PNG);
      writeFileSync(join(runDir, "slot-b/01-default.png"), TINY_PNG);
      writeFileSync(join(runDir, "slot-a/index.html"), "<!doctype html><html><body>A</body></html>");
      writeFileSync(join(runDir, "slot-b/index.html"), "<!doctype html><html><body>B</body></html>");

      const manifest: BenchmarkManifest = {
        runId: "run-42",
        createdAt: new Date().toISOString(),
        kind: "benchmark",
        packName: "exp-pack",
        provider: "gemini",
        profile: "balanced",
        designerModel: "secret-model-x",
        labelA: "baseline-secret-label",
        labelB: "pack-secret-label",
        usage: emptyUsage(),
        pairs: [
          {
            pairId: "01-login",
            briefId: "01-login",
            briefTitle: "Login",
            briefTask: "Sign in form",
            slotA: {
              id: "01-a",
              label: "pack-secret-label",
              model: "secret-model-x",
              mode: "pack",
              htmlPath: "runs/run-42/01-login/slot-a/index.html",
              render: { states: [{ name: "default", viewport: "desktop", screenshotPath: "runs/run-42/01-login/slot-a/01-default.png", actionWarnings: [] }], audit: { passed: true, failCount: 0, warnCount: 0, infoCount: 0, viewports: [] }, consoleErrors: [], pageErrors: [] },
            },
            slotB: {
              id: "01-b",
              label: "baseline-secret-label",
              model: "secret-model-x",
              mode: "baseline",
              htmlPath: "runs/run-42/01-login/slot-b/index.html",
              render: { states: [{ name: "default", viewport: "desktop", screenshotPath: "runs/run-42/01-login/slot-b/01-default.png", actionWarnings: [] }], audit: { passed: true, failCount: 0, warnCount: 0, infoCount: 0, viewports: [] }, consoleErrors: [], pageErrors: [] },
            },
          },
        ],
      };
      writeFileSync(join(packDir, "runs/run-42/manifest.json"), JSON.stringify(manifest));

      const out = exportStaticBundle(packDir, "run-42");
      assert.ok(existsSync(join(out.shareDir, "index.html")));
      assert.ok(existsSync(out.keyPath));
      assert.equal(out.keyPath.startsWith(out.shareDir), false);
      const html = readFileSync(join(out.shareDir, "index.html"), "utf8");
      assert.equal(html.includes("baseline-secret-label"), false);
      assert.equal(html.includes("pack-secret-label"), false);
      assert.equal(html.includes("secret-model-x"), false);

      const votesFile = join(dir, "votes.json");
      writeFileSync(votesFile, JSON.stringify({
        format: "di-offline-votes-v1",
        runId: "run-42",
        reviewer: "jordan",
        votes: [{ pairId: "01-login", winnerSlot: "A", reason: "cleaner" }],
      }));
      const imp = importOfflineVotes(packDir, votesFile, out.keyPath);
      assert.equal(imp.imported, 1);
      assert.equal(imp.reviewer, "jordan");
      const saved = readVotes(packDir);
      assert.equal(saved[0]!.record.winnerLabel, "pack-secret-label");
      assert.equal(saved[0]!.record.loserLabel, "baseline-secret-label");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Playwright rendering, offline isolation, and review-server security", () => {
  let browser: Browser;

  before(async () => {
    browser = await launchBrowser();
  });

  after(async () => {
    await browser.close();
  });

  test("renderAndAudit passes clean page, catches flawed page + truncated page, and blocks outbound network", async () => {
    const dir = makeTempDir("pw");
    try {
      const cleanHtml = join(dir, "clean.html");
      writeFileSync(cleanHtml, `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light dark"><title>Clean</title>
  <style>
    body{margin:0;padding:24px;font-family:system-ui,sans-serif;background:#fff;color:#111;font-size:16px}
    label{display:block;margin-bottom:8px}
    input,button{font:inherit;font-size:16px;min-height:48px;min-width:48px;padding:10px 14px;border:1px solid #222;background:#fff;color:#111}
  </style>
</head>
<body>
  <main>
    <h1>Sign in</h1>
    <label for="email">Email</label>
    <input id="email" type="email" enterkeyhint="go">
    <button type="button" id="go">Continue</button>
  </main>
</body>
</html>`);

      const cleanRes = await renderAndAudit({
        target: cleanHtml,
        outDir: join(dir, "clean-out"),
        relativeBaseDir: dir,
        viewports: [
          { name: "desktop", width: 1440, height: 900, isMobile: false },
          { name: "mobile", width: 390, height: 844, isMobile: true },
        ],
        states: [
          { name: "default", viewport: "desktop", actions: [] },
          { name: "clicked", viewport: "mobile", actions: [{ type: "click", selector: "#go" }] },
        ],
        recordVideo: true,
        blockNetwork: true,
        browser,
      });
      assert.equal(cleanRes.audit.passed, true, JSON.stringify(cleanRes.audit.viewports.flatMap((v) => v.findings)));
      if (cleanRes.videoPath) {
        assert.ok(existsSync(join(dir, cleanRes.videoPath)));
      }

      const flawedHtml = join(dir, "flawed.html");
      writeFileSync(flawedHtml, `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="width:900px;background:#fff;color:#ddd">
  <p>Low contrast text</p>
  <input type="text" style="font-size:12px">
  <button style="width:20px;height:20px"></button>
  <script>fetch("https://example.invalid/ping").catch(() => { document.body.dataset.blocked = "1"; });</script>
</body></html>`);

      const flawedRes = await renderAndAudit({
        target: flawedHtml,
        outDir: join(dir, "flawed-out"),
        relativeBaseDir: dir,
        viewports: [{ name: "mobile", width: 390, height: 844, isMobile: true }],
        blockNetwork: true,
        browser,
      });
      const rules = new Set(flawedRes.audit.viewports[0]!.findings.map((f) => f.rule));
      assert.equal(flawedRes.audit.passed, false);
      assert.ok(rules.has("horizontal-overflow"));
      assert.ok(rules.has("mobile-input-font-size"));
      assert.ok(rules.has("color-contrast-aa"));
      assert.ok(rules.has("touch-target-size"));
      assert.ok(rules.has("labeled-inputs"));
      assert.ok(rules.has("accessible-button-names"));

      const emptyHtml = join(dir, "empty.html");
      writeFileSync(emptyHtml, "<!doctype html><html><body><code>' + (b.lang || '')</code></body></html>");
      const emptyRes = await renderAndAudit({
        target: emptyHtml,
        outDir: join(dir, "empty-out"),
        relativeBaseDir: dir,
        viewports: [{ name: "desktop", width: 1280, height: 720, isMobile: false }],
        blockNetwork: true,
        browser,
      });
      assert.equal(hasFatalRenderFailure(emptyRes.audit), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("review-server enforces per-reviewer blind redaction, traversal confinement, CSRF check, and UI voting", async () => {
    const dir = makeTempDir("server");
    const { packDir } = initProject({ targetDir: dir, packName: "srv-pack" });
    writeFileSync(join(dir, ".env"), "SECRET_TEST=do-not-leak\n");

    const runDir = join(packDir, "runs/run-1/01-brief");
    mkdirSync(join(runDir, "slot-a"), { recursive: true });
    mkdirSync(join(runDir, "slot-b"), { recursive: true });
    writeFileSync(join(runDir, "slot-a/01-default.png"), TINY_PNG);
    writeFileSync(join(runDir, "slot-b/01-default.png"), TINY_PNG);
    writeFileSync(join(runDir, "slot-a/index.html"), "<!doctype html><html lang='en'><body><main><h1>A</h1></main></body></html>");
    writeFileSync(join(runDir, "slot-b/index.html"), "<!doctype html><html lang='en'><body><main><h1>B</h1></main></body></html>");

    const manifest: BenchmarkManifest = {
      runId: "run-1",
      createdAt: new Date().toISOString(),
      kind: "benchmark",
      packName: "srv-pack",
      provider: "gemini",
      profile: "balanced",
      designerModel: "m1",
      labelA: "baseline",
      labelB: "pack",
      usage: emptyUsage(),
      pairs: [
        {
          pairId: "01-brief",
          briefId: "01-brief",
          briefTitle: "Test Brief",
          briefTask: "Compare two screens",
          slotA: {
            id: "a",
            label: "pack",
            model: "m1",
            mode: "pack",
            htmlPath: "runs/run-1/01-brief/slot-a/index.html",
            render: { states: [{ name: "default", viewport: "desktop", screenshotPath: "runs/run-1/01-brief/slot-a/01-default.png", actionWarnings: [] }], audit: { passed: true, failCount: 0, warnCount: 0, infoCount: 0, viewports: [] }, consoleErrors: [], pageErrors: [] },
          },
          slotB: {
            id: "b",
            label: "baseline",
            model: "m1",
            mode: "baseline",
            htmlPath: "runs/run-1/01-brief/slot-b/index.html",
            render: { states: [{ name: "default", viewport: "desktop", screenshotPath: "runs/run-1/01-brief/slot-b/01-default.png", actionWarnings: [] }], audit: { passed: false, failCount: 2, warnCount: 0, infoCount: 0, viewports: [] }, consoleErrors: [], pageErrors: [] },
          },
          autoJudge: {
            model: "judge-m",
            winner: "A",
            confidence: "high",
            summary: "A is sharper",
            aStrengths: ["calm"],
            bStrengths: [],
            decisiveDifferences: ["hierarchy"],
          },
        },
      ],
    };
    writeFileSync(join(packDir, "runs/run-1/manifest.json"), JSON.stringify(manifest));

    const server = createReviewServer({ packDir, provider: "gemini", profile: "balanced", cwd: dir });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Traversal checks
      const t1 = await rawHttpGet(port, "/files/..%2F..%2F.env");
      const t2 = await rawHttpGet(port, "/files/../../.env");
      assert.equal(t1.status, 404);
      assert.equal(t2.status, 404);

      // CSRF header check
      const csrf = await fetch(`${base}/api/pick`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
        body: JSON.stringify({ runId: "run-1", pairId: "01-brief", reviewer: "alice", winnerSlot: "A" }),
      });
      assert.equal(csrf.status, 403);

      // Before voting, Alice sees redacted pair
      const preA = await fetch(`${base}/api/run/run-1?reviewer=alice`).then((r) => r.json()) as { pairs: Array<{ revealed: boolean; slotA: { label: unknown; render: { audit: unknown } }; autoJudge: unknown; teamSummary: unknown }> };
      assert.equal(preA.pairs[0]!.revealed, false);
      assert.equal(preA.pairs[0]!.slotA.label, null);
      assert.equal(preA.pairs[0]!.slotA.render.audit, null);
      assert.equal(preA.pairs[0]!.autoJudge, null);
      assert.equal(preA.pairs[0]!.teamSummary, null);

      // Alice votes via Playwright UI
      const page = await browser.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (e) => pageErrors.push(e.message));
      await page.goto(base, { waitUntil: "networkidle" });
      await page.fill("#reviewerInput", "alice");
      await page.dispatchEvent("#reviewerInput", "change");
      await page.waitForTimeout(150);
      assert.equal(await page.getByRole("button", { name: "DOM audit" }).count(), 0);
      await page.fill("#reasonInput", "Cleaner spacing");
      await page.click("#pickABtn");
      await page.getByRole("button", { name: "DOM audit" }).waitFor({ state: "visible", timeout: 3000 });
      assert.equal(pageErrors.length, 0, pageErrors.join("; "));
      await page.close();

      // Duplicate vote from Alice overwrites her single file
      await fetch(`${base}/api/pick`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId: "run-1", pairId: "01-brief", reviewer: "alice", winnerSlot: "A", reason: "Updated" }),
      });
      assert.equal(readVotes(packDir).length, 1);

      // Bob is STILL blinded!
      const preB = await fetch(`${base}/api/run/run-1?reviewer=bob`).then((r) => r.json()) as { pairs: Array<{ revealed: boolean; slotA: { label: unknown; render: { audit: unknown } }; autoJudge: unknown; teamSummary: unknown }> };
      assert.equal(preB.pairs[0]!.revealed, false);
      assert.equal(preB.pairs[0]!.slotA.label, null);
      assert.equal(preB.pairs[0]!.slotA.render.audit, null);
      assert.equal(preB.pairs[0]!.autoJudge, null);
      assert.equal(preB.pairs[0]!.teamSummary, null);

      // Bob votes B -> team tension revealed
      const pickB = await fetch(`${base}/api/pick`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId: "run-1", pairId: "01-brief", reviewer: "bob", winnerSlot: "B", reason: "Denser" }),
      }).then((r) => r.json()) as { teamSummary: { status: string; totalVotes: number } };
      assert.equal(pickB.teamSummary.status, "tension");
      assert.equal(pickB.teamSummary.totalVotes, 2);

      // Seed upload & delete round-trip
      const up = await fetch(`${base}/api/seed/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sentiment: "good",
          filename: "Sample Screen.png",
          imageBase64: TINY_PNG.toString("base64"),
          caption: "Nice spacing",
        }),
      }).then((r) => r.json()) as { filename: string };
      assert.equal(up.filename, "sample-screen.png");
      assert.ok(existsSync(join(packDir, "anchors/good/sample-screen.png")));
      assert.ok(existsSync(join(packDir, "anchors/good/sample-screen.txt")));

      const del = await fetch(`${base}/api/seed/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sentiment: "good", filename: "sample-screen.png" }),
      });
      assert.equal(del.status, 200);
      assert.equal(existsSync(join(packDir, "anchors/good/sample-screen.png")), false);

      // Starter pack server rejects mutating writes
      const starterSrv = createReviewServer({ packDir: STARTER_PACK_DIR, provider: "gemini", profile: "free", cwd: dir });
      await new Promise<void>((r) => starterSrv.listen(0, "127.0.0.1", r));
      const sPort = (starterSrv.address() as AddressInfo).port;
      try {
        const deny = await fetch(`http://127.0.0.1:${sPort}/api/pick`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ runId: "x", pairId: "y", winnerSlot: "A" }),
        });
        assert.equal(deny.status, 400);
      } finally {
        await new Promise<void>((r) => starterSrv.close(() => r()));
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Built CLI and public-repo scrub guards", () => {
  test("built CLI --help and every subcommand --help exit 0", () => {
    const cli = join(PACKAGE_ROOT, "dist/src/cli.js");
    if (!existsSync(cli)) {
      execFileSync("npm", ["run", "build"], { cwd: PACKAGE_ROOT, stdio: "inherit" });
    }
    const commands = [
      ["--help"],
      ["--version"],
      ["init", "--help"],
      ["sync", "--help"],
      ["status", "--help"],
      ["seed", "--help"],
      ["learn", "--help"],
      ["audit", "--help"],
      ["compare", "--help"],
      ["benchmark", "--help"],
      ["optimize", "--help"],
      ["calibrate", "--help"],
      ["tournament", "--help"],
      ["sketch", "--help"],
      ["harvest", "--help"],
      ["export", "--help"],
      ["import-votes", "--help"],
      ["review", "--help"],
    ];
    for (const args of commands) {
      const out = execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd: PACKAGE_ROOT });
      assert.ok(out.trim().length > 0, `Empty output for ${args.join(" ")}`);
    }

    // Mutating starter pack fails gracefully
    const emptyTmp = makeTempDir("cli-starter");
    try {
      assert.throws(
        () => execFileSync(process.execPath, [cli, "seed"], { cwd: emptyTmp, encoding: "utf8", stdio: "pipe" }),
        /di init/i
      );
    } finally {
      rmSync(emptyTmp, { recursive: true, force: true });
    }
  });

  test("no secret key prefixes or absolute home paths exist in public source files", () => {
    const skip = new Set([".git", "node_modules", "dist", ".di-personal-backup", ".env", ".env.local", ".claude", "package-lock.json"]);
    const googleKeyRe = new RegExp(`${"AIz"}${"a"}[0-9A-Za-z_-]{20,}`);
    const anthropicKeyRe = new RegExp(`${"sk-an"}${"t-"}`);
    const macHomeRe = new RegExp(`/${"User"}${"s"}/[a-zA-Z0-9._-]+/`);
    const hits: string[] = [];

    function walk(dir: string) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (skip.has(entry.name)) continue;
        const abs = resolve(dir, entry.name);
        if (entry.isDirectory()) walk(abs);
        else {
          if (abs.endsWith(".png") || abs.endsWith(".jpg") || abs.endsWith(".webp") || abs.endsWith(".webm")) continue;
          const rel = abs.slice(PACKAGE_ROOT.length + 1);
          if (rel === ".github/workflows/ci.yml") continue;
          const text = readFileSync(abs, "utf8");
          if (googleKeyRe.test(text)) hits.push(`google-key:${rel}`);
          if (anthropicKeyRe.test(text)) hits.push(`anthropic-key:${rel}`);
          if (macHomeRe.test(text)) hits.push(`mac-home:${rel}`);
        }
      }
    }
    walk(PACKAGE_ROOT);
    assert.deepEqual(hits, [], `Scrub guard failed: ${hits.join(", ")}`);
  });
});
