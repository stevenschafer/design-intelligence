import { config as loadDotenv } from "dotenv";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ModelProfileName, ModelSet, PackConfig, ProviderName } from "./types.js";

function findPackageRoot(start: string): string {
  let cur = resolve(start);
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(cur, "skill-template")) && existsSync(join(cur, "packs"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return resolve(start, "..");
}

export const PACKAGE_ROOT = findPackageRoot(import.meta.dirname);
export const STARTER_PACK_DIR = join(PACKAGE_ROOT, "packs/starter");
export const SKILL_TEMPLATE_DIR = join(PACKAGE_ROOT, "skill-template");
export const BUILTIN_BRIEFS_DIR = join(PACKAGE_ROOT, "briefs");
export const UI_DIR = join(PACKAGE_ROOT, "ui");

let envLoadedFor = "";

export function loadEnvironment(cwd = process.cwd()): void {
  const abs = resolve(cwd);
  if (envLoadedFor === abs) return;
  envLoadedFor = abs;
  loadDotenv({ path: join(abs, ".env"), quiet: true });
  loadDotenv({ path: join(abs, ".env.local"), override: true, quiet: true });
  if (abs !== PACKAGE_ROOT) {
    loadDotenv({ path: join(PACKAGE_ROOT, ".env"), quiet: true });
  }
}

export function resolvePackDir(explicit?: string, cwd = process.cwd()): string {
  if (explicit?.trim()) {
    const abs = resolve(cwd, explicit.trim());
    if (!existsSync(abs)) {
      throw new Error(`Taste pack directory not found: ${abs}`);
    }
    return abs;
  }
  const envPack = process.env.DI_PACK?.trim();
  if (envPack) {
    const abs = resolve(cwd, envPack);
    if (existsSync(abs)) return abs;
  }
  // Walk up from cwd looking for `.design-intelligence/pack.json`
  let cur = resolve(cwd);
  for (let i = 0; i < 8; i++) {
    const candidate = join(cur, ".design-intelligence");
    if (existsSync(join(candidate, "pack.json"))) return candidate;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return STARTER_PACK_DIR;
}

export const GEMINI_PROFILES: Record<ModelProfileName, ModelSet> = {
  free: {
    designer: "gemini-3-flash-preview",
    critic: "gemini-3-flash-preview",
    fast: "gemini-3.5-flash-lite",
    decision: "gemini-decision-2",
    image: "gemini-nano-banana-2.1",
  },
  balanced: {
    designer: "gemini-4-hydrogen",
    critic: "gemini-4-neon",
    fast: "gemini-4-hydrogen",
    decision: "gemini-decision-2",
    image: "gemini-nano-banana-2.1",
  },
  frontier: {
    designer: "gemini-4-neon",
    critic: "gemini-4-carbon",
    fast: "gemini-4-hydrogen",
    decision: "gemini-decision-2",
    image: "gemini-nano-banana-2.1",
  },
};

export const OPENAI_COMPAT_DEFAULTS: ModelSet = {
  designer: process.env.OPENAI_MODEL_DESIGNER?.trim() || "gpt-5",
  critic: process.env.OPENAI_MODEL_CRITIC?.trim() || "gpt-5",
  fast: process.env.OPENAI_MODEL_FAST?.trim() || "gpt-5-mini",
  decision: process.env.OPENAI_MODEL_FAST?.trim() || "gpt-5-mini",
  image: "",
};

export function resolveProvider(pack?: PackConfig, explicit?: string): ProviderName {
  const raw = (explicit ?? process.env.DI_PROVIDER ?? pack?.provider ?? "gemini").trim().toLowerCase();
  if (raw === "openai" || raw === "openai-compat" || raw === "ollama" || raw === "openrouter") {
    return "openai-compat";
  }
  return "gemini";
}

export function resolveProfile(pack?: PackConfig, explicit?: string): ModelProfileName {
  const raw = (explicit ?? process.env.DI_PROFILE ?? pack?.profile ?? "balanced").trim().toLowerCase();
  if (raw === "free" || raw === "balanced" || raw === "frontier") return raw;
  return "balanced";
}

export function resolveModels(
  provider: ProviderName,
  profile: ModelProfileName,
  packOverrides?: Partial<ModelSet>,
  cliOverrides?: Partial<ModelSet>
): ModelSet {
  const base =
    provider === "openai-compat"
      ? {
          designer: process.env.OPENAI_MODEL_DESIGNER?.trim() || OPENAI_COMPAT_DEFAULTS.designer,
          critic: process.env.OPENAI_MODEL_CRITIC?.trim() || OPENAI_COMPAT_DEFAULTS.critic,
          fast: process.env.OPENAI_MODEL_FAST?.trim() || OPENAI_COMPAT_DEFAULTS.fast,
          decision: process.env.OPENAI_MODEL_FAST?.trim() || OPENAI_COMPAT_DEFAULTS.decision,
          image: "",
        }
      : { ...GEMINI_PROFILES[profile] };

  return {
    designer: cliOverrides?.designer || process.env.DI_MODEL_DESIGNER?.trim() || packOverrides?.designer || base.designer,
    critic: cliOverrides?.critic || process.env.DI_MODEL_CRITIC?.trim() || packOverrides?.critic || base.critic,
    fast: cliOverrides?.fast || process.env.DI_MODEL_FAST?.trim() || packOverrides?.fast || base.fast,
    decision: cliOverrides?.decision || process.env.DI_MODEL_DECISION?.trim() || packOverrides?.decision || base.decision,
    image: cliOverrides?.image || process.env.DI_MODEL_IMAGE?.trim() || packOverrides?.image || base.image,
  };
}

export function hasProviderCredentials(provider: ProviderName): boolean {
  if (provider === "openai-compat") {
    // Local Ollama/vLLM may not require an API key when OPENAI_BASE_URL points at localhost.
    const base = process.env.OPENAI_BASE_URL?.trim() ?? "";
    if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(base)) return true;
    return Boolean(process.env.OPENAI_API_KEY?.trim());
  }
  if (process.env.GOOGLE_GENAI_USE_VERTEXAI === "true" && process.env.GOOGLE_CLOUD_PROJECT?.trim()) {
    return true;
  }
  return Boolean(process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim());
}
