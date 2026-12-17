import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import type { LoadedMedia, UsageStats } from "./types.js";

export function mimeTypeForPath(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webm") return "video/webm";
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".mp3") return "audio/mpeg";
  if (ext === ".wav") return "audio/wav";
  return "application/octet-stream";
}

export function isImageFile(filePath: string): boolean {
  return /\.(png|jpe?g|webp|gif)$/i.test(filePath);
}

export function loadMediaFile(filePath: string, label?: string, baseDir?: string): LoadedMedia {
  const abs = baseDir ? resolve(baseDir, filePath) : resolve(filePath);
  if (!existsSync(abs)) {
    throw new Error(`Media file not found: ${abs}`);
  }
  const buf = readFileSync(abs);
  return {
    label: label ?? filePath,
    path: filePath,
    mimeType: mimeTypeForPath(abs),
    base64: buf.toString("base64"),
  };
}

export function makeRunId(prefix: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `${stamp}-${sanitizeSlug(prefix)}`;
}

export function sanitizeSlug(input: string, fallback = "item"): string {
  const s = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return s || fallback;
}

export function sanitizeReviewer(input: string): string {
  const s = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s || "anonymous";
}

export function detectDefaultReviewer(cwd = process.cwd()): string {
  const env = process.env.DI_REVIEWER?.trim();
  if (env) return sanitizeReviewer(env);
  try {
    const email = execFileSync("git", ["-C", cwd, "config", "user.email"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (email) return sanitizeReviewer(email.split("@")[0] ?? email);
  } catch {
    // ignore
  }
  try {
    const name = execFileSync("git", ["-C", cwd, "config", "user.name"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (name) return sanitizeReviewer(name);
  } catch {
    // ignore
  }
  return "reviewer";
}

export function parseFlag(args: string[], name: string): string | undefined {
  const long = `--${name}`;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === long) return args[i + 1];
    if (a.startsWith(`${long}=`)) return a.slice(long.length + 1);
  }
  return undefined;
}

export function parseFlags(args: string[], name: string): string[] {
  const long = `--${name}`;
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === long && args[i + 1] !== undefined) {
      out.push(args[i + 1]!);
      i++;
    } else if (a.startsWith(`${long}=`)) {
      out.push(a.slice(long.length + 1));
    }
  }
  return out;
}

export function hasFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

export function positionalArgs(args: string[], valueFlags: string[]): string[] {
  const out: string[] = [];
  const takesValue = new Set(valueFlags.map((f) => `--${f}`));
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.includes("=") && takesValue.has(a.slice(0, a.indexOf("=")))) continue;
    if (takesValue.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("--")) continue;
    out.push(a);
  }
  return out;
}

export function extractJsonObject<T>(raw: string): T {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    let candidate = trimmed;
    if (/^```(?:json)?\s*\r?\n/i.test(candidate)) {
      candidate = candidate.replace(/^```(?:json)?\s*\r?\n/i, "").replace(/\r?\n```\s*$/, "").trim();
      try {
        return JSON.parse(candidate) as T;
      } catch {
        // fall through to brace scan
      }
    }
    const first = candidate.indexOf("{");
    const last = candidate.lastIndexOf("}");
    if (first !== -1 && last > first) {
      return JSON.parse(candidate.slice(first, last + 1)) as T;
    }
    throw new Error(`Failed to parse JSON from model output: ${trimmed.slice(0, 240)}`);
  }
}

export function extractHtmlDocument(raw: string): string {
  let candidate = raw.trim();
  // Only strip an outer markdown code fence anchored at the very start/end.
  // Never run a non-greedy /```[\s\S]*?```/ across the body: inline JS (such as a
  // markdown code-block parser inside a chat app) routinely contains triple backticks.
  if (/^```(?:html)?\s*\r?\n/i.test(candidate)) {
    candidate = candidate.replace(/^```(?:html)?\s*\r?\n/i, "");
    const endFence = candidate.search(/\r?\n```\s*$/);
    if (endFence !== -1) candidate = candidate.slice(0, endFence);
    else if (candidate.endsWith("```")) candidate = candidate.slice(0, -3);
    candidate = candidate.trim();
  }

  const sliceToLastHtmlClose = (text: string, startIdx: number): string => {
    const rest = text.slice(startIdx);
    const closes = Array.from(rest.matchAll(/<\/html\s*>/gi));
    const lastClose = closes.at(-1);
    if (lastClose && lastClose.index !== undefined) {
      return rest.slice(0, lastClose.index + lastClose[0].length).trim();
    }
    return rest.replace(/\r?\n```\s*$/, "").trim();
  };

  const doctypeIdx = candidate.search(/<!doctype\s+html/i);
  if (doctypeIdx !== -1) return sliceToLastHtmlClose(candidate, doctypeIdx);

  const htmlIdx = candidate.search(/<html[\s>]/i);
  if (htmlIdx !== -1) return `<!DOCTYPE html>\n${sliceToLastHtmlClose(candidate, htmlIdx)}`;

  return `<!DOCTYPE html>\n<html lang="en">\n<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Design Candidate</title></head>\n<body>\n${candidate}\n</body>\n</html>`;
}

// Approximate list prices (USD per 1M tokens) used solely for advisory budget reporting.
const RATES_PER_MILLION: Record<string, { in: number; out: number }> = {
  "gemini-4-carbon": { in: 4.0, out: 20.0 },
  "gemini-4-neon": { in: 3.0, out: 15.0 },
  "gemini-4-hydrogen": { in: 1.5, out: 7.5 },
  "gemini-decision-2": { in: 0.1, out: 0.0 },
  "gemini-decision-1": { in: 0.1, out: 0.0 },
  "gemini-3-flash-preview": { in: 0.15, out: 0.6 },
  "gemini-3.5-flash": { in: 0.3, out: 2.5 },
  "gemini-3.5-flash-lite": { in: 0.1, out: 0.4 },
};

export function emptyUsage(): UsageStats {
  return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, thinkingTokens: 0, estimatedCostUsd: 0, calls: 0 };
}

export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const rate = RATES_PER_MILLION[model] ?? { in: 0, out: 0 };
  return (inputTokens / 1_000_000) * rate.in + (outputTokens / 1_000_000) * rate.out;
}

export function mergeUsage(target: UsageStats, delta: Partial<UsageStats>): UsageStats {
  target.inputTokens += delta.inputTokens ?? 0;
  target.outputTokens += delta.outputTokens ?? 0;
  target.cachedTokens = (target.cachedTokens ?? 0) + (delta.cachedTokens ?? 0);
  target.thinkingTokens = (target.thinkingTokens ?? 0) + (delta.thinkingTokens ?? 0);
  target.estimatedCostUsd = Math.round((target.estimatedCostUsd + (delta.estimatedCostUsd ?? 0)) * 1_000_000) / 1_000_000;
  target.calls += delta.calls ?? 0;
  return target;
}

export function loadIgnorePatterns(packDir: string): RegExp[] {
  const p = resolve(packDir, ".diignore");
  if (!existsSync(p)) return [];
  const patterns: RegExp[] = [];
  for (const raw of readFileSync(p, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const escaped = line
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, "§§")
      .replace(/\*/g, "[^/]*")
      .replace(/§§/g, ".*");
    patterns.push(new RegExp(`(^|/)${escaped}(/|$)`));
  }
  return patterns;
}

export function isIgnoredPath(relPath: string, patterns: RegExp[]): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  return patterns.some((re) => re.test(normalized));
}

export function isQuotaZeroError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /limit:\s*0\b/i.test(msg) || /0 input tokens per minute/i.test(msg);
}

export async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const concurrency = Math.max(1, Math.min(limit, items.length || 1));
  let next = 0;
  async function runner() {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx]!, idx);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => runner()));
  return results;
}
