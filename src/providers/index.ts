import type { ProviderName } from "../types.js";
import { GeminiAdapter } from "./gemini.js";
import { OpenAiCompatAdapter } from "./openai-compat.js";
import type { ModelAdapter } from "./types.js";

const cache = new Map<ProviderName, ModelAdapter>();

export function getAdapter(provider: ProviderName): ModelAdapter {
  let inst = cache.get(provider);
  if (!inst) {
    inst = provider === "openai-compat" ? new OpenAiCompatAdapter() : new GeminiAdapter();
    cache.set(provider, inst);
  }
  return inst;
}

export * from "./types.js";
