import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import { captureUrlScreenshot } from "./browser.js";
import { syncInstalledSkills } from "./commands/init.js";
import { loadPack, renderVisualAnchorsMarkdown } from "./pack.js";
import { mediaToPromptPart, type ModelAdapter, type PromptPart } from "./providers/types.js";
import type { AnchorsFile, AnchorSpec, LearnProposal, RubricFile, UsageStats } from "./types.js";
import {
  extractJsonObject,
  isIgnoredPath,
  isImageFile,
  loadIgnorePatterns,
  loadMediaFile,
  makeRunId,
  sanitizeSlug,
} from "./utils.js";

const SEED_SCHEMA = {
  type: "object",
  properties: {
    anchors: {
      type: "array",
      items: {
        type: "object",
        properties: {
          filename: { type: "string" },
          name: { type: "string" },
          platform: { type: "string", enum: ["desktop", "mobile", "web", "ios", "android", "other"] },
          category: { type: "string" },
          theme: { type: "string", enum: ["light", "dark", "both", "unknown"] },
          tags: { type: "array", items: { type: "string" } },
          screens_shown: { type: "string" },
          ui_execution_tier: { type: "string", enum: ["strong", "mixed", "weak"] },
          ui_execution_summary: { type: "string" },
          product_domain_summary: { type: "string" },
        },
        required: ["filename", "name", "platform", "category", "theme", "tags", "ui_execution_tier", "ui_execution_summary"],
      },
    },
    draftTasteRules: {
      type: "array",
      items: {
        type: "object",
        properties: {
          category: { type: "string" },
          rule: { type: "string" },
          exception: { type: "string" },
          evidence: { type: "string" },
        },
        required: ["category", "rule", "exception", "evidence"],
      },
    },
    customRubricQuestions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          instructions: { type: "string" },
          true_description: { type: "string" },
          false_description: { type: "string" },
          expected: {
            type: "array",
            items: {
              type: "object",
              properties: {
                filename: { type: "string" },
                expected: { type: "boolean" },
              },
              required: ["filename", "expected"],
            },
          },
        },
        required: ["id", "instructions", "true_description", "false_description"],
      },
    },
  },
  required: ["anchors", "draftTasteRules", "customRubricQuestions"],
};

export interface SeedOptions {
  packDir: string;
  adapter: ModelAdapter;
  model: string;
  goodInputs?: string[];
  avoidInputs?: string[];
  captions?: Record<string, string>;
  mobileUrls?: boolean;
  applyDirectly?: boolean;
  usageSink?: UsageStats;
}

export interface SeedResult {
  anchorCount: number;
  addedCount: number;
  draftRuleCount: number;
  customQuestionCount: number;
  proposalId?: string;
  appliedDirectly: boolean;
}

async function ingestInputs(
  inputs: string[],
  destDir: string,
  mobileUrls: boolean
): Promise<string[]> {
  mkdirSync(destDir, { recursive: true });
  const added: string[] = [];
  for (const item of inputs) {
    if (/^https?:\/\//i.test(item)) {
      const u = new URL(item);
      const slug = sanitizeSlug(`${u.hostname}-${u.pathname}`, "capture");
      const out = join(destDir, `${slug}.png`);
      await captureUrlScreenshot(item, out, mobileUrls);
      added.push(out);
    } else {
      const src = resolve(item);
      if (!existsSync(src)) throw new Error(`Anchor file not found: ${src}`);
      const ext = extname(src).toLowerCase() || ".png";
      const slug = sanitizeSlug(basename(src, ext), "anchor");
      const out = join(destDir, `${slug}${ext}`);
      if (resolve(src) !== resolve(out)) copyFileSync(src, out);
      added.push(out);
    }
  }
  return added;
}

function readSidecarCaption(imgAbs: string): string | undefined {
  const base = imgAbs.slice(0, imgAbs.length - extname(imgAbs).length);
  for (const ext of [".txt", ".md"]) {
    if (existsSync(base + ext)) return readFileSync(base + ext, "utf8").trim();
  }
  return undefined;
}

export function isBlankRulesFile(packDir: string): boolean {
  const p = join(packDir, "taste-rules.md");
  if (!existsSync(p)) return true;
  const cleaned = readFileSync(p, "utf8")
    .replace(/<!--[\s\S]*?-->/g, "")
    .split("\n")
    .filter((l) => !l.trim().startsWith(">") && !l.trim().startsWith("#"))
    .join("")
    .trim();
  return cleaned.length === 0;
}

export async function runSeed(opts: SeedOptions): Promise<SeedResult> {
  const packDir = resolve(opts.packDir);
  const goodDir = join(packDir, "anchors/good");
  const avoidDir = join(packDir, "anchors/avoid");
  mkdirSync(goodDir, { recursive: true });
  mkdirSync(avoidDir, { recursive: true });

  await ingestInputs(opts.goodInputs ?? [], goodDir, Boolean(opts.mobileUrls));
  await ingestInputs(opts.avoidInputs ?? [], avoidDir, Boolean(opts.mobileUrls));

  const ignore = loadIgnorePatterns(packDir);
  const entries: Array<{ abs: string; rel: string; filename: string; sentiment: "good" | "avoid"; caption?: string }> = [];
  for (const [dir, sentiment] of [
    [goodDir, "good"],
    [avoidDir, "avoid"],
  ] as const) {
    for (const f of readdirSync(dir).filter(isImageFile).sort()) {
      const abs = join(dir, f);
      const rel = relative(packDir, abs).replace(/\\/g, "/");
      if (isIgnoredPath(rel, ignore)) continue;
      entries.push({
        abs,
        rel,
        filename: `${sentiment}/${f}`,
        sentiment,
        caption: opts.captions?.[`${sentiment}/${f}`] ?? opts.captions?.[f] ?? readSidecarCaption(abs),
      });
    }
  }

  if (entries.length === 0) {
    throw new Error(
      `No screenshots found in ${goodDir} or ${avoidDir}. Drop images there or pass --good / --avoid <file-or-url>.`
    );
  }

  const existingAnchorsFile: AnchorsFile = existsSync(join(packDir, "anchors.json"))
    ? (JSON.parse(readFileSync(join(packDir, "anchors.json"), "utf8")) as AnchorsFile)
    : { version: 4, anchors: [], expected_pairwise: [] };
  const prevCount = existingAnchorsFile.anchors.length;

  const pack = loadPack(packDir);
  const parts: PromptPart[] = [
    {
      type: "text",
      text: [
        `You are onboarding a team's new Design Intelligence taste pack ("${pack.config.name}").`,
        "Below are screenshots sorted into GOOD (designs the team admires) and AVOID (designs the team dislikes), along with any optional captions.",
        "1. Annotate every screenshot neutrally and accurately, separating UI execution from product/domain context.",
        "2. Contrast GOOD vs. AVOID to draft 4–10 sharp, falsifiable *taste-delta* rules explaining where this team's taste diverges from generic defaults. Do NOT emit textbook platitudes like 'ensure good contrast' or 'maintain hierarchy.'",
        "3. Propose 2–5 custom boolean (`noul`) rubric questions that distinguish THIS team's GOOD examples from their AVOID examples, with `expected` listing `{ \"filename\": \"good/foo.png\", \"expected\": true|false }` entries where clear.",
        "Return ONLY valid JSON matching the schema.",
      ].join("\n"),
    },
  ];

  for (const e of entries.slice(0, 20)) {
    const cap = e.caption ? ` | User note: "${e.caption}"` : "";
    parts.push({ type: "text", text: `\n[${e.sentiment.toUpperCase()}] filename="${e.filename}"${cap}` });
    parts.push(mediaToPromptPart(loadMediaFile(e.abs, e.filename), "medium"));
  }

  const res = await opts.adapter.generate({
    model: opts.model,
    systemInstruction:
      "You extract sharp, contrasting, team-specific design taste rules from GOOD vs. AVOID screenshots. Output ONLY valid JSON.",
    parts,
    thinkingLevel: "high",
    jsonSchema: SEED_SCHEMA,
    usageSink: opts.usageSink,
  });

  const parsed = extractJsonObject<{
    anchors: Array<{
      filename: string;
      name: string;
      platform: AnchorSpec["platform"];
      category: string;
      theme: AnchorSpec["theme"];
      tags: string[];
      screens_shown?: string;
      ui_execution_tier: AnchorSpec["ui_execution_tier"];
      ui_execution_summary: string;
      product_domain_summary?: string;
    }>;
    draftTasteRules: Array<{ category: string; rule: string; exception: string; evidence: string }>;
    customRubricQuestions: Array<{
      id: string;
      instructions: string;
      true_description: string;
      false_description: string;
      expected?: Array<{ filename: string; expected: boolean }>;
      expectedByFilename?: Record<string, boolean>;
    }>;
  }>(res.text);

  const byFilename = new Map(parsed.anchors.map((a) => [a.filename, a]));
  const existingByImage = new Map(existingAnchorsFile.anchors.map((a) => [a.image, a]));
  const nextAnchors: AnchorSpec[] = [];

  entries.forEach((e, idx) => {
    const prev = existingByImage.get(e.rel);
    const ann = byFilename.get(e.filename);
    const id = prev?.id ?? `anchor-${String(idx + 1).padStart(3, "0")}`;
    const expected: Record<string, boolean | string> = {
      ...(prev?.expected_decisions ?? {}),
      ui_execution_tier: e.sentiment === "good" ? "strong" : "weak",
    };
    for (const q of parsed.customRubricQuestions) {
      const fromArray = q.expected?.find((item) => item.filename === e.filename)?.expected;
      const val = typeof fromArray === "boolean" ? fromArray : q.expectedByFilename?.[e.filename];
      if (typeof val === "boolean") expected[sanitizeSlug(q.id).replace(/-/g, "_")] = val;
    }
    nextAnchors.push({
      id,
      name: ann?.name ?? prev?.name ?? basename(e.abs, extname(e.abs)),
      sentiment: e.sentiment,
      image: e.rel,
      platform: ann?.platform ?? prev?.platform ?? "web",
      category: ann?.category ?? prev?.category ?? "general",
      theme: ann?.theme ?? prev?.theme ?? "unknown",
      tags: ann?.tags ?? prev?.tags ?? [],
      screens_shown: ann?.screens_shown ?? prev?.screens_shown,
      ui_execution_tier: ann?.ui_execution_tier ?? (e.sentiment === "good" ? "strong" : "weak"),
      ui_execution_summary: ann?.ui_execution_summary ?? prev?.ui_execution_summary ?? (e.caption || ""),
      product_domain_summary: ann?.product_domain_summary ?? prev?.product_domain_summary,
      user_caption: e.caption ?? prev?.user_caption,
      expected_decisions: expected,
    });
  });

  // Build automatic good > avoid expected pairwise ordering (up to 12 balanced pairs)
  const goods = nextAnchors.filter((a) => a.sentiment === "good");
  const avoids = nextAnchors.filter((a) => a.sentiment === "avoid");
  const expectedPairwise: AnchorsFile["expected_pairwise"] = [];
  for (const g of goods) {
    for (const a of avoids) {
      if (expectedPairwise.length >= 12) break;
      expectedPairwise.push({ winner: g.id, loser: a.id, reason: `Seeded good (${g.name}) > avoid (${a.name})` });
    }
  }

  writeFileSync(
    join(packDir, "anchors.json"),
    JSON.stringify({ version: 4, description: `Visual anchors for ${pack.config.name}.`, anchors: nextAnchors, expected_pairwise: expectedPairwise }, null, 2) + "\n",
    "utf8"
  );

  // Merge custom rubric questions into pack rubric.json
  const rubricPath = join(packDir, "rubric.json");
  const rubric: RubricFile = existsSync(rubricPath)
    ? (JSON.parse(readFileSync(rubricPath, "utf8")) as RubricFile)
    : { ...pack.rubric, questions: { ...pack.rubric.questions } };
  for (const q of parsed.customRubricQuestions) {
    const qId = sanitizeSlug(q.id).replace(/-/g, "_");
    rubric.questions[qId] = {
      type: "noul",
      group: "ui_execution",
      instructions: q.instructions,
      true_description: q.true_description,
      false_description: q.false_description,
    };
  }
  writeFileSync(rubricPath, JSON.stringify(rubric, null, 2) + "\n", "utf8");

  const draftMd = [
    "# Taste Rules",
    "",
    `> Initial draft synthesized from ${entries.length} seeded anchor(s). Edit freely — delete anything that doesn't feel true to your team, then run \`npx di sync\`.`,
    "",
    ...parsed.draftTasteRules.map(
      (r) => `- **[${r.category}] ${r.rule}** *Exception:* ${r.exception} *(${r.evidence})*`
    ),
    "",
  ].join("\n");

  const shouldWriteDirectly = Boolean(opts.applyDirectly) || isBlankRulesFile(packDir);
  let proposalId: string | undefined;

  if (shouldWriteDirectly) {
    writeFileSync(join(packDir, "taste-rules.md"), draftMd, "utf8");
  } else {
    proposalId = makeRunId("seed");
    const proposalsDir = join(packDir, "proposals");
    mkdirSync(proposalsDir, { recursive: true });
    const existingMd = readFileSync(join(packDir, "taste-rules.md"), "utf8").trim();
    const proposal: LearnProposal = {
      id: proposalId,
      createdAt: new Date().toISOString(),
      packName: pack.config.name,
      status: "pending",
      model: opts.model,
      sourceVoteFiles: [],
      sourceJournalFiles: [],
      summary: `Seeded ${entries.length} anchors (${goods.length} good, ${avoids.length} avoid) and drafted ${parsed.draftTasteRules.length} candidate rules.`,
      changes: parsed.draftTasteRules.map((r) => ({
        action: "add",
        category: r.category,
        rule: r.rule,
        exception: r.exception,
        supportCount: 1,
        evidence: [r.evidence],
        rationale: "Synthesized by contrasting seeded GOOD vs. AVOID screenshots.",
      })),
      tensions: [],
      staleRuleCandidates: [],
      proposedTasteRulesMarkdown: `${existingMd}\n\n## Seeded Draft (${new Date().toISOString().slice(0, 10)})\n\n${parsed.draftTasteRules
        .map((r) => `- **[${r.category}] ${r.rule}** *Exception:* ${r.exception} *(${r.evidence})*`)
        .join("\n")}\n`,
    };
    writeFileSync(join(proposalsDir, `${proposalId}.json`), JSON.stringify(proposal, null, 2) + "\n", "utf8");
  }

  const updated = loadPack(packDir);
  writeFileSync(join(packDir, "visual-anchors.md"), renderVisualAnchorsMarkdown(updated, packDir), "utf8");
  syncInstalledSkills(packDir);

  return {
    anchorCount: nextAnchors.length,
    addedCount: Math.max(0, nextAnchors.length - prevCount),
    draftRuleCount: parsed.draftTasteRules.length,
    customQuestionCount: parsed.customRubricQuestions.length,
    proposalId,
    appliedDirectly: shouldWriteDirectly,
  };
}
