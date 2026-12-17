import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  BUILTIN_BRIEFS_DIR,
  PACKAGE_ROOT,
  SKILL_TEMPLATE_DIR,
  STARTER_PACK_DIR,
} from "./config.js";
import type {
  AnchorsFile,
  AnchorSpec,
  Brief,
  LearnProposal,
  LoadedMedia,
  PackConfig,
  PairTeamSummary,
  ResolvedPack,
  RubricFile,
  VoteRecord,
} from "./types.js";
import { loadMediaFile, sanitizeReviewer, sanitizeSlug } from "./utils.js";

const DEFAULT_LEARN = {
  mode: "review" as const,
  minSupport: 3,
  maxCoreRules: 25,
  autoTriggerEvery: 5,
};

function readJsonIfExists<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}

function resolveExtendsPath(ref: string, fromPackDir: string): string {
  if (ref === "starter" || ref === "design-intelligence/starter") return STARTER_PACK_DIR;
  const rel = resolve(fromPackDir, ref);
  if (existsSync(join(rel, "pack.json"))) return rel;
  const builtin = join(PACKAGE_ROOT, "packs", ref);
  if (existsSync(join(builtin, "pack.json"))) return builtin;
  throw new Error(`Extended pack "${ref}" (referenced from ${fromPackDir}) not found.`);
}

export function loadPack(packDir: string): ResolvedPack {
  const absRoot = resolve(packDir);
  const visited = new Set<string>();
  const stack = new Set<string>();
  const orderedDirs: string[] = [];

  function walk(dir: string) {
    if (stack.has(dir)) {
      throw new Error(`Circular pack inheritance detected at ${dir}`);
    }
    if (visited.has(dir)) return;
    stack.add(dir);
    const cfg = readJsonIfExists<PackConfig>(join(dir, "pack.json"));
    if (!cfg) {
      throw new Error(`Invalid taste pack: missing pack.json in ${dir}`);
    }
    for (const parentRef of cfg.extends ?? []) {
      walk(resolveExtendsPath(parentRef, dir));
    }
    stack.delete(dir);
    visited.add(dir);
    orderedDirs.push(dir);
  }

  walk(absRoot);

  const starterRubric = readJsonIfExists<RubricFile>(join(STARTER_PACK_DIR, "rubric.json"))!;
  const mergedQuestions = { ...starterRubric.questions };
  let lowConf = starterRubric.low_confidence_threshold;
  let rubricDesc = starterRubric.description;

  const rulesSections: string[] = [];
  const anchorMap = new Map<string, AnchorSpec>();
  const pairwiseList: AnchorsFile["expected_pairwise"] = [];
  const customBriefDirs: string[] = [];
  const dsFiles: string[] = [];
  const dsSummaries: string[] = [];
  let dsStorybook = "";

  let mergedConfig: PackConfig = { version: 1, name: "starter" };

  for (const dir of orderedDirs) {
    const cfg = readJsonIfExists<PackConfig>(join(dir, "pack.json"))!;
    mergedConfig = {
      ...mergedConfig,
      ...cfg,
      models: { ...(mergedConfig.models ?? {}), ...(cfg.models ?? {}) },
      anchors: { ...(mergedConfig.anchors ?? {}), ...(cfg.anchors ?? {}) },
      learn: { ...(mergedConfig.learn ?? {}), ...(cfg.learn ?? {}) },
    };

    if (cfg.designSystem?.summary?.trim()) dsSummaries.push(cfg.designSystem.summary.trim());
    if (cfg.designSystem?.storybookUrl?.trim()) dsStorybook = cfg.designSystem.storybookUrl.trim();
    const projectBase = dir.endsWith(".design-intelligence") ? dirname(dir) : dir;
    for (const f of cfg.designSystem?.files ?? []) {
      dsFiles.push(resolve(projectBase, f));
    }

    const rulesPath = join(dir, "taste-rules.md");
    if (existsSync(rulesPath)) {
      const content = readFileSync(rulesPath, "utf8").trim();
      const stripped = content.replace(/<!--[\s\S]*?-->/g, "").trim();
      if (stripped && stripped !== "# Taste Rules") {
        rulesSections.push(
          orderedDirs.length > 1 ? `<!-- from pack: ${cfg.name} -->\n${content}` : content
        );
      }
    }

    const anchorsFile = readJsonIfExists<AnchorsFile>(join(dir, "anchors.json"));
    if (anchorsFile) {
      for (const a of anchorsFile.anchors ?? []) {
        const resolvedImg = resolve(dir, a.image);
        anchorMap.set(a.id, {
          ...a,
          tags: Array.isArray(a.tags) ? a.tags : [],
          resolvedImagePath: resolvedImg,
          sourcePack: cfg.name,
        });
      }
      for (const p of anchorsFile.expected_pairwise ?? []) {
        pairwiseList.push(p);
      }
    }

    const rubric = readJsonIfExists<RubricFile>(join(dir, "rubric.json"));
    if (rubric) {
      if (typeof rubric.low_confidence_threshold === "number") lowConf = rubric.low_confidence_threshold;
      if (rubric.description) rubricDesc = rubric.description;
      Object.assign(mergedQuestions, rubric.questions);
    }

    const briefsDir = join(dir, "briefs");
    if (existsSync(briefsDir)) customBriefDirs.push(briefsDir);
  }

  return {
    rootDir: absRoot,
    config: {
      ...mergedConfig,
      name: mergedConfig.name || "custom",
      description: mergedConfig.description || "",
      extends: mergedConfig.extends ?? [],
      provider: mergedConfig.provider ?? "gemini",
      profile: mergedConfig.profile ?? "balanced",
      includeCraftFloor: mergedConfig.includeCraftFloor ?? true,
      includeMobileFloor: mergedConfig.includeMobileFloor ?? true,
      anchors: { maxPerPrompt: mergedConfig.anchors?.maxPerPrompt ?? 6 },
      learn: { ...DEFAULT_LEARN, ...(mergedConfig.learn ?? {}) },
      designSystem: {
        summary: dsSummaries.join("\n\n"),
        files: Array.from(new Set(dsFiles)),
        storybookUrl: dsStorybook,
      },
    },
    inheritanceChain: orderedDirs.map(
      (d) => readJsonIfExists<PackConfig>(join(d, "pack.json"))?.name ?? d
    ),
    tasteRulesMarkdown: rulesSections.join("\n\n---\n\n").trim(),
    anchors: Array.from(anchorMap.values()),
    expectedPairwise: pairwiseList,
    rubric: {
      version: 4,
      description: rubricDesc,
      low_confidence_threshold: lowConf,
      questions: mergedQuestions,
    },
    customBriefDirs,
  };
}

/**
 * Resolves where transient artifacts (runs, captures, sketches, exports) are stored.
 * Never writes inside the bundled starter pack directory (which may live in node_modules).
 */
export function packArtifactDir(
  packRoot: string,
  kind: "runs" | "captures" | "sketches" | "exports",
  cwd = process.cwd()
): string {
  const abs = resolve(packRoot);
  if (abs === resolve(STARTER_PACK_DIR)) {
    return join(cwd, kind);
  }
  return join(abs, kind);
}

export interface AnchorQuery {
  platform?: string;
  category?: string;
  theme?: string;
  tags?: string[];
  text?: string;
}

/**
 * Selects up to `maxCount` anchors most relevant to the task, balancing contrasting
 * `good` and `avoid` references so models learn boundaries rather than cloning one style.
 */
export function selectAnchors(
  anchors: AnchorSpec[],
  query: AnchorQuery,
  maxCount: number
): AnchorSpec[] {
  if (anchors.length <= maxCount) return anchors;
  if (maxCount <= 0) return [];

  const qTags = new Set((query.tags ?? []).map((t) => t.toLowerCase()));
  const qTokens = new Set(
    (query.text ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3)
  );
  const qPlat = (query.platform ?? "").toLowerCase();
  const qCat = (query.category ?? "").toLowerCase();
  const qTheme = (query.theme ?? "").toLowerCase();

  const isMobilePlat = (p: string) => ["mobile", "ios", "android"].includes(p.toLowerCase());
  const isDesktopPlat = (p: string) => ["desktop", "web"].includes(p.toLowerCase());

  const scored = anchors.map((a) => {
    let score = 0;
    const ap = (a.platform ?? "").toLowerCase();
    if (qPlat) {
      if (ap === qPlat) score += 4;
      else if ((isMobilePlat(qPlat) && isMobilePlat(ap)) || (isDesktopPlat(qPlat) && isDesktopPlat(ap))) score += 2;
    }
    if (qCat && (a.category ?? "").toLowerCase() === qCat) score += 4;
    if (qTheme && qTheme !== "both" && qTheme !== "unknown" && (a.theme ?? "").toLowerCase() === qTheme) score += 1.5;
    for (const t of a.tags ?? []) {
      const tl = t.toLowerCase();
      if (qTags.has(tl)) score += 3;
      else if (qTokens.has(tl)) score += 1.5;
    }
    const blob = `${a.name} ${a.ui_execution_summary} ${a.product_description ?? ""}`.toLowerCase();
    for (const tok of qTokens) {
      if (blob.includes(tok)) score += 0.3;
    }
    return { anchor: a, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const goods = scored.filter((s) => s.anchor.sentiment === "good").map((s) => s.anchor);
  const avoids = scored.filter((s) => s.anchor.sentiment === "avoid").map((s) => s.anchor);
  const mixed = scored.filter((s) => s.anchor.sentiment === "mixed").map((s) => s.anchor);

  const picked: AnchorSpec[] = [];
  const used = new Set<string>();
  let gi = 0;
  let ai = 0;
  while (picked.length < maxCount && (gi < goods.length || ai < avoids.length)) {
    if (gi < goods.length && picked.length < maxCount) {
      const g = goods[gi++]!;
      picked.push(g);
      used.add(g.id);
    }
    if (ai < avoids.length && picked.length < maxCount) {
      const a = avoids[ai++]!;
      picked.push(a);
      used.add(a.id);
    }
  }
  for (const m of [...mixed, ...goods, ...avoids]) {
    if (picked.length >= maxCount) break;
    if (!used.has(m.id)) {
      picked.push(m);
      used.add(m.id);
    }
  }
  return picked;
}

export function renderVisualAnchorsMarkdown(pack: ResolvedPack, relativeFromDir?: string): string {
  const lines = [
    "# Visual Anchors",
    "",
    `Curated reference captures for **${pack.config.name}**. Load 2–4 **contrasting** anchors (\`good\` vs. \`avoid\`) matching the target platform and task. Treat them as evidence for taste boundaries — never copy third-party branding, copy, or layouts verbatim.`,
    "",
  ];
  if (pack.anchors.length === 0) {
    lines.push("_No anchors yet. Drop screenshots into `.design-intelligence/anchors/good/` and `avoid/`, then run `npx di seed`._");
    return lines.join("\n") + "\n";
  }
  lines.push("| ID | Sentiment | Name | Platform | Tags | UI Execution | Summary |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const a of pack.anchors) {
    const imgTarget = a.resolvedImagePath && relativeFromDir
      ? relative(relativeFromDir, a.resolvedImagePath).replace(/\\/g, "/")
      : a.image;
    const summary = a.ui_execution_summary.replace(/\|/g, "\\|").replace(/\n/g, " ");
    lines.push(
      `| \`${a.id}\` | ${a.sentiment} | [${a.name}](${imgTarget}) | ${a.platform} | ${(a.tags ?? []).join(", ")} | **${a.ui_execution_tier}** | ${summary} |`
    );
  }
  return lines.join("\n") + "\n";
}

export function renderSkillMarkdown(pack: ResolvedPack): string {
  const tpl = readFileSync(join(SKILL_TEMPLATE_DIR, "SKILL.template.md"), "utf8");
  const ds = pack.config.designSystem;
  let dsSection = "";
  if (ds.summary || ds.files.length > 0 || ds.storybookUrl) {
    const lines = ["## Project Design System", ""];
    if (ds.summary) lines.push(ds.summary, "");
    if (ds.storybookUrl) lines.push(`- **Storybook / docs:** ${ds.storybookUrl}`);
    if (ds.files.length > 0) {
      lines.push("- **Token & component references (inspect before inventing new tokens):**");
      const projectBase = pack.rootDir.endsWith(".design-intelligence") ? dirname(pack.rootDir) : pack.rootDir;
      for (const f of ds.files) {
        lines.push(`  - \`${relative(projectBase, f).replace(/\\/g, "/")}\``);
      }
    }
    dsSection = lines.join("\n");
  }

  const inheritanceSection =
    pack.inheritanceChain.length > 1
      ? `**Inherited pack chain:** ${pack.inheritanceChain.join(" → ")}`
      : "";

  return tpl
    .replaceAll("{{PACK_NAME}}", pack.config.name)
    .replaceAll("{{PACK_DESCRIPTION}}", pack.config.description || "Custom Design Intelligence taste pack.")
    .replaceAll("{{DESIGN_SYSTEM_SECTION}}", dsSection)
    .replaceAll("{{INHERITANCE_SECTION}}", inheritanceSection)
    .replaceAll("{{ANCHOR_COUNT}}", String(pack.anchors.length))
    .replace(/\n{3,}/g, "\n\n");
}

export interface PromptBundleOptions {
  query?: AnchorQuery;
  includeAnchors?: boolean;
  includeFloor?: boolean;
  overrideRulesMarkdown?: string;
  maxAnchors?: number;
}

export interface PromptBundle {
  markdown: string;
  anchorImages: LoadedMedia[];
  selectedAnchors: AnchorSpec[];
}

export function buildPromptBundle(pack: ResolvedPack, opts: PromptBundleOptions = {}): PromptBundle {
  const parts: string[] = [];
  const includeFloor = opts.includeFloor ?? true;

  if (includeFloor && pack.config.includeCraftFloor) {
    const craft = join(SKILL_TEMPLATE_DIR, "references/craft-floor.md");
    if (existsSync(craft)) parts.push(readFileSync(craft, "utf8").trim());
  }
  const wantsMobile =
    includeFloor &&
    pack.config.includeMobileFloor &&
    (!opts.query?.platform || ["mobile", "ios", "android", "web"].includes(opts.query.platform.toLowerCase()));
  if (wantsMobile) {
    const mob = join(SKILL_TEMPLATE_DIR, "references/mobile-floor.md");
    if (existsSync(mob)) parts.push(readFileSync(mob, "utf8").trim());
  }

  const rules = opts.overrideRulesMarkdown ?? pack.tasteRulesMarkdown;
  if (rules.trim()) {
    parts.push(`## Team Taste Rules (${pack.config.name})\n\n${rules.trim()}`);
  }

  if (pack.config.designSystem.summary) {
    parts.push(`## Design System Context\n\n${pack.config.designSystem.summary}`);
  }

  const maxAnchors = opts.maxAnchors ?? pack.config.anchors.maxPerPrompt;
  const selectedAnchors =
    opts.includeAnchors === false ? [] : selectAnchors(pack.anchors, opts.query ?? {}, maxAnchors);

  const anchorImages: LoadedMedia[] = [];
  for (const a of selectedAnchors) {
    const imgPath = a.resolvedImagePath ?? resolve(pack.rootDir, a.image);
    if (existsSync(imgPath)) {
      anchorImages.push(
        loadMediaFile(
          imgPath,
          `${a.id} [${a.sentiment.toUpperCase()}]: ${a.name} — UI execution: ${a.ui_execution_tier} (${a.ui_execution_summary})`
        )
      );
    }
  }

  return {
    markdown: parts.join("\n\n---\n\n"),
    anchorImages,
    selectedAnchors,
  };
}

export function loadBriefs(pack: ResolvedPack, filterIds?: string[]): Brief[] {
  const byId = new Map<string, Brief>();
  const dirs = [BUILTIN_BRIEFS_DIR, ...pack.customBriefDirs];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
      const b = JSON.parse(readFileSync(join(dir, f), "utf8")) as Brief;
      byId.set(b.id, b);
    }
  }
  const all = Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
  if (!filterIds || filterIds.length === 0) return all;
  const matched = all.filter((b) => filterIds.some((id) => b.id === id || b.id.includes(id)));
  if (matched.length === 0) {
    throw new Error(`No briefs matched [${filterIds.join(", ")}]. Available: ${all.map((b) => b.id).join(", ")}`);
  }
  return matched;
}

// --- Team-safe one-file-per-vote preference storage ---

export function voteFileName(runId: string, pairId: string, reviewer: string): string {
  return `${sanitizeSlug(runId)}__${sanitizeSlug(pairId)}__${sanitizeReviewer(reviewer)}.json`;
}

export function writeVote(packRoot: string, record: VoteRecord): string {
  const dir = join(packRoot, "preferences");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, voteFileName(record.runId, record.pairId, record.reviewer));
  writeFileSync(file, JSON.stringify(record, null, 2) + "\n", "utf8");
  return file;
}

export function readVotes(packRoot: string): Array<{ file: string; record: VoteRecord }> {
  const out: Array<{ file: string; record: VoteRecord }> = [];
  const dir = join(packRoot, "preferences");
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
      try {
        const rec = JSON.parse(readFileSync(join(dir, f), "utf8")) as VoteRecord;
        out.push({ file: `preferences/${f}`, record: rec });
      } catch {
        // skip malformed vote file
      }
    }
  }
  // Backward-compat: import legacy preferences.jsonl if present (read-only)
  const legacy = join(packRoot, "preferences.jsonl");
  if (existsSync(legacy)) {
    const lines = readFileSync(legacy, "utf8").split("\n").filter((l) => l.trim());
    lines.forEach((line, idx) => {
      try {
        const raw = JSON.parse(line) as Partial<VoteRecord>;
        if (!raw.runId || !raw.pairId || !raw.winnerSlot) return;
        out.push({
          file: `preferences.jsonl:${idx + 1}`,
          record: {
            version: 2,
            timestamp: raw.timestamp ?? new Date(0).toISOString(),
            runId: raw.runId,
            pairId: raw.pairId,
            briefId: raw.briefId ?? raw.pairId,
            reviewer: raw.reviewer ?? "default",
            winnerSlot: raw.winnerSlot,
            winnerLabel: raw.winnerLabel ?? raw.winnerSlot,
            loserLabel: raw.loserLabel ?? "",
            slotALabel: raw.slotALabel ?? "A",
            slotBLabel: raw.slotBLabel ?? "B",
            reason: raw.reason ?? "",
            tags: raw.tags ?? [],
          },
        });
      } catch {
        // ignore
      }
    });
  }
  return out;
}

export function computePairTeamSummary(
  runId: string,
  pairId: string,
  briefId: string,
  allVotes: VoteRecord[]
): PairTeamSummary {
  // Latest vote per reviewer
  const byReviewer = new Map<string, VoteRecord>();
  for (const v of allVotes) {
    if (v.runId !== runId || v.pairId !== pairId) continue;
    const prev = byReviewer.get(v.reviewer);
    if (!prev || v.timestamp >= prev.timestamp) byReviewer.set(v.reviewer, v);
  }
  const latest = Array.from(byReviewer.values());
  const votesByLabel: Record<string, number> = {};
  let ties = 0;
  for (const v of latest) {
    if (v.winnerSlot === "tie") ties++;
    else votesByLabel[v.winnerLabel] = (votesByLabel[v.winnerLabel] ?? 0) + 1;
  }
  const nonTie = latest.length - ties;
  const top = Object.values(votesByLabel).sort((a, b) => b - a)[0] ?? 0;
  const agreementRatio = nonTie === 0 ? 1 : Math.round((top / nonTie) * 1000) / 1000;
  const status: PairTeamSummary["status"] =
    latest.length === 0
      ? "unvoted"
      : latest.length === 1
        ? "single"
        : agreementRatio >= 0.75
          ? "consensus"
          : "tension";

  return {
    runId,
    pairId,
    briefId,
    totalVotes: latest.length,
    votesByLabel,
    ties,
    agreementRatio,
    status,
    votes: latest.map((v) => ({
      reviewer: v.reviewer,
      winnerLabel: v.winnerLabel,
      winnerSlot: v.winnerSlot,
      reason: v.reason,
    })),
  };
}

export function listProposals(packRoot: string): LearnProposal[] {
  const dir = join(packRoot, "proposals");
  if (!existsSync(dir)) return [];
  const out: LearnProposal[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort().reverse()) {
    try {
      out.push(JSON.parse(readFileSync(join(dir, f), "utf8")) as LearnProposal);
    } catch {
      // ignore
    }
  }
  return out;
}

export function countUnprocessedSignals(packRoot: string): { votes: number; journal: number } {
  const proposals = listProposals(packRoot).filter((p) => p.status !== "rejected");
  const seenVotes = new Set<string>();
  const seenJournal = new Set<string>();
  for (const p of proposals) {
    for (const vf of p.sourceVoteFiles ?? []) seenVotes.add(vf);
    for (const jf of p.sourceJournalFiles ?? []) seenJournal.add(jf);
  }
  const votes = readVotes(packRoot).filter((v) => !seenVotes.has(v.file)).length;
  const jDir = join(packRoot, "journal");
  const journal = existsSync(jDir)
    ? readdirSync(jDir)
        .filter((f) => f.endsWith(".md") && !seenJournal.has(`journal/${f}`))
        .length
    : 0;
  return { votes, journal };
}
