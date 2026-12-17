import { formatAuditForPrompt } from "./dom-audit.js";
import { buildPromptBundle, type AnchorQuery } from "./pack.js";
import { mediaToPromptPart, type ModelAdapter, type PromptPart } from "./providers/types.js";
import type {
  CritiqueResult,
  DomAuditSummary,
  LoadedMedia,
  PairwiseResult,
  ResolvedPack,
  UsageStats,
} from "./types.js";
import { extractJsonObject } from "./utils.js";

const CRITIQUE_SCHEMA = {
  type: "object",
  properties: {
    gutRead: { type: "string" },
    uiExecutionVerdict: { type: "string", enum: ["strong", "mixed", "weak"] },
    productDomainVerdict: { type: "string", enum: ["strong", "mixed", "weak"] },
    uiExecutionSummary: { type: "string" },
    productDomainSummary: { type: "string" },
    strengths: { type: "array", items: { type: "string" } },
    issues: {
      type: "array",
      items: {
        type: "object",
        properties: {
          severity: { type: "string", enum: ["high", "medium", "low"] },
          scope: { type: "string", enum: ["ui_execution", "product_domain"] },
          issue: { type: "string" },
          suggestedFix: { type: "string" },
          region: { type: "string" },
        },
        required: ["severity", "scope", "issue", "suggestedFix"],
      },
    },
  },
  required: [
    "gutRead",
    "uiExecutionVerdict",
    "productDomainVerdict",
    "uiExecutionSummary",
    "productDomainSummary",
    "strengths",
    "issues",
  ],
};

const PAIRWISE_SCHEMA = {
  type: "object",
  properties: {
    winner: { type: "string", enum: ["A", "B", "tie"] },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    summary: { type: "string" },
    aStrengths: { type: "array", items: { type: "string" } },
    bStrengths: { type: "array", items: { type: "string" } },
    decisiveDifferences: { type: "array", items: { type: "string" } },
  },
  required: ["winner", "confidence", "summary", "aStrengths", "bStrengths", "decisiveDifferences"],
};

function buildAnchorPrefix(anchorImages: LoadedMedia[]): PromptPart[] {
  if (anchorImages.length === 0) return [];
  const parts: PromptPart[] = [
    {
      type: "text",
      text: "Calibration visual anchors for this team's taste pack (keep prefix stable for prompt caching; reference boundaries only, never penalize for differing brand/colors):",
    },
  ];
  for (const img of anchorImages) {
    parts.push({ type: "text", text: `Anchor — ${img.label}` });
    parts.push(mediaToPromptPart(img, "low"));
  }
  return parts;
}

export interface CritiqueOptions {
  adapter: ModelAdapter;
  model: string;
  pack: ResolvedPack;
  briefText: string;
  media: LoadedMedia[];
  audit?: DomAuditSummary;
  query?: AnchorQuery;
  includeAnchors?: boolean;
  agenticVision?: boolean;
  usageSink?: UsageStats;
}

export async function critiqueDesign(opts: CritiqueOptions): Promise<CritiqueResult> {
  const bundle = buildPromptBundle(opts.pack, {
    query: opts.query,
    includeAnchors: opts.includeAnchors ?? true,
  });
  const useCodeExec = Boolean(opts.agenticVision && opts.adapter.supportsCodeExecution);

  const systemInstruction = [
    `You are a senior product design critic applying the "${opts.pack.config.name}" Design Intelligence taste pack below.`,
    "Take a clear, opinionated position grounded in real user impact rather than neutral inventory or pixel nitpicking.",
    "ALWAYS separate UI execution (hierarchy, affordances, density/restraint, coherence, states, platform fit) from product/domain critique (inherent domain complexity, novelty tax, paradigm mismatch).",
    "Do NOT guess contrast ratios or pixel sizes when the deterministic DOM audit already reports them; cite the audit directly.",
    useCodeExec
      ? "You have Python code execution available: crop and zoom into small controls, badges, or truncated text whenever visual detail is ambiguous."
      : "",
    "Apply the 'would a real user notice?' filter and return at most 5 focused issues.",
    "Return ONLY valid JSON matching the requested schema.",
    bundle.markdown ? `\n---\n\n${bundle.markdown}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const parts: PromptPart[] = [
    ...buildAnchorPrefix(bundle.anchorImages),
    { type: "text", text: `\n## Design to Critique\n\n${opts.briefText}` },
  ];
  if (opts.audit) parts.push({ type: "text", text: `\n${formatAuditForPrompt(opts.audit)}` });
  for (const m of opts.media) {
    parts.push({ type: "text", text: `[Candidate media: ${m.label}]` });
    parts.push(mediaToPromptPart(m, "high"));
  }

  const res = await opts.adapter.generate({
    model: opts.model,
    systemInstruction,
    parts,
    thinkingLevel: "high",
    codeExecution: useCodeExec,
    jsonSchema: useCodeExec ? undefined : CRITIQUE_SCHEMA,
    usageSink: opts.usageSink,
  });
  return { model: opts.model, ...extractJsonObject<Omit<CritiqueResult, "model">>(res.text) };
}

export interface PairwiseOptions {
  adapter: ModelAdapter;
  model: string;
  pack: ResolvedPack;
  briefText: string;
  mediaA: LoadedMedia[];
  mediaB: LoadedMedia[];
  auditA?: DomAuditSummary;
  auditB?: DomAuditSummary;
  query?: AnchorQuery;
  swapCheck?: boolean;
  includeAnchors?: boolean;
  focusUiExecutionOnly?: boolean;
  usageSink?: UsageStats;
}

export async function comparePairwise(opts: PairwiseOptions): Promise<PairwiseResult> {
  const bundle = buildPromptBundle(opts.pack, {
    query: opts.query,
    includeAnchors: opts.includeAnchors ?? true,
  });

  const scopeNote = opts.focusUiExecutionOnly
    ? "Judge strictly on UI execution quality (hierarchy, affordances, density/restraint, coherence, platform fit) against this pack. Do NOT penalize for inherent domain complexity or historical novelty."
    : "Judge which design is overall better to ship under this team's taste pack, weighing both UI execution (clarity, affordances, restraint, coherence, states, responsiveness) and real-user mental-model clarity.";

  const systemInstruction = [
    `You are comparing two design candidates (A and B) blind using the "${opts.pack.config.name}" Design Intelligence taste pack.`,
    scopeNote,
    "Ignore presentation order and minor cosmetic trivia a real user would never notice. Prefer decisive wins over ties unless genuinely indistinguishable.",
    "Return ONLY valid JSON matching the requested schema.",
    bundle.markdown ? `\n---\n\n${bundle.markdown}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  async function runSingle(order: "AB" | "BA") {
    const firstMedia = order === "AB" ? opts.mediaA : opts.mediaB;
    const secondMedia = order === "AB" ? opts.mediaB : opts.mediaA;
    const firstAudit = order === "AB" ? opts.auditA : opts.auditB;
    const secondAudit = order === "AB" ? opts.auditB : opts.auditA;

    const parts: PromptPart[] = [
      ...buildAnchorPrefix(bundle.anchorImages),
      { type: "text", text: `\n## Task / Context\n${opts.briefText}\n\n## Candidate A` },
    ];
    if (firstAudit) parts.push({ type: "text", text: formatAuditForPrompt(firstAudit) });
    for (const m of firstMedia) {
      parts.push({ type: "text", text: `[Candidate A — ${m.label}]` });
      parts.push(mediaToPromptPart(m, "high"));
    }
    parts.push({ type: "text", text: `\n## Candidate B` });
    if (secondAudit) parts.push({ type: "text", text: formatAuditForPrompt(secondAudit) });
    for (const m of secondMedia) {
      parts.push({ type: "text", text: `[Candidate B — ${m.label}]` });
      parts.push(mediaToPromptPart(m, "high"));
    }
    parts.push({ type: "text", text: "Compare Candidate A vs. Candidate B and output the JSON verdict." });

    const res = await opts.adapter.generate({
      model: opts.model,
      systemInstruction,
      parts,
      thinkingLevel: "high",
      jsonSchema: PAIRWISE_SCHEMA,
      usageSink: opts.usageSink,
    });
    const parsed = extractJsonObject<Omit<PairwiseResult, "model">>(res.text);
    const flip = (w: "A" | "B" | "tie"): "A" | "B" | "tie" =>
      order === "AB" ? w : w === "A" ? "B" : w === "B" ? "A" : "tie";
    return { order, raw: parsed, winnerInOriginalLabels: flip(parsed.winner) };
  }

  const pass1 = await runSingle("AB");
  if (!opts.swapCheck) {
    return {
      model: opts.model,
      ...pass1.raw,
      rawPasses: [{ order: "AB", winnerInOriginalLabels: pass1.winnerInOriginalLabels, summary: pass1.raw.summary }],
    };
  }

  const pass2 = await runSingle("BA");
  const consistent = pass1.winnerInOriginalLabels === pass2.winnerInOriginalLabels;
  const winner: "A" | "B" | "tie" = consistent
    ? pass1.winnerInOriginalLabels
    : pass1.winnerInOriginalLabels === "tie"
      ? pass2.winnerInOriginalLabels
      : pass2.winnerInOriginalLabels === "tie"
        ? pass1.winnerInOriginalLabels
        : "tie";

  return {
    model: opts.model,
    winner,
    confidence: consistent ? pass1.raw.confidence : "low",
    positionConsistent: consistent,
    summary: consistent
      ? pass1.raw.summary
      : `Position-swap disagreement (AB picked ${pass1.winnerInOriginalLabels}, BA picked ${pass2.winnerInOriginalLabels}). Pass 1: ${pass1.raw.summary}`,
    aStrengths: pass1.raw.aStrengths,
    bStrengths: pass1.raw.bStrengths,
    decisiveDifferences: pass1.raw.decisiveDifferences,
    rawPasses: [
      { order: "AB", winnerInOriginalLabels: pass1.winnerInOriginalLabels, summary: pass1.raw.summary },
      { order: "BA", winnerInOriginalLabels: pass2.winnerInOriginalLabels, summary: pass2.raw.summary },
    ],
  };
}
