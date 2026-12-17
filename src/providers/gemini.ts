import { GoogleGenAI } from "@google/genai";
import type { DecisionEvalResult, DecisionQuestionResult, UsageStats } from "../types.js";
import { emptyUsage, estimateCostUsd, isQuotaZeroError, mergeUsage } from "../utils.js";
import type {
  DecideRequest,
  GenerateRequest,
  GenerateResponse,
  ImageGenerateRequest,
  ImageGenerateResponse,
  ModelAdapter,
  PromptPart,
} from "./types.js";

function toGeminiPart(part: PromptPart) {
  if (part.type === "text") return { type: "text" as const, text: part.text };
  if (part.type === "video") {
    return {
      type: "video" as const,
      data: part.data,
      mime_type: part.mimeType,
      resolution: part.resolution,
    };
  }
  return {
    type: "image" as const,
    data: part.data,
    mime_type: part.mimeType,
    resolution: part.resolution,
  };
}

function readUsage(
  model: string,
  raw?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    total_cached_tokens?: number;
    total_thought_tokens?: number;
  }
): UsageStats {
  const inputTokens = raw?.total_input_tokens ?? 0;
  const outputTokens = raw?.total_output_tokens ?? 0;
  const thinkingTokens = raw?.total_thought_tokens ?? 0;
  const cachedTokens = raw?.total_cached_tokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    cachedTokens,
    thinkingTokens,
    estimatedCostUsd: Math.round(estimateCostUsd(model, inputTokens, outputTokens) * 1_000_000) / 1_000_000,
    calls: 1,
  };
}

function buildClient(apiVersion?: "v1beta"): GoogleGenAI {
  if (process.env.GOOGLE_GENAI_USE_VERTEXAI === "true") {
    const project = process.env.GOOGLE_CLOUD_PROJECT?.trim();
    const location = process.env.GOOGLE_CLOUD_LOCATION?.trim() || "global";
    if (!project) {
      throw new Error("GOOGLE_GENAI_USE_VERTEXAI=true requires GOOGLE_CLOUD_PROJECT to be set.");
    }
    return new GoogleGenAI({ vertexai: true, project, location, apiVersion });
  }
  const apiKey = process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "Missing GEMINI_API_KEY. Set GEMINI_API_KEY in .env (or set GOOGLE_GENAI_USE_VERTEXAI=true with GOOGLE_CLOUD_PROJECT, or DI_PROVIDER=openai-compat)."
    );
  }
  return new GoogleGenAI(
    apiVersion ? { apiKey, httpOptions: { apiVersion } } : { apiKey }
  );
}

async function withFailFastRetry<T>(fn: () => Promise<T>, label: string): Promise<T> {
  const delays = [1500, 4000];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (isQuotaZeroError(err)) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `${label}: ${msg}\nTip: Use --profile free (gemini-3-flash-preview + gemini-decision-2) or enable billing on your Gemini API project.`
        );
      }
      const status = (err as { status?: number; statusCode?: number })?.status ??
        (err as { statusCode?: number })?.statusCode;
      const retryable = status === 503 || status === 429 || status === 500 || status === 502 || status === 504;
      if (!retryable || attempt === delays.length) throw err;
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
  }
  throw lastErr;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export class GeminiAdapter implements ModelAdapter {
  readonly name = "gemini" as const;
  readonly supportsNativeVideo = true;
  readonly supportsNativeDecisions = true;
  readonly supportsImageGeneration = true;
  readonly supportsCodeExecution = true;

  private client: GoogleGenAI | null = null;
  private betaClient: GoogleGenAI | null = null;

  private getClient(beta: boolean): GoogleGenAI {
    if (beta) {
      if (!this.betaClient) this.betaClient = buildClient("v1beta");
      return this.betaClient;
    }
    if (!this.client) this.client = buildClient();
    return this.client;
  }

  async generate(req: GenerateRequest): Promise<GenerateResponse> {
    const useBeta =
      Boolean(req.jsonSchema) ||
      Boolean(req.codeExecution) ||
      Boolean(req.googleSearch) ||
      req.model.includes("preview") ||
      req.model.startsWith("gemini-3");
    const ai = this.getClient(useBeta);

    const tools: Array<{ type: "code_execution" } | { type: "google_search" }> = [];
    if (req.codeExecution) tools.push({ type: "code_execution" });
    if (req.googleSearch) tools.push({ type: "google_search" });

    // gemini-4-carbon supports up to "high"; clamp safely.
    const thinkingLevel =
      req.model === "gemini-4-carbon" && req.thinkingLevel === "xhigh"
        ? "high"
        : req.thinkingLevel;

    const interaction = await withFailFastRetry(
      () =>
        ai.interactions.create(
          {
            model: req.model,
            system_instruction: req.systemInstruction,
            input: req.parts.map(toGeminiPart),
            previous_interaction_id: req.previousInteractionId,
            tools: tools.length > 0 ? tools : undefined,
            response_format: req.jsonSchema,
            response_mime_type: req.jsonSchema ? "application/json" : undefined,
            generation_config: {
              thinking_level: thinkingLevel,
              max_output_tokens: req.maxOutputTokens ?? 16384,
              temperature: req.temperature,
            },
          },
          { retries: { strategy: "none" } }
        ),
      req.model
    );

    const text = (interaction.output_text ?? "").trim();
    if (!text) {
      throw new Error(
        `Interaction ${interaction.id} (${req.model}) returned empty output_text (status=${interaction.status}).`
      );
    }
    const usage = readUsage(req.model, interaction.usage);
    if (req.usageSink) mergeUsage(req.usageSink, usage);
    return { id: interaction.id, text, usage };
  }

  async decide(req: DecideRequest): Promise<DecisionEvalResult> {
    const ai = this.getClient(true);
    const threshold = req.rubric.low_confidence_threshold ?? 0.65;
    const selectedIds = req.questionIds ?? Object.keys(req.rubric.questions);

    const inputParts: PromptPart[] = [{ type: "text", text: req.contextText }];
    for (const m of req.media) {
      inputParts.push({ type: "text", text: `[Media: ${m.label}]` });
      inputParts.push(
        m.mimeType.startsWith("video/")
          ? { type: "video", data: m.base64, mimeType: m.mimeType, resolution: "medium" }
          : { type: "image", data: m.base64, mimeType: m.mimeType, resolution: "high" }
      );
    }

    const questions: Record<
      string,
      | { type: "noul"; instructions: string; criteria?: { true_description?: string; false_description?: string } }
      | { type: "choice"; instructions: string; criteria: Record<string, string> }
      | { type: "score"; instructions: string; criteria: string[] }
    > = {};
    const scoreLevelKeys = new Map<string, string[]>();

    for (const id of selectedIds) {
      const q = req.rubric.questions[id];
      if (!q) continue;
      if (q.type === "noul") {
        questions[id] = {
          type: "noul",
          instructions: q.instructions,
          criteria:
            q.true_description || q.false_description
              ? { true_description: q.true_description, false_description: q.false_description }
              : undefined,
        };
      } else if (q.type === "choice") {
        questions[id] = { type: "choice", instructions: q.instructions, criteria: q.options };
      } else {
        const keys = Object.keys(q.levels);
        scoreLevelKeys.set(id, keys);
        questions[id] = {
          type: "score",
          instructions: q.instructions,
          criteria: keys.map((k) => `${k}: ${q.levels[k]}`),
        };
      }
    }

    const res = await withFailFastRetry(
      () =>
        ai.decisions.create(
          {
            api_version: "v1beta",
            model: req.model,
            input: inputParts.map(toGeminiPart),
            questions,
          },
          { retries: { strategy: "none" } }
        ),
      req.model
    );

    const usage = readUsage(req.model, res.usage);
    if (req.usageSink) mergeUsage(req.usageSink, usage);

    const answers: Record<string, DecisionQuestionResult> = {};
    let passCount = 0;
    let failCount = 0;
    let lowConfidenceCount = 0;

    for (const id of Object.keys(questions)) {
      const q = req.rubric.questions[id]!;
      const raw = res.answers?.[id];
      if (!raw) {
        answers[id] = { id, group: q.group, type: q.type, value: null, confidence: null, lowConfidence: true };
        lowConfidenceCount++;
        continue;
      }
      if (raw.type === "noul") {
        const val = raw.noul >= 0.5;
        const lowConf = raw.confidence < threshold;
        answers[id] = {
          id,
          group: q.group,
          type: "noul",
          value: val,
          confidence: round3(raw.confidence),
          probabilityTrue: round3(raw.noul),
          lowConfidence: lowConf,
        };
        if (q.group === "ui_execution") {
          if (val) passCount++;
          else failCount++;
        }
        if (lowConf) lowConfidenceCount++;
      } else if (raw.type === "choice") {
        const lowConf = raw.confidence < threshold;
        answers[id] = {
          id,
          group: q.group,
          type: "choice",
          value: raw.choice,
          confidence: round3(raw.confidence),
          probabilities: raw.probabilities,
          lowConfidence: lowConf,
        };
        if (raw.choice === "pass") passCount++;
        else if (raw.choice === "fail") failCount++;
        if (lowConf) lowConfidenceCount++;
      } else {
        const keys = scoreLevelKeys.get(id) ?? [];
        const topEntry = Object.entries(raw.probabilities ?? {}).sort((a, b) => b[1] - a[1])[0];
        let resolved: string | number = raw.score;
        if (topEntry && keys.length > 0) {
          const legendText = raw.legend?.[topEntry[0]] ?? topEntry[0];
          const matched = keys.find((k) => legendText.toLowerCase().startsWith(k.toLowerCase()));
          resolved = matched ?? keys[Math.max(0, Math.min(keys.length - 1, Math.round(raw.score)))] ?? legendText;
        }
        const lowConf = raw.confidence < threshold;
        answers[id] = {
          id,
          group: q.group,
          type: "score",
          value: resolved,
          confidence: round3(raw.confidence),
          probabilities: raw.probabilities,
          lowConfidence: lowConf,
        };
        if (lowConf) lowConfidenceCount++;
      }
    }

    return {
      model: req.model,
      provider: "gemini",
      lowConfidenceThreshold: threshold,
      needsHumanReview: lowConfidenceCount > 0 || failCount >= 2,
      passCount,
      failCount,
      lowConfidenceCount,
      uiExecutionTier: typeof answers["ui_execution_tier"]?.value === "string" ? String(answers["ui_execution_tier"]!.value) : null,
      productDomainTier: typeof answers["product_domain_tier"]?.value === "string" ? String(answers["product_domain_tier"]!.value) : null,
      answers,
    };
  }

  async generateImage(req: ImageGenerateRequest): Promise<ImageGenerateResponse> {
    const ai = this.getClient(true);
    const interaction = await withFailFastRetry(
      () =>
        ai.interactions.create(
          {
            model: req.model,
            input: req.parts.map(toGeminiPart),
            response_modalities: ["image"],
            generation_config: {
              image_config: {
                aspect_ratio: req.aspectRatio ?? "16:9",
                image_size: req.imageSize ?? "1K",
              },
            },
          },
          { retries: { strategy: "none" } }
        ),
      req.model
    );
    const out = interaction.output_image;
    if (!out?.data) {
      throw new Error(`Image model ${req.model} returned no inline output_image.`);
    }
    const usage = readUsage(req.model, interaction.usage) ?? emptyUsage();
    if (req.usageSink) mergeUsage(req.usageSink, usage);
    return { base64: out.data, mimeType: out.mime_type ?? "image/png", usage };
  }
}
