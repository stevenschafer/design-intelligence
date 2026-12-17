import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { packArtifactDir } from "./pack.js";
import { mediaToPromptPart, type ImageGenerateRequest, type ModelAdapter, type PromptPart } from "./providers/types.js";
import type { ResolvedPack, UsageStats } from "./types.js";
import { loadMediaFile, makeRunId } from "./utils.js";

export async function generateSketches(opts: {
  pack: ResolvedPack;
  adapter: ModelAdapter;
  model: string;
  prompt: string;
  count?: number;
  aspectRatio?: ImageGenerateRequest["aspectRatio"];
  imageSize?: ImageGenerateRequest["imageSize"];
  editImagePath?: string;
  referencePaths?: string[];
  includeGoodAnchors?: boolean;
  usageSink?: UsageStats;
}): Promise<string[]> {
  const count = Math.max(1, Math.min(4, opts.count ?? 2));
  const outDir = join(packArtifactDir(opts.pack.rootDir, "sketches"), makeRunId("sketch"));
  mkdirSync(outDir, { recursive: true });

  const refs: PromptPart[] = [];
  if (opts.editImagePath) {
    refs.push({ type: "text", text: "Edit this UI screenshot while preserving its core layout unless instructed:" });
    refs.push(mediaToPromptPart(loadMediaFile(opts.editImagePath, "Base image"), "high"));
  }
  for (const rp of (opts.referencePaths ?? []).slice(0, 10)) {
    refs.push({ type: "text", text: `Style/restraint reference (${rp}) — do NOT copy branding or copy verbatim:` });
    refs.push(mediaToPromptPart(loadMediaFile(rp), "medium"));
  }
  if (opts.includeGoodAnchors) {
    const goods = opts.pack.anchors.filter((a) => a.sentiment === "good").slice(0, 4);
    for (const a of goods) {
      const img = a.resolvedImagePath ?? resolve(opts.pack.rootDir, a.image);
      refs.push({ type: "text", text: `Taste reference (${a.name}, ${a.ui_execution_summary}) — do not copy branding:` });
      refs.push(mediaToPromptPart(loadMediaFile(img), "low"));
    }
  }

  const saved: string[] = [];
  for (let i = 0; i < count; i++) {
    const note =
      count > 1 && !opts.editImagePath
        ? `\nExplore distinct visual direction #${i + 1} of ${count} — realistic UI, legible typography, zero watermarks.`
        : "\nProduce a crisp, realistic UI mockup with legible typography and zero watermarks.";
    const res = await opts.adapter.generateImage({
      model: opts.model,
      parts: [...refs, { type: "text", text: `${opts.prompt}${note}` }],
      aspectRatio: opts.aspectRatio ?? "16:9",
      imageSize: opts.imageSize ?? "1K",
      usageSink: opts.usageSink,
    });
    const ext = res.mimeType.includes("jpeg") ? "jpg" : "png";
    const fileAbs = join(outDir, `sketch-${i + 1}.${ext}`);
    writeFileSync(fileAbs, Buffer.from(res.base64, "base64"));
    saved.push(fileAbs);
  }
  return saved;
}
