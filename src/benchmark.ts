import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { launchBrowser, renderAndAudit } from "./browser.js";
import { comparePairwise } from "./critic.js";
import { evaluateWithRubric } from "./decisions.js";
import { hasFatalRenderFailure } from "./dom-audit.js";
import { formatBriefPrompt, generateCandidateHtml } from "./generator.js";
import { loadBriefs, packArtifactDir } from "./pack.js";
import type { ModelAdapter } from "./providers/types.js";
import type {
  BenchmarkManifest,
  BlindPair,
  CandidateArtifact,
  LoadedMedia,
  ModelProfileName,
  ModelSet,
  RenderResult,
  ResolvedPack,
  UsageStats,
} from "./types.js";
import { emptyUsage, loadMediaFile, makeRunId, runWithConcurrency } from "./utils.js";

export function randomizePairOrder<T>(
  first: T,
  second: T
): { slotA: T; slotB: T; swapped: boolean } {
  const swapped = randomInt(0, 2) === 1;
  return swapped ? { slotA: second, slotB: first, swapped: true } : { slotA: first, slotB: second, swapped: false };
}

export function mediaFromRender(
  render: RenderResult,
  baseDir: string,
  includeVideo = true
): LoadedMedia[] {
  const items = render.states.map((s) => loadMediaFile(s.screenshotPath, `${s.name} (${s.viewport})`, baseDir));
  if (includeVideo && render.videoPath) {
    items.push(loadMediaFile(render.videoPath, "walkthrough video", baseDir));
  }
  return items;
}

export interface BenchmarkOptions {
  pack: ResolvedPack;
  adapter: ModelAdapter;
  models: ModelSet;
  profile: ModelProfileName;
  kind?: "benchmark" | "optimize";
  resumeRunId?: string;
  briefIds?: string[];
  overrideRulesFile?: string;
  includeAnchors?: boolean;
  includeFloor?: boolean;
  recordVideo?: boolean;
  runDecisions?: boolean;
  runJudge?: boolean;
  swapCheck?: boolean;
  parallel?: number;
  maxCostUsd?: number;
  retryOnFatal?: boolean;
}

export async function runBenchmark(opts: BenchmarkOptions): Promise<BenchmarkManifest> {
  const { pack, adapter, models } = opts;
  const kind = opts.kind ?? (opts.overrideRulesFile ? "optimize" : "benchmark");
  const runId = opts.resumeRunId ?? makeRunId(kind);
  const runsRoot = packArtifactDir(pack.rootDir, "runs");
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  const manifestPath = join(runDir, "manifest.json");
  const relBase = resolve(pack.rootDir) === resolve(dirname(runsRoot)) ? resolve(pack.rootDir) : process.cwd();

  const overrideRulesMarkdown = opts.overrideRulesFile
    ? readFileSync(resolve(opts.overrideRulesFile), "utf8")
    : undefined;

  const briefs = loadBriefs(pack, opts.briefIds);
  const labelA = overrideRulesMarkdown !== undefined ? "pack-current" : "baseline";
  const labelB = overrideRulesMarkdown !== undefined ? `pack-candidate` : "pack";

  const existingPairs: BlindPair[] = [];
  const usage: UsageStats = emptyUsage();
  if (opts.resumeRunId && existsSync(manifestPath)) {
    const prev = JSON.parse(readFileSync(manifestPath, "utf8")) as BenchmarkManifest;
    existingPairs.push(...prev.pairs);
    Object.assign(usage, prev.usage ?? emptyUsage());
  }
  const doneIds = new Set(existingPairs.map((p) => p.briefId));
  const pairs: BlindPair[] = [...existingPairs];

  const writeManifest = (): BenchmarkManifest => {
    const manifest: BenchmarkManifest = {
      runId,
      createdAt: new Date().toISOString(),
      kind,
      packName: pack.config.name,
      provider: adapter.name,
      profile: opts.profile,
      designerModel: models.designer,
      criticModel: opts.runJudge ? models.critic : undefined,
      decisionModel: opts.runDecisions ? models.decision : undefined,
      labelA,
      labelB,
      usage,
      pairs: [...pairs].sort((a, b) => a.briefId.localeCompare(b.briefId)),
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    return manifest;
  };

  console.log(
    `Run ${runId} (${labelA} vs ${labelB}) · pack=${pack.config.name} · provider=${adapter.name} · profile=${opts.profile} · designer=${models.designer}${doneIds.size ? ` · resuming (${doneIds.size} done)` : ""}`
  );

  const pending = briefs.filter((b) => !doneIds.has(b.id));
  const concurrency = Math.max(1, Math.min(opts.parallel ?? 1, 5));
  const browser = await launchBrowser();

  try {
    await runWithConcurrency(pending, concurrency, async (brief) => {
      if (opts.maxCostUsd !== undefined && usage.estimatedCostUsd >= opts.maxCostUsd) {
        console.warn(`[${brief.id}] skipped: estimated cost reached --max-cost ${opts.maxCostUsd}`);
        return;
      }
      console.log(`\n[${brief.id}] ${brief.title}`);
      const briefDir = join(runDir, brief.id);
      mkdirSync(briefDir, { recursive: true });

      const query = {
        platform: brief.platform ?? (brief.viewports[0]?.isMobile ? "mobile" : "desktop"),
        category: brief.category,
        theme: brief.theme,
        tags: brief.tags,
        text: `${brief.title} ${brief.task}`,
      };

      const generateAndRender = async (
        slotName: "slot-a" | "slot-b",
        entry: { label: string; mode: CandidateArtifact["mode"]; override?: string }
      ): Promise<CandidateArtifact> => {
        const slotDir = join(briefDir, slotName);
        mkdirSync(slotDir, { recursive: true });
        const htmlAbs = join(slotDir, "index.html");
        let retried = false;

        let gen = await generateCandidateHtml({
          adapter,
          model: models.designer,
          pack,
          brief,
          mode: entry.mode === "candidate-rules" ? "candidate-rules" : entry.mode === "pack" ? "pack" : "baseline",
          overrideRulesMarkdown: entry.override,
          includeAnchors: opts.includeAnchors ?? true,
          includeFloor: opts.includeFloor ?? true,
          usageSink: usage,
        });
        writeFileSync(htmlAbs, gen.html, "utf8");
        let render = await renderAndAudit({
          target: htmlAbs,
          outDir: slotDir,
          relativeBaseDir: relBase,
          viewports: brief.viewports,
          states: brief.states,
          recordVideo: opts.recordVideo ?? brief.recordVideo ?? false,
          blockNetwork: true,
          browser,
        });

        if ((opts.retryOnFatal ?? true) && hasFatalRenderFailure(render.audit)) {
          retried = true;
          console.warn(`  [${brief.id}] ${slotName}: fatal render failure, retrying once...`);
          gen = await generateCandidateHtml({
            adapter,
            model: models.designer,
            pack,
            brief,
            mode: entry.mode === "candidate-rules" ? "candidate-rules" : entry.mode === "pack" ? "pack" : "baseline",
            overrideRulesMarkdown: entry.override,
            includeAnchors: opts.includeAnchors ?? true,
            includeFloor: opts.includeFloor ?? true,
            usageSink: usage,
          });
          writeFileSync(htmlAbs, gen.html, "utf8");
          render = await renderAndAudit({
            target: htmlAbs,
            outDir: slotDir,
            relativeBaseDir: relBase,
            viewports: brief.viewports,
            states: brief.states,
            recordVideo: opts.recordVideo ?? brief.recordVideo ?? false,
            blockNetwork: true,
            browser,
          });
        }

        const artifact: CandidateArtifact = {
          id: `${brief.id}-${slotName}`,
          label: entry.label,
          model: gen.model,
          mode: entry.mode,
          htmlPath: relative(relBase, htmlAbs).replace(/\\/g, "/"),
          retried,
          render,
        };

        if (opts.runDecisions) {
          artifact.decisions = await evaluateWithRubric({
            adapter,
            model: models.decision,
            pack,
            contextText: `${brief.title}\n${brief.task}\n${brief.context}`,
            media: mediaFromRender(render, relBase, false),
            usageSink: usage,
          });
        }
        return artifact;
      };

      const { slotA: specA, slotB: specB } = randomizePairOrder(
        { label: labelA, mode: (overrideRulesMarkdown !== undefined ? "pack" : "baseline") as CandidateArtifact["mode"] },
        {
          label: labelB,
          mode: (overrideRulesMarkdown !== undefined ? "candidate-rules" : "pack") as CandidateArtifact["mode"],
          override: overrideRulesMarkdown,
        }
      );

      const [slotA, slotB] = await Promise.all([
        generateAndRender("slot-a", specA),
        generateAndRender("slot-b", specB),
      ]);

      // Keep terminal logs spoiler-free (no slot labels or DOM fail counts before blind review).
      console.log(`  [${brief.id}] generated & rendered (blind order randomized; audits saved for post-vote reveal)`);

      const pair: BlindPair = {
        pairId: brief.id,
        briefId: brief.id,
        briefTitle: brief.title,
        briefTask: brief.task,
        slotA,
        slotB,
      };

      if (opts.runJudge) {
        pair.autoJudge = await comparePairwise({
          adapter,
          model: models.critic,
          pack,
          briefText: formatBriefPrompt(brief),
          mediaA: mediaFromRender(slotA.render, relBase, adapter.supportsNativeVideo),
          mediaB: mediaFromRender(slotB.render, relBase, adapter.supportsNativeVideo),
          auditA: slotA.render.audit,
          auditB: slotB.render.audit,
          query,
          swapCheck: opts.swapCheck ?? true,
          usageSink: usage,
        });
        console.log(
          `  [${brief.id}] auto-judge (${models.critic}): saved (swap-consistent=${pair.autoJudge.positionConsistent ?? "n/a"})`
        );
      }

      pairs.push(pair);
      writeManifest();
    });
  } finally {
    await browser.close();
  }

  const manifest = writeManifest();
  console.log(`\nSaved manifest: ${relative(process.cwd(), manifestPath)}`);
  console.log(
    `Usage: ${usage.calls} calls · ${usage.inputTokens.toLocaleString()} in / ${usage.outputTokens.toLocaleString()} out (cached ${(usage.cachedTokens ?? 0).toLocaleString()}) · est. USD ${usage.estimatedCostUsd.toFixed(4)}`
  );
  console.log(`Review blind: npx di review --run ${runId}`);
  return manifest;
}

export function summarizeOptimize(manifest: BenchmarkManifest) {
  let currentWins = 0;
  let candidateWins = 0;
  let ties = 0;
  let currentDecPass = 0;
  let candidateDecPass = 0;
  let currentDomFails = 0;
  let candidateDomFails = 0;
  for (const pair of manifest.pairs) {
    const cur = pair.slotA.label === manifest.labelA ? pair.slotA : pair.slotB;
    const cand = cur === pair.slotA ? pair.slotB : pair.slotA;
    currentDecPass += cur.decisions?.passCount ?? 0;
    candidateDecPass += cand.decisions?.passCount ?? 0;
    currentDomFails += cur.render.audit.failCount;
    candidateDomFails += cand.render.audit.failCount;
    if (pair.autoJudge) {
      const w = pair.autoJudge.winner === "A" ? pair.slotA.label : pair.autoJudge.winner === "B" ? pair.slotB.label : "tie";
      if (w === manifest.labelA) currentWins++;
      else if (w === "tie") ties++;
      else candidateWins++;
    }
  }
  return { currentWins, candidateWins, ties, currentDecPass, candidateDecPass, currentDomFails, candidateDomFails };
}
