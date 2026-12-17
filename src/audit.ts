import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { mediaFromRender, randomizePairOrder } from "./benchmark.js";
import { launchBrowser, renderAndAudit } from "./browser.js";
import { comparePairwise, critiqueDesign } from "./critic.js";
import { evaluateWithRubric, formatDecisionsSummary } from "./decisions.js";
import { formatAuditForPrompt } from "./dom-audit.js";
import { packArtifactDir } from "./pack.js";
import type { ModelAdapter } from "./providers/types.js";
import type {
  BenchmarkManifest,
  CandidateArtifact,
  ModelProfileName,
  ModelSet,
  ResolvedPack,
  ViewportSpec,
} from "./types.js";
import { emptyUsage, loadMediaFile, makeRunId } from "./utils.js";

const DEFAULT_VIEWPORTS: ViewportSpec[] = [
  { name: "desktop", width: 1440, height: 900, isMobile: false },
  { name: "mobile", width: 390, height: 844, isMobile: true },
];

export async function runAudit(opts: {
  target: string;
  pack: ResolvedPack;
  adapter?: ModelAdapter;
  models?: ModelSet;
  context?: string;
  outDir?: string;
  runDecisions?: boolean;
  runCritique?: boolean;
  agenticVision?: boolean;
  blockNetwork?: boolean;
  json?: boolean;
}) {
  const isRemote = /^https?:\/\//i.test(opts.target);
  const resolvedTarget = isRemote ? opts.target : resolve(opts.target);
  const outDir = opts.outDir
    ? resolve(opts.outDir)
    : join(packArtifactDir(opts.pack.rootDir, "runs"), makeRunId("audit"));
  mkdirSync(outDir, { recursive: true });
  const usage = emptyUsage();

  const render = await renderAndAudit({
    target: resolvedTarget,
    outDir,
    relativeBaseDir: process.cwd(),
    viewports: DEFAULT_VIEWPORTS,
    recordVideo: false,
    blockNetwork: opts.blockNetwork,
  });

  const media = render.states.map((s) => loadMediaFile(s.screenshotPath, `${s.name} (${s.viewport})`, process.cwd()));
  const contextText = opts.context ?? `Audit of UI target: ${opts.target}`;

  let decisions;
  if (opts.runDecisions && opts.adapter && opts.models) {
    decisions = await evaluateWithRubric({
      adapter: opts.adapter,
      model: opts.models.decision,
      pack: opts.pack,
      contextText,
      media,
      usageSink: usage,
    });
  }

  let critique;
  if (opts.runCritique && opts.adapter && opts.models) {
    critique = await critiqueDesign({
      adapter: opts.adapter,
      model: opts.models.critic,
      pack: opts.pack,
      briefText: contextText,
      media,
      audit: render.audit,
      agenticVision: opts.agenticVision,
      usageSink: usage,
    });
  }

  const report = { target: opts.target, packName: opts.pack.config.name, render, decisions, critique, usage };
  const reportPath = join(outDir, "audit.json");
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatAuditForPrompt(render.audit));
    for (const s of render.states) console.log(`Screenshot: ${s.screenshotPath}`);
    if (decisions) console.log("\n" + formatDecisionsSummary(decisions));
    if (critique) {
      console.log(`\nCritique (${critique.model}):`);
      console.log(`Gut read: ${critique.gutRead}`);
      console.log(`UI execution: ${critique.uiExecutionVerdict} — ${critique.uiExecutionSummary}`);
      console.log(`Product/domain: ${critique.productDomainVerdict} — ${critique.productDomainSummary}`);
      for (const i of critique.issues) {
        console.log(`  - [${i.severity}/${i.scope}] ${i.issue} -> ${i.suggestedFix}`);
      }
    }
    console.log(`\nSaved: ${relative(process.cwd(), reportPath)}`);
  }

  return report;
}

export async function runCompare(opts: {
  targetA: string;
  targetB: string;
  labelA?: string;
  labelB?: string;
  title?: string;
  pack: ResolvedPack;
  adapter?: ModelAdapter;
  models?: ModelSet;
  profile: ModelProfileName;
  blind?: boolean;
  runDecisions?: boolean;
  runJudge?: boolean;
  markdown?: boolean;
}): Promise<{ manifest: BenchmarkManifest; markdownReport: string }> {
  const labelA = opts.labelA ?? "before";
  const labelB = opts.labelB ?? "after";
  const title = opts.title ?? `${labelA} vs ${labelB}`;
  const runId = makeRunId("compare");
  const runsRoot = packArtifactDir(opts.pack.rootDir, "runs");
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  const relBase = resolve(opts.pack.rootDir) === resolve(dirname(runsRoot)) ? resolve(opts.pack.rootDir) : process.cwd();
  const usage = emptyUsage();

  const browser = await launchBrowser();
  try {
    const captureOne = async (slot: "slot-a" | "slot-b", target: string, label: string): Promise<CandidateArtifact> => {
      const dir = join(runDir, "compare", slot);
      mkdirSync(dir, { recursive: true });
      const render = await renderAndAudit({
        target,
        outDir: dir,
        relativeBaseDir: relBase,
        viewports: DEFAULT_VIEWPORTS,
        recordVideo: false,
        browser,
      });
      let htmlPath: string | undefined;
      if (!/^https?:\/\//i.test(target) && existsSync(resolve(target))) {
        const copied = join(dir, "index.html");
        copyFileSync(resolve(target), copied);
        htmlPath = relative(relBase, copied).replace(/\\/g, "/");
      }
      const artifact: CandidateArtifact = {
        id: `compare-${slot}`,
        label,
        model: "live-url",
        mode: "url",
        sourceUrl: target,
        htmlPath,
        render,
      };
      if (opts.runDecisions && opts.adapter && opts.models) {
        artifact.decisions = await evaluateWithRubric({
          adapter: opts.adapter,
          model: opts.models.decision,
          pack: opts.pack,
          contextText: `Compare screen: ${title}`,
          media: mediaFromRender(render, relBase, false),
          usageSink: usage,
        });
      }
      return artifact;
    };

    const ordered = opts.blind
      ? randomizePairOrder({ target: opts.targetA, label: labelA }, { target: opts.targetB, label: labelB })
      : { slotA: { target: opts.targetA, label: labelA }, slotB: { target: opts.targetB, label: labelB }, swapped: false };

    const [slotA, slotB] = await Promise.all([
      captureOne("slot-a", ordered.slotA.target, ordered.slotA.label),
      captureOne("slot-b", ordered.slotB.target, ordered.slotB.label),
    ]);

    let autoJudge;
    if (opts.runJudge && opts.adapter && opts.models) {
      autoJudge = await comparePairwise({
        adapter: opts.adapter,
        model: opts.models.critic,
        pack: opts.pack,
        briefText: `Compare two versions of "${title}". Candidate A vs Candidate B.`,
        mediaA: mediaFromRender(slotA.render, relBase, false),
        mediaB: mediaFromRender(slotB.render, relBase, false),
        auditA: slotA.render.audit,
        auditB: slotB.render.audit,
        swapCheck: true,
        usageSink: usage,
      });
    }

    const manifest: BenchmarkManifest = {
      runId,
      createdAt: new Date().toISOString(),
      kind: "compare",
      packName: opts.pack.config.name,
      provider: opts.adapter?.name ?? opts.pack.config.provider,
      profile: opts.profile,
      designerModel: "live-url",
      criticModel: opts.runJudge ? opts.models?.critic : undefined,
      decisionModel: opts.runDecisions ? opts.models?.decision : undefined,
      labelA,
      labelB,
      usage,
      pairs: [{ pairId: "compare", briefId: "compare", briefTitle: title, briefTask: `${labelA} vs ${labelB}`, slotA, slotB, autoJudge }],
    };
    writeFileSync(join(runDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

    const beforeArt = slotA.label === labelA ? slotA : slotB;
    const afterArt = slotA.label === labelA ? slotB : slotA;
    const judgeWinner = autoJudge
      ? autoJudge.winner === "A"
        ? slotA.label
        : autoJudge.winner === "B"
          ? slotB.label
          : "tie"
      : null;

    const mdLines = [
      `## Design Intelligence — ${title}`,
      "",
      `| Check | ${labelA} | ${labelB} |`,
      `|---|---|---|`,
      `| DOM Audit | ${beforeArt.render.audit.passed ? "PASS" : `FAIL (${beforeArt.render.audit.failCount})`} (${beforeArt.render.audit.warnCount} warn) | ${afterArt.render.audit.passed ? "PASS" : `FAIL (${afterArt.render.audit.failCount})`} (${afterArt.render.audit.warnCount} warn) |`,
    ];
    if (beforeArt.decisions || afterArt.decisions) {
      mdLines.push(
        `| Rubric tier | ${beforeArt.decisions?.uiExecutionTier ?? "—"} (${beforeArt.decisions?.passCount ?? 0} pass / ${beforeArt.decisions?.failCount ?? 0} fail) | ${afterArt.decisions?.uiExecutionTier ?? "—"} (${afterArt.decisions?.passCount ?? 0} pass / ${afterArt.decisions?.failCount ?? 0} fail) |`
      );
    }
    if (autoJudge) {
      mdLines.push("", `**Pairwise judge (${autoJudge.model}):** **${judgeWinner}** (${autoJudge.confidence} confidence) — ${autoJudge.summary}`);
      if (autoJudge.decisiveDifferences.length > 0) {
        mdLines.push("", ...autoJudge.decisiveDifferences.map((d) => `- ${d}`));
      }
    }
    const markdownReport = mdLines.join("\n") + "\n";
    if (opts.markdown) console.log(markdownReport);
    else console.log(`Saved compare run ${runId}. Review with: npx di review --run ${runId}`);
    return { manifest, markdownReport };
  } finally {
    await browser.close();
  }
}
