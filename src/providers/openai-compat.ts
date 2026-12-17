import type { DecisionEvalResult, DecisionQuestionResult, UsageStats } from "../types.js";
import { emptyUsage, extractJsonObject, mergeUsage } from "../utils.js";
import type {
  DecideRequest,
  GenerateRequest,
  GenerateResponse,
  ImageGenerateRequest,
  ImageGenerateResponse,
  ModelAdapter,
  PromptPart,
} from "./types.js";

function toOpenAiContent(parts: PromptPart[]) {
  const out: Array<
    | { type: "text"; text: string }
    | { type: "image_url"; image_url: { url: string; detail?: "low" | "high" | "auto" } }
  > = [];
  for (const p of parts) {
    if (p.type === "text") {
      out.push({ type: "text", text: p.text });
    } else if (p.type === "image") {
      out.push({
        type: "image_url",
        image_url: {
          url: `data:${p.mimeType};base64,${p.data}`,
          detail: p.resolution === "low" ? "low" : "high",
        },
      });
    } else {
      out.push({
        type: "text",
        text: "[Video attachment omitted: openai-compat provider does not ingest raw video; rely on the accompanying state screenshots.]",
      });
    }
  }
  return out;
}

export class OpenAiCompatAdapter implements ModelAdapter {
  readonly name = "openai-compat" as const;
  readonly supportsNativeVideo = false;
  readonly supportsNativeDecisions = false;
  readonly supportsImageGeneration = false;
  readonly supportsCodeExecution = false;

  private baseUrl(): string {
    return (process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
  }

  private headers(): Record<string, string> {
    const key = process.env.OPENAI_API_KEY?.trim();
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (key) h["Authorization"] = `Bearer ${key}`;
    return h;
  }

  async generate(req: GenerateRequest): Promise<GenerateResponse> {
    const messages: Array<{ role: string; content: unknown }> = [];
    if (req.systemInstruction) {
      messages.push({ role: "system", content: req.systemInstruction });
    }
    messages.push({ role: "user", content: toOpenAiContent(req.parts) });

    const body: Record<string, unknown> = {
      model: req.model,
      messages,
      max_tokens: req.maxOutputTokens ?? 12000,
    };
    if (req.temperature !== undefined) body["temperature"] = req.temperature;
    if (req.jsonSchema) {
      body["response_format"] = { type: "json_object" };
    }

    const res = await fetch(`${this.baseUrl()}/chat/completions`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as {
      id?: string;
      error?: { message?: string };
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    if (!res.ok) {
      throw new Error(`openai-compat HTTP ${res.status}: ${data.error?.message ?? JSON.stringify(data).slice(0, 240)}`);
    }
    const text = (data.choices?.[0]?.message?.content ?? "").trim();
    if (!text) throw new Error(`openai-compat (${req.model}) returned empty content.`);

    const usage: UsageStats = {
      ...emptyUsage(),
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
      calls: 1,
    };
    if (req.usageSink) mergeUsage(req.usageSink, usage);
    return { id: data.id ?? `oai-${Date.now()}`, text, usage };
  }

  async decide(req: DecideRequest): Promise<DecisionEvalResult> {
    const threshold = req.rubric.low_confidence_threshold ?? 0.65;
    const selectedIds = req.questionIds ?? Object.keys(req.rubric.questions);
    const specLines = selectedIds.map((id) => {
      const q = req.rubric.questions[id]!;
      if (q.type === "noul") return `- "${id}" (boolean): ${q.instructions}`;
      if (q.type === "choice") return `- "${id}" (one of ${Object.keys(q.options).join("|")}): ${q.instructions}`;
      return `- "${id}" (one of ${Object.keys(q.levels).join("|")}): ${q.instructions}`;
    });

    const parts: PromptPart[] = [
      {
        type: "text",
        text: `${req.contextText}\n\nScore each rubric key below. Return ONLY valid JSON: { "answers": { "<id>": { "value": boolean|string, "confidence": 0..1 } } }.\n\n${specLines.join("\n")}`,
      },
    ];
    for (const m of req.media) {
      if (m.mimeType.startsWith("image/")) {
        parts.push({ type: "text", text: `[Image: ${m.label}]` });
        parts.push({ type: "image", data: m.base64, mimeType: m.mimeType, resolution: "high" });
      }
    }

    const gen = await this.generate({
      model: req.model,
      systemInstruction: "You are a strict design rubric evaluator. Output ONLY valid JSON.",
      parts,
      maxOutputTokens: 2048,
      jsonSchema: { type: "object" },
      usageSink: req.usageSink,
    });

    const parsed = extractJsonObject<{
      answers?: Record<string, { value: boolean | string | number | null; confidence?: number }>;
    }>(gen.text);

    const answers: Record<string, DecisionQuestionResult> = {};
    let passCount = 0;
    let failCount = 0;
    let lowConfidenceCount = 0;
    for (const id of selectedIds) {
      const q = req.rubric.questions[id]!;
      const raw = parsed.answers?.[id];
      const conf = typeof raw?.confidence === "number" ? raw.confidence : 0.6;
      const lowConf = conf < threshold;
      answers[id] = {
        id,
        group: q.group,
        type: q.type,
        value: raw?.value ?? null,
        confidence: Math.round(conf * 1000) / 1000,
        lowConfidence: lowConf,
      };
      if (q.type === "noul" && q.group === "ui_execution") {
        if (raw?.value === true) passCount++;
        else if (raw?.value === false) failCount++;
      } else if (q.type === "choice") {
        if (raw?.value === "pass") passCount++;
        else if (raw?.value === "fail") failCount++;
      }
      if (lowConf) lowConfidenceCount++;
    }

    return {
      model: req.model,
      provider: "openai-compat",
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

  async generateImage(_req: ImageGenerateRequest): Promise<ImageGenerateResponse> {
    throw new Error(
      "Image sketching/editing is currently supported on the Gemini provider (gemini-nano-banana-2.1). Set provider to 'gemini' or run `di sketch` with GEMINI_API_KEY."
    );
  }
}
