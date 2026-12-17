import type { ModelAdapter } from "./providers/types.js";
import type { DecisionEvalResult, LoadedMedia, ResolvedPack, UsageStats } from "./types.js";

export async function evaluateWithRubric(opts: {
  adapter: ModelAdapter;
  model: string;
  pack: ResolvedPack;
  contextText: string;
  media: LoadedMedia[];
  questionIds?: string[];
  usageSink?: UsageStats;
}): Promise<DecisionEvalResult> {
  return opts.adapter.decide({
    model: opts.model,
    contextText: opts.contextText,
    media: opts.media,
    rubric: opts.pack.rubric,
    questionIds: opts.questionIds,
    usageSink: opts.usageSink,
  });
}

export function formatDecisionsSummary(d: DecisionEvalResult): string {
  const parts = [
    `Rubric (${d.model} / ${d.provider}): tier=${d.uiExecutionTier ?? "?"}, pass=${d.passCount}, fail=${d.failCount}, lowConf=${d.lowConfidenceCount}`,
  ];
  for (const ans of Object.values(d.answers)) {
    const flag = ans.lowConfidence ? " [LOW CONF]" : "";
    const prob = ans.probabilityTrue !== undefined ? ` p=${ans.probabilityTrue}` : "";
    parts.push(`  - ${ans.id}: ${String(ans.value)} (conf=${ans.confidence}${prob})${flag}`);
  }
  return parts.join("\n");
}
