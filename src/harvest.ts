import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { mediaToPromptPart, type ModelAdapter, type PromptPart } from "./providers/types.js";
import type { ResolvedPack, UsageStats } from "./types.js";
import {
  extractJsonObject,
  isIgnoredPath,
  loadIgnorePatterns,
  loadMediaFile,
  sanitizeSlug,
} from "./utils.js";

const HARVEST_SCHEMA = {
  type: "object",
  properties: {
    slug: { type: "string" },
    title: { type: "string" },
    summary: { type: "string" },
    transcript: { type: "string" },
    scope: { type: "string", enum: ["ui_execution", "product_domain", "both"] },
    candidateRules: {
      type: "array",
      items: {
        type: "object",
        properties: {
          rule: { type: "string" },
          whenNotToApply: { type: "string" },
          alreadyCoveredByExistingSkill: { type: "boolean" },
        },
        required: ["rule", "whenNotToApply", "alreadyCoveredByExistingSkill"],
      },
    },
    journalMarkdown: { type: "string" },
  },
  required: ["slug", "title", "summary", "scope", "candidateRules", "journalMarkdown"],
};

export interface HarvestResult {
  slug: string;
  title: string;
  summary: string;
  transcript?: string;
  scope: "ui_execution" | "product_domain" | "both";
  candidateRules: Array<{
    rule: string;
    whenNotToApply: string;
    alreadyCoveredByExistingSkill: boolean;
  }>;
  journalMarkdown: string;
  savedJournalPath?: string;
}

export function readFilteredGitDiff(repoDir: string, diffRange: string, packDir: string): string {
  const ignore = loadIgnorePatterns(packDir);
  const changed = execFileSync("git", ["-C", repoDir, "diff", "--name-only", diffRange], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  })
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s && !isIgnoredPath(s, ignore));

  const uiFiles = changed.filter((f) => /\.(css|scss|sass|less|html?|tsx?|jsx?|vue|svelte|astro|swift|kt)$/i.test(f));
  const selected = uiFiles.length > 0 ? uiFiles : changed;
  if (selected.length === 0) return "";
  return execFileSync("git", ["-C", repoDir, "diff", diffRange, "--", ...selected], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
}

export async function harvestTaste(opts: {
  pack: ResolvedPack;
  adapter: ModelAdapter;
  model: string;
  sourceLabel: string;
  textContent?: string;
  mediaPath?: string;
  imagePaths?: string[];
  save?: boolean;
  usageSink?: UsageStats;
}): Promise<HarvestResult> {
  const parts: PromptPart[] = [
    {
      type: "text",
      text: `Extract ONLY non-obvious, falsifiable *taste delta* insights (where this team's judgment diverges from generic AI defaults) from: ${opts.sourceLabel}. Mark any rule already covered by the existing taste rules below as alreadyCoveredByExistingSkill=true.`,
    },
  ];
  if (opts.textContent) {
    parts.push({ type: "text", text: `\n## Source Content\n\n${opts.textContent.slice(0, 80000)}` });
  }
  if (opts.mediaPath) {
    parts.push(mediaToPromptPart(loadMediaFile(opts.mediaPath, "Recorded review"), "medium"));
  }
  for (const ip of opts.imagePaths ?? []) {
    parts.push(mediaToPromptPart(loadMediaFile(ip, ip), "high"));
  }

  const res = await opts.adapter.generate({
    model: opts.model,
    systemInstruction: [
      `You distill raw design reviews, PR comments, screen recordings, and UI git diffs into sharp, durable taste-delta notes for the "${opts.pack.config.name}" pack.`,
      "Do NOT emit textbook platitudes like 'maintain clear hierarchy' or 'ensure good contrast.'",
      "Every rule must be concrete enough to change future generated UI.",
      "Return ONLY JSON matching the schema.",
      opts.pack.tasteRulesMarkdown ? `\n## Existing Taste Rules\n\n${opts.pack.tasteRulesMarkdown}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    parts,
    thinkingLevel: "medium",
    jsonSchema: HARVEST_SCHEMA,
    usageSink: opts.usageSink,
  });

  const parsed = extractJsonObject<HarvestResult>(res.text);
  if (opts.save ?? true) {
    const journalDir = join(opts.pack.rootDir, "journal");
    mkdirSync(journalDir, { recursive: true });
    const date = new Date().toISOString().slice(0, 10);
    const slug = sanitizeSlug(parsed.slug, "capture");
    const outAbs = join(journalDir, `${date}-${slug}.md`);
    const body = [
      `# ${parsed.title}`,
      "",
      `**Date:** ${date} | **Source:** ${opts.sourceLabel} | **Scope:** ${parsed.scope}`,
      "",
      parsed.summary,
      "",
      "## Candidate Taste-Delta Rules",
      ...parsed.candidateRules.map(
        (r) =>
          `- ${r.alreadyCoveredByExistingSkill ? "[reinforces existing] " : "**[NEW]** "}${r.rule}\n  - *Exception:* ${r.whenNotToApply}`
      ),
      "",
      parsed.journalMarkdown.trim(),
      parsed.transcript?.trim() ? `\n## Transcript\n\n${parsed.transcript.trim()}\n` : "",
    ].join("\n");
    writeFileSync(outAbs, body, "utf8");
    parsed.savedJournalPath = relative(process.cwd(), outAbs).replace(/\\/g, "/");
  }
  return parsed;
}

export function loadTextSource(filePath: string): string {
  return readFileSync(resolve(filePath), "utf8");
}
