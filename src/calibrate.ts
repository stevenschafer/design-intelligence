import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { comparePairwise } from "./critic.js";
import { evaluateWithRubric } from "./decisions.js";
import { packArtifactDir } from "./pack.js";
import type { ModelAdapter } from "./providers/types.js";
import type { ModelSet, ResolvedPack, RubricFile } from "./types.js";
import { emptyUsage, loadMediaFile, makeRunId } from "./utils.js";

export interface CalibrateOptions {
  pack: ResolvedPack;
  adapter: ModelAdapter;
  models: ModelSet;
  runDecisions?: boolean;
  runPairwise?: boolean;
  swapCheck?: boolean;
  pruneThreshold?: number; // e.g. 0.5 — drops rubric questions below this agreement when --prune passed
}

export async function runCalibrate(opts: CalibrateOptions): Promise<void> {
  const { pack, adapter, models } = opts;
  if (pack.anchors.length === 0) {
    throw new Error(`Pack "${pack.config.name}" has no anchors yet. Drop screenshots into anchors/good and anchors/avoid and run \`npx di seed\`.`);
  }

  const runId = makeRunId("calibrate");
  const outDir = join(packArtifactDir(pack.rootDir, "runs"), runId);
  mkdirSync(outDir, { recursive: true });
  const usage = emptyUsage();

  const perQuestion = new Map<string, { matched: number; total: number }>();
  const decisionReport: Array<{
    anchorId: string;
    name: string;
    matched: number;
    total: number;
    mismatches: Array<{ question: string; expected: unknown; actual: unknown; confidence: number | null }>;
  }> = [];

  if (opts.runDecisions ?? true) {
    console.log(`=== Rubric Calibration (${models.decision} / ${adapter.name}) ===`);
    let totalMatched = 0;
    let totalChecked = 0;
    let totalLowConf = 0;

    for (const anchor of pack.anchors) {
      const imgPath = anchor.resolvedImagePath ?? resolve(pack.rootDir, anchor.image);
      const media = [loadMediaFile(imgPath, `${anchor.name} (${anchor.sentiment})`)];
      const contextText = [
        `Name: ${anchor.name}`,
        `Platform: ${anchor.platform}`,
        anchor.product_description ? `Description: ${anchor.product_description}` : "",
        anchor.screens_shown ? `Screens shown: ${anchor.screens_shown}` : "",
        anchor.design_goals?.length ? `Goals: ${anchor.design_goals.join("; ")}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      const res = await evaluateWithRubric({
        adapter,
        model: models.decision,
        pack,
        contextText,
        media,
        usageSink: usage,
      });
      totalLowConf += res.lowConfidenceCount;

      const expectedMap: Record<string, boolean | string> = {
        ...(anchor.expected_decisions ?? {}),
        ...(anchor.expected_decisions?.["ui_execution_tier"] === undefined
          ? { ui_execution_tier: anchor.ui_execution_tier }
          : {}),
      };
      let matched = 0;
      let total = 0;
      const mismatches: typeof decisionReport[number]["mismatches"] = [];
      for (const [qId, expected] of Object.entries(expectedMap)) {
        if (!pack.rubric.questions[qId]) continue;
        const ans = res.answers[qId];
        total++;
        totalChecked++;
        const qStat = perQuestion.get(qId) ?? { matched: 0, total: 0 };
        qStat.total++;
        if (ans && ans.value === expected) {
          matched++;
          totalMatched++;
          qStat.matched++;
        } else {
          mismatches.push({ question: qId, expected, actual: ans?.value ?? null, confidence: ans?.confidence ?? null });
        }
        perQuestion.set(qId, qStat);
      }
      decisionReport.push({ anchorId: anchor.id, name: anchor.name, matched, total, mismatches });
      console.log(`  ${anchor.id} ${anchor.name}: ${matched}/${total} (${total ? Math.round((matched / total) * 100) : 0}%), lowConf=${res.lowConfidenceCount}`);
      for (const m of mismatches) {
        console.log(`    MISS ${m.question}: expected=${m.expected}, actual=${m.actual} (conf=${m.confidence})`);
      }
    }
    console.log(`Overall rubric agreement: ${totalMatched}/${totalChecked} (${totalChecked ? Math.round((totalMatched / totalChecked) * 100) : 0}%), lowConf=${totalLowConf}\n`);

    const weakQuestions = Array.from(perQuestion.entries())
      .filter(([, s]) => s.total >= 2 && s.matched / s.total < (opts.pruneThreshold ?? 0.5))
      .map(([id, s]) => ({ id, rate: s.matched / s.total, ...s }));

    if (weakQuestions.length > 0) {
      console.log("Low-agreement rubric questions:");
      for (const wq of weakQuestions) {
        console.log(`  - ${wq.id}: ${wq.matched}/${wq.total} (${Math.round(wq.rate * 100)}%)`);
      }
      if (opts.pruneThreshold !== undefined) {
        const rubricPath = join(pack.rootDir, "rubric.json");
        const rubric = JSON.parse(readFileSync(rubricPath, "utf8")) as RubricFile;
        for (const wq of weakQuestions) {
          if (wq.id !== "ui_execution_tier" && wq.id !== "product_domain_tier") {
            delete rubric.questions[wq.id];
          }
        }
        writeFileSync(rubricPath, JSON.stringify(rubric, null, 2) + "\n", "utf8");
        console.log(`Pruned ${weakQuestions.length} low-agreement question(s) from ${rubricPath}\n`);
      }
    }
  }

  const pairwiseReport: Array<{
    expectedWinner: string;
    expectedLoser: string;
    predicted: string;
    correct: boolean;
    consistent?: boolean;
    confidence: string;
  }> = [];

  if ((opts.runPairwise ?? true) && pack.expectedPairwise.length > 0) {
    const byId = new Map(pack.anchors.map((a) => [a.id, a]));
    const swapCheck = opts.swapCheck ?? true;
    console.log(`=== Pairwise UI-Execution Calibration (${models.critic}, swapCheck=${swapCheck}) ===`);
    let correctCount = 0;
    for (const pair of pack.expectedPairwise) {
      const a = byId.get(pair.winner);
      const b = byId.get(pair.loser);
      if (!a || !b) continue;
      const res = await comparePairwise({
        adapter,
        model: models.critic,
        pack,
        briefText: `Compare Candidate A (${a.name}) vs Candidate B (${b.name}) strictly on UI execution quality.`,
        mediaA: [loadMediaFile(a.resolvedImagePath ?? resolve(pack.rootDir, a.image), a.name)],
        mediaB: [loadMediaFile(b.resolvedImagePath ?? resolve(pack.rootDir, b.image), b.name)],
        swapCheck,
        includeAnchors: false, // prevent leaking ground truth during self-calibration
        focusUiExecutionOnly: true,
        usageSink: usage,
      });
      const correct = res.winner === "A";
      if (correct) correctCount++;
      const predicted = res.winner === "A" ? a.id : res.winner === "B" ? b.id : "tie";
      pairwiseReport.push({ expectedWinner: a.id, expectedLoser: b.id, predicted, correct, consistent: res.positionConsistent, confidence: res.confidence });
      console.log(`  ${a.id} > ${b.id}: ${correct ? "OK" : "FAIL"} (picked ${predicted}, conf=${res.confidence}, consistent=${res.positionConsistent ?? "n/a"})`);
    }
    console.log(`Overall pairwise accuracy: ${correctCount}/${pairwiseReport.length} (${pairwiseReport.length ? Math.round((correctCount / pairwiseReport.length) * 100) : 0}%)\n`);
  }

  const outPath = join(outDir, "calibration.json");
  writeFileSync(outPath, JSON.stringify({ runId, createdAt: new Date().toISOString(), packName: pack.config.name, usage, decisionReport, pairwiseReport }, null, 2) + "\n");
  console.log(`Saved: ${relative(process.cwd(), outPath)} · est. USD ${usage.estimatedCostUsd.toFixed(4)}`);
}
