import { formatAuditForPrompt } from "./dom-audit.js";
import { buildPromptBundle } from "./pack.js";
import { mediaToPromptPart, type ModelAdapter, type PromptPart } from "./providers/types.js";
import type {
  Brief,
  CritiqueResult,
  DomAuditSummary,
  LoadedMedia,
  ResolvedPack,
  ThinkingLevel,
  UsageStats,
} from "./types.js";
import { extractHtmlDocument } from "./utils.js";

export function formatBriefPrompt(brief: Brief): string {
  const vps = brief.viewports.map((v) => `${v.name} (${v.width}×${v.height})`).join(", ");
  return [
    `# ${brief.title}`,
    `**Task:** ${brief.task}`,
    `**Context:** ${brief.context}`,
    `**Target viewports:** ${vps}`,
    `**Requirements:**`,
    ...brief.requirements.map((r) => `- ${r}`),
    "",
    "## Output Contract",
    "- Return ONE complete, self-contained HTML5 document (`<!DOCTYPE html>`) with inline `<style>` and inline `<script>`.",
    "- Zero external CDN dependencies (use crisp system font stacks and inline SVG icons only) so it renders offline.",
    "- Make every interactive requirement genuinely work in client-side JS (validation, filters, dialogs, transitions, empty/loading states).",
    "- Respond with ONLY the HTML document (no commentary before or after).",
  ].join("\n");
}

export interface GenerateCandidateOptions {
  adapter: ModelAdapter;
  model: string;
  pack: ResolvedPack;
  brief: Brief;
  mode: "baseline" | "pack" | "candidate-rules";
  overrideRulesMarkdown?: string;
  includeAnchors?: boolean;
  includeFloor?: boolean;
  direction?: string;
  referenceImages?: LoadedMedia[];
  thinkingLevel?: ThinkingLevel;
  usageSink?: UsageStats;
}

export async function generateCandidateHtml(
  opts: GenerateCandidateOptions
): Promise<{ html: string; interactionId: string; model: string }> {
  const parts: PromptPart[] = [];
  let systemInstruction =
    "You are an expert product designer and frontend engineer. Build accessible, production-grade single-file HTML/CSS/JS interfaces. Output ONLY the HTML document.";

  if (opts.mode === "pack" || opts.mode === "candidate-rules") {
    const bundle = buildPromptBundle(opts.pack, {
      query: {
        platform: opts.brief.platform ?? (opts.brief.viewports[0]?.isMobile ? "mobile" : "desktop"),
        category: opts.brief.category,
        theme: opts.brief.theme,
        tags: opts.brief.tags,
        text: `${opts.brief.title} ${opts.brief.task} ${opts.brief.context}`,
      },
      includeAnchors: opts.includeAnchors ?? true,
      includeFloor: opts.includeFloor ?? true,
      overrideRulesMarkdown: opts.overrideRulesMarkdown,
    });

    if (bundle.markdown) {
      systemInstruction = [
        systemInstruction,
        `\nFollow the "${opts.pack.config.name}" Design Intelligence taste pack below strictly. It overrides generic UI defaults:\n`,
        bundle.markdown,
      ].join("\n");
    }

    if (bundle.anchorImages.length > 0) {
      parts.push({
        type: "text",
        text: "Visual calibration anchors (study their taste boundaries and failure modes; do NOT copy branding, colors, or copy verbatim):",
      });
      for (const img of bundle.anchorImages) {
        parts.push({ type: "text", text: `Anchor — ${img.label}` });
        parts.push(mediaToPromptPart(img, "low"));
      }
    }
  }

  if (opts.referenceImages && opts.referenceImages.length > 0) {
    parts.push({ type: "text", text: "Additional visual direction reference(s) for this screen:" });
    for (const img of opts.referenceImages) {
      parts.push({ type: "text", text: img.label });
      parts.push(mediaToPromptPart(img, "medium"));
    }
  }

  const directionBlock = opts.direction
    ? `\n\n## Creative Direction (for this variant)\n${opts.direction}\nCommit clearly to this direction while respecting every functional requirement.`
    : "";

  parts.push({ type: "text", text: `${formatBriefPrompt(opts.brief)}${directionBlock}` });

  const res = await opts.adapter.generate({
    model: opts.model,
    systemInstruction,
    parts,
    thinkingLevel: opts.thinkingLevel ?? "high",
    maxOutputTokens: 24576,
    usageSink: opts.usageSink,
  });

  return { html: extractHtmlDocument(res.text), interactionId: res.id, model: opts.model };
}

export async function reviseCandidateHtml(opts: {
  adapter: ModelAdapter;
  model: string;
  brief: Brief;
  previousHtml: string;
  previousInteractionId?: string;
  audit: DomAuditSummary;
  critique?: CritiqueResult;
  usageSink?: UsageStats;
}): Promise<{ html: string; interactionId: string; model: string }> {
  const issueLines = opts.critique
    ? opts.critique.issues.map(
        (i) => `- [${i.severity.toUpperCase()} / ${i.scope}] ${i.issue} -> Fix: ${i.suggestedFix}`
      )
    : [];

  const prompt = [
    `Revise your HTML/CSS/JS implementation for "${opts.brief.title}" to fix the real failures below while preserving what works.`,
    "",
    formatAuditForPrompt(opts.audit),
    opts.critique
      ? `\n## Critic Verdict (${opts.critique.uiExecutionVerdict})\n${opts.critique.gutRead}\n\n${opts.critique.uiExecutionSummary}\n\n### Issues to Fix\n${issueLines.join("\n")}`
      : "",
    opts.previousInteractionId ? "" : `\n## Previous HTML\n\`\`\`html\n${opts.previousHtml}\n\`\`\``,
    "\nReturn ONLY the complete revised self-contained HTML5 document (`<!DOCTYPE html>`).",
  ]
    .filter(Boolean)
    .join("\n");

  const res = await opts.adapter.generate({
    model: opts.model,
    previousInteractionId: opts.adapter.name === "gemini" ? opts.previousInteractionId : undefined,
    parts: [{ type: "text", text: prompt }],
    thinkingLevel: "high",
    maxOutputTokens: 24576,
    usageSink: opts.usageSink,
  });

  return { html: extractHtmlDocument(res.text), interactionId: res.id, model: opts.model };
}

export const DIVERGENT_DIRECTIONS = [
  "Editorial & warm: light warm neutral canvas, crisp hairline rules, strong typographic contrast, generous breathing room, restrained dark primary CTA.",
  "Structured utility: cool crisp neutral canvas, compact aligned layout, subtle borders, tight radii, high scannability.",
  "Calm dark mode: deep charcoal layered surfaces, soft low-contrast borders, high-legibility light text, single disciplined accent.",
  "Soft native feel: gentle surface elevation instead of heavy borders, rounded controls, calm light canvas, generous touch rhythm.",
];
