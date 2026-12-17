import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { mediaFromRender, randomizePairOrder } from "./benchmark.js";
import { launchBrowser, renderAndAudit } from "./browser.js";
import { comparePairwise, critiqueDesign } from "./critic.js";
import { evaluateWithRubric } from "./decisions.js";
import {
  DIVERGENT_DIRECTIONS,
  formatBriefPrompt,
  generateCandidateHtml,
  reviseCandidateHtml,
} from "./generator.js";
import { loadBriefs, packArtifactDir } from "./pack.js";
import type { ModelAdapter } from "./providers/types.js";
import { generateSketches } from "./sketch.js";
import type { BenchmarkManifest, Brief, CandidateArtifact, ModelProfileName, ModelSet, ResolvedPack } from "./types.js";
import { emptyUsage, loadMediaFile, makeRunId } from "./utils.js";

function briefFromPrompt(prompt: string): Brief {
  return {
    id: "custom",
    title: prompt.slice(0, 64),
    category: "custom",
    platform: "web",
    task: prompt,
    context: "Ad-hoc single-prompt tournament generation.",
    viewports: [
      { name: "desktop", width: 1440, height: 900, isMobile: false },
      { name: "mobile", width: 390, height: 844, isMobile: true },
    ],
    requirements: [
      "Complete, working interactive flows for every visible control.",
      "Responsive at desktop (1440×900) and mobile (390×844) with zero horizontal overflow.",
    ],
    states: [
      { name: "default", viewport: "desktop", actions: [] },
      { name: "mobile", viewport: "mobile", actions: [] },
    ],
    recordVideo: false,
  };
}

function screeningScore(c: CandidateArtifact): number {
  const domPenalty = c.render.audit.failCount * 4 + c.render.audit.warnCount * 0.5;
  const decScore = c.decisions ? c.decisions.passCount * 1.5 - c.decisions.failCount * 2 : 0;
  return decScore - domPenalty;
}

export async function runTournament(opts: {
  pack: ResolvedPack;
  adapter: ModelAdapter;
  models: ModelSet;
  profile: ModelProfileName;
  briefId?: string;
  prompt?: string;
  count?: number;
  sketch?: boolean;
  polish?: boolean;
  useDecisions?: boolean;
}): Promise<BenchmarkManifest> {
  const { pack, adapter, models } = opts;
  const brief = opts.briefId ? loadBriefs(pack, [opts.briefId])[0]! : briefFromPrompt(opts.prompt!);
  const count = Math.max(2, Math.min(4, opts.count ?? 3));
  const useDecisions = opts.useDecisions ?? true;

  const runId = makeRunId(`tournament-${brief.id}`);
  const runsRoot = packArtifactDir(pack.rootDir, "runs");
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  const relBase = resolve(pack.rootDir) === resolve(dirname(runsRoot)) ? resolve(pack.rootDir) : process.cwd();
  const usage = emptyUsage();

  let sketchPaths: string[] = [];
  if (opts.sketch) {
    console.log(`Generating ${count} visual sketch(es) with ${models.image}...`);
    sketchPaths = await generateSketches({
      pack,
      adapter,
      model: models.image,
      prompt: `${brief.title}: ${brief.task} ${brief.context}`,
      count,
      aspectRatio: brief.viewports[0]?.isMobile ? "9:16" : "16:9",
      includeGoodAnchors: true,
      usageSink: usage,
    });
  }

  console.log(`Generating ${count} divergent variants with ${models.fast}...`);
  const browser = await launchBrowser();
  const candidates: Array<{ artifact: CandidateArtifact; html: string; interactionId: string }> = [];

  try {
    const gens = await Promise.all(
      Array.from({ length: count }, (_, i) => {
        const direction = DIVERGENT_DIRECTIONS[i % DIVERGENT_DIRECTIONS.length]!;
        const ref = sketchPaths[i] ? [loadMediaFile(sketchPaths[i]!, "Visual sketch direction")] : undefined;
        return generateCandidateHtml({
          adapter,
          model: models.fast,
          pack,
          brief,
          mode: "pack",
          direction,
          referenceImages: ref,
          thinkingLevel: "high",
          usageSink: usage,
        }).then((gen) => ({ i, direction, gen }));
      })
    );

    for (const { i, direction, gen } of gens) {
      const dir = join(runDir, `variant-${i + 1}`);
      mkdirSync(dir, { recursive: true });
      const htmlAbs = join(dir, "index.html");
      writeFileSync(htmlAbs, gen.html, "utf8");
      const render = await renderAndAudit({
        target: htmlAbs,
        outDir: dir,
        relativeBaseDir: relBase,
        viewports: brief.viewports,
        states: brief.states,
        recordVideo: brief.recordVideo ?? false,
        blockNetwork: true,
        browser,
      });
      const artifact: CandidateArtifact = {
        id: `variant-${i + 1}`,
        label: `variant-${i + 1}`,
        model: gen.model,
        mode: "variant",
        direction,
        htmlPath: relative(relBase, htmlAbs).replace(/\\/g, "/"),
        render,
      };
      if (useDecisions) {
        artifact.decisions = await evaluateWithRubric({
          adapter,
          model: models.decision,
          pack,
          contextText: `${brief.title}\n${brief.task}`,
          media: mediaFromRender(render, relBase, false),
          usageSink: usage,
        });
      }
      candidates.push({ artifact, html: gen.html, interactionId: gen.interactionId });
      console.log(`  variant-${i + 1}: DOM fail=${render.audit.failCount} warn=${render.audit.warnCount}${artifact.decisions ? ` | tier=${artifact.decisions.uiExecutionTier}` : ""}`);
    }

    candidates.sort((a, b) => screeningScore(b.artifact) - screeningScore(a.artifact));
    const top1 = candidates[0]!;
    const top2 = candidates[1]!;

    const finalJudge = await comparePairwise({
      adapter,
      model: models.critic,
      pack,
      briefText: formatBriefPrompt(brief),
      mediaA: mediaFromRender(top1.artifact.render, relBase, adapter.supportsNativeVideo),
      mediaB: mediaFromRender(top2.artifact.render, relBase, adapter.supportsNativeVideo),
      auditA: top1.artifact.render.audit,
      auditB: top2.artifact.render.audit,
      swapCheck: true,
      usageSink: usage,
    });
    const winner = finalJudge.winner === "B" ? top2 : top1;
    const runnerUp = winner === top1 ? top2 : top1;

    if (opts.polish) {
      console.log(`Polishing ${winner.artifact.id}...`);
      const critique = await critiqueDesign({
        adapter,
        model: models.critic,
        pack,
        briefText: formatBriefPrompt(brief),
        media: mediaFromRender(winner.artifact.render, relBase, adapter.supportsNativeVideo),
        audit: winner.artifact.render.audit,
        usageSink: usage,
      });
      const revised = await reviseCandidateHtml({
        adapter,
        model: models.designer,
        brief,
        previousHtml: winner.html,
        previousInteractionId: winner.artifact.model === models.designer ? winner.interactionId : undefined,
        audit: winner.artifact.render.audit,
        critique,
        usageSink: usage,
      });
      const polishDir = join(runDir, "winner-polished");
      mkdirSync(polishDir, { recursive: true });
      const htmlAbs = join(polishDir, "index.html");
      writeFileSync(htmlAbs, revised.html, "utf8");
      const render = await renderAndAudit({
        target: htmlAbs,
        outDir: polishDir,
        relativeBaseDir: relBase,
        viewports: brief.viewports,
        states: brief.states,
        recordVideo: brief.recordVideo ?? false,
        blockNetwork: true,
        browser,
      });
      winner.artifact = {
        ...winner.artifact,
        id: `${winner.artifact.id}-polished`,
        label: `${winner.artifact.label}-polished`,
        model: revised.model,
        htmlPath: relative(relBase, htmlAbs).replace(/\\/g, "/"),
        render,
        critique,
      };
    }

    const top1Id = top1.artifact.id;
    const { slotA, slotB } = randomizePairOrder(winner.artifact, runnerUp.artifact);
    const judgeFlipped = slotA.id !== top1Id && !slotA.id.startsWith(`${top1Id}-`);
    const mappedJudge = judgeFlipped
      ? {
          ...finalJudge,
          winner: finalJudge.winner === "A" ? ("B" as const) : finalJudge.winner === "B" ? ("A" as const) : ("tie" as const),
          aStrengths: finalJudge.bStrengths,
          bStrengths: finalJudge.aStrengths,
        }
      : finalJudge;
    const manifest: BenchmarkManifest = {
      runId,
      createdAt: new Date().toISOString(),
      kind: "tournament",
      packName: pack.config.name,
      provider: adapter.name,
      profile: opts.profile,
      designerModel: models.fast,
      criticModel: models.critic,
      decisionModel: useDecisions ? models.decision : undefined,
      labelA: winner.artifact.label,
      labelB: runnerUp.artifact.label,
      usage,
      pairs: [{ pairId: brief.id, briefId: brief.id, briefTitle: brief.title, briefTask: brief.task, slotA, slotB, autoJudge: mappedJudge }],
    };
    writeFileSync(join(runDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
    console.log(`Winner HTML: ${winner.artifact.htmlPath}`);
    console.log(`Review finalists blind: npx di review --run ${runId}`);
    console.log(`Usage: est. USD ${usage.estimatedCostUsd.toFixed(4)}`);
    return manifest;
  } finally {
    await browser.close();
  }
}
