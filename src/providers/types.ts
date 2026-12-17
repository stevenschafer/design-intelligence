import type {
  DecisionEvalResult,
  LoadedMedia,
  ProviderName,
  RubricFile,
  ThinkingLevel,
  UsageStats,
} from "../types.js";

export type PromptPart =
  | { type: "text"; text: string }
  | {
      type: "image";
      data: string;
      mimeType: string;
      resolution?: "low" | "medium" | "high" | "ultra_high";
    }
  | {
      type: "video";
      data: string;
      mimeType: string;
      resolution?: "low" | "medium" | "high";
    };

export function mediaToPromptPart(
  media: LoadedMedia,
  resolution: "low" | "medium" | "high" = "high"
): PromptPart {
  if (media.mimeType.startsWith("video/")) {
    return {
      type: "video",
      data: media.base64,
      mimeType: media.mimeType,
      resolution: resolution === "high" ? "medium" : resolution,
    };
  }
  return {
    type: "image",
    data: media.base64,
    mimeType: media.mimeType,
    resolution,
  };
}

export interface GenerateRequest {
  model: string;
  systemInstruction?: string;
  parts: PromptPart[];
  thinkingLevel?: ThinkingLevel;
  maxOutputTokens?: number;
  temperature?: number;
  jsonSchema?: Record<string, unknown>;
  previousInteractionId?: string;
  codeExecution?: boolean;
  googleSearch?: boolean;
  usageSink?: UsageStats;
}

export interface GenerateResponse {
  id: string;
  text: string;
  usage: UsageStats;
}

export interface DecideRequest {
  model: string;
  contextText: string;
  media: LoadedMedia[];
  rubric: RubricFile;
  questionIds?: string[];
  usageSink?: UsageStats;
}

export interface ImageGenerateRequest {
  model: string;
  parts: PromptPart[];
  aspectRatio?: "1:1" | "2:3" | "3:2" | "3:4" | "4:3" | "9:16" | "16:9" | "21:9";
  imageSize?: "1K" | "2K" | "4K";
  usageSink?: UsageStats;
}

export interface ImageGenerateResponse {
  base64: string;
  mimeType: string;
  usage: UsageStats;
}

export interface ModelAdapter {
  readonly name: ProviderName;
  readonly supportsNativeVideo: boolean;
  readonly supportsNativeDecisions: boolean;
  readonly supportsImageGeneration: boolean;
  readonly supportsCodeExecution: boolean;
  generate(req: GenerateRequest): Promise<GenerateResponse>;
  decide(req: DecideRequest): Promise<DecisionEvalResult>;
  generateImage(req: ImageGenerateRequest): Promise<ImageGenerateResponse>;
}
