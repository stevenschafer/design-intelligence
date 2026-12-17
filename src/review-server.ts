import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import {
  hasProviderCredentials,
  resolveModels,
  STARTER_PACK_DIR,
  UI_DIR,
} from "./config.js";
import { exportStaticBundle } from "./export-bundle.js";
import { harvestTaste } from "./harvest.js";
import { applyProposal, rejectProposal, runLearn } from "./learn.js";
import {
  computePairTeamSummary,
  countUnprocessedSignals,
  listProposals,
  loadPack,
  packArtifactDir,
  readVotes,
  writeVote,
} from "./pack.js";
import { getAdapter } from "./providers/index.js";
import { runSeed } from "./seed.js";
import type {
  BenchmarkManifest,
  CandidateArtifact,
  ModelProfileName,
  PairTeamSummary,
  ProviderName,
  VoteRecord,
} from "./types.js";
import {
  detectDefaultReviewer,
  isImageFile,
  makeRunId,
  sanitizeReviewer,
  sanitizeSlug,
} from "./utils.js";

export interface ReviewServerOptions {
  packDir: string;
  provider: ProviderName;
  profile: ModelProfileName;
  port?: number;
  runHint?: string;
  cwd?: string;
}

const MAX_JSON_BYTES = 22 * 1024 * 1024; // allows ~15 MB base64-encoded PNG/WebP upload
const MAX_VIDEO_BYTES = 45 * 1024 * 1024;
const ALLOWED_UPLOAD_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

function contentTypeFor(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".html" || ext === ".htm") return "text/html; charset=utf-8";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".webm") return "video/webm";
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".js") return "text/javascript; charset=utf-8";
  if (ext === ".md" || ext === ".txt") return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  res.end(data);
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  res.end(text);
}

function isSameOriginPost(req: IncomingMessage): boolean {
  const sfs = req.headers["sec-fetch-site"];
  if (typeof sfs === "string" && sfs !== "same-origin" && sfs !== "none") {
    return false;
  }
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (typeof origin === "string" && typeof host === "string") {
    try {
      if (new URL(origin).host !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolveBuf, rejectBuf) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error(`Payload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
        (err as { status?: number }).status = 413;
        req.resume();
        rejectBuf(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolveBuf(Buffer.concat(chunks));
      }
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        rejectBuf(err);
      }
    });
  });
}

async function readJsonBody<T>(req: IncomingMessage, maxBytes = MAX_JSON_BYTES): Promise<T> {
  const buf = await readBody(req, maxBytes);
  const text = buf.toString("utf8").trim();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    const err = new Error("Invalid JSON body");
    (err as { status?: number }).status = 400;
    throw err;
  }
}

function isInsideRoot(target: string, root: string): boolean {
  const normTarget = resolve(target);
  const normRoot = resolve(root);
  return normTarget.startsWith(normRoot + sep);
}

function safeRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function latestVotesByKey(records: VoteRecord[]): Map<string, VoteRecord> {
  const map = new Map<string, VoteRecord>();
  for (const v of records) {
    const key = `${v.runId}::${v.pairId}::${v.reviewer}`;
    const prev = map.get(key);
    if (!prev || v.timestamp >= prev.timestamp) map.set(key, v);
  }
  return map;
}

function loadManifest(runsRoot: string, runId: string): BenchmarkManifest | null {
  if (!/^[a-zA-Z0-9._-]+$/.test(runId)) return null;
  const p = join(runsRoot, runId, "manifest.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as BenchmarkManifest;
  } catch {
    return null;
  }
}

function redactSlot(slot: CandidateArtifact, revealed: boolean) {
  return {
    id: slot.id,
    label: revealed ? slot.label : null,
    mode: revealed ? slot.mode : null,
    model: revealed ? slot.model : null,
    direction: revealed ? (slot.direction ?? null) : null,
    sourceUrl: revealed ? (slot.sourceUrl ?? null) : null,
    retried: revealed ? Boolean(slot.retried) : null,
    htmlPath: slot.htmlPath ?? null,
    render: {
      states: slot.render.states.map((s) => ({
        name: s.name,
        viewport: s.viewport,
        screenshotPath: s.screenshotPath,
      })),
      videoPath: slot.render.videoPath ?? null,
      audit: revealed ? slot.render.audit : null,
      consoleErrors: revealed ? slot.render.consoleErrors : [],
      pageErrors: revealed ? slot.render.pageErrors : [],
    },
    decisions: revealed ? (slot.decisions ?? null) : null,
  };
}

function computeRunTally(
  manifest: BenchmarkManifest,
  reviewerVotes: Map<string, VoteRecord>
): { byLabel: Record<string, number>; ties: number; picked: number; total: number } {
  const byLabel: Record<string, number> = {};
  let ties = 0;
  let picked = 0;
  for (const pair of manifest.pairs) {
    const v = reviewerVotes.get(pair.pairId);
    if (!v) continue;
    picked++;
    if (v.winnerSlot === "tie") ties++;
    else byLabel[v.winnerLabel] = (byLabel[v.winnerLabel] ?? 0) + 1;
  }
  return { byLabel, ties, picked, total: manifest.pairs.length };
}

function collectAllTensions(records: VoteRecord[]): PairTeamSummary[] {
  const keys = new Map<string, { runId: string; pairId: string; briefId: string }>();
  for (const v of records) {
    keys.set(`${v.runId}::${v.pairId}`, { runId: v.runId, pairId: v.pairId, briefId: v.briefId });
  }
  const out: PairTeamSummary[] = [];
  for (const k of keys.values()) {
    const summary = computePairTeamSummary(k.runId, k.pairId, k.briefId, records);
    if (summary.status === "tension") out.push(summary);
  }
  return out;
}

function readSidecarCaption(imgAbs: string): string {
  const base = imgAbs.slice(0, imgAbs.length - extname(imgAbs).length);
  for (const ext of [".txt", ".md"]) {
    if (existsSync(base + ext)) return readFileSync(base + ext, "utf8").trim();
  }
  return "";
}

function serveUiPage(res: ServerResponse, filename: string, allowCaptureMedia = false): void {
  const filePath = join(UI_DIR, filename);
  if (!existsSync(filePath)) {
    sendText(res, 404, `Missing UI page: ${filename}`);
    return;
  }
  const nonce = randomBytes(16).toString("base64");
  const html = readFileSync(filePath, "utf8").replaceAll("__CSP_NONCE__", nonce);
  const csp = [
    "default-src 'self'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "frame-src 'self'",
    "connect-src 'self'",
    "font-src 'self' data:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");

  const permissions = allowCaptureMedia
    ? "microphone=(self), display-capture=(self), camera=(), geolocation=()"
    : "microphone=(), display-capture=(), camera=(), geolocation=()";

  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Cache-Control": "no-store",
    "Content-Security-Policy": csp,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
    "Permissions-Policy": permissions,
  });
  res.end(html);
}

function serveBinaryFile(res: ServerResponse, fileAbs: string, asSandboxedCandidate = false): void {
  const stat = statSync(fileAbs);
  if (!stat.isFile()) {
    sendText(res, 404, "Not found");
    return;
  }
  const data = readFileSync(fileAbs);
  const ext = extname(fileAbs).toLowerCase();
  const headers: Record<string, string | number> = {
    "Content-Type": contentTypeFor(fileAbs),
    "Content-Length": data.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
  if (asSandboxedCandidate && (ext === ".html" || ext === ".htm")) {
    headers["X-Frame-Options"] = "SAMEORIGIN";
    headers["Content-Security-Policy"] =
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; frame-ancestors 'self';";
  } else {
    headers["X-Frame-Options"] = "DENY";
  }
  res.writeHead(200, headers);
  res.end(data);
}

export function createReviewServer(opts: ReviewServerOptions): Server {
  const absPackDir = resolve(opts.packDir);
  const cwd = resolve(opts.cwd ?? process.cwd());
  const isStarter = absPackDir === resolve(STARTER_PACK_DIR);
  const runsRoot = packArtifactDir(absPackDir, "runs", cwd);
  const capturesRoot = packArtifactDir(absPackDir, "captures", cwd);
  const relBase = absPackDir === resolve(dirname(runsRoot)) ? absPackDir : cwd;
  const defaultReviewer = detectDefaultReviewer(cwd);

  const server = createServer(async (req, res) => {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const rawUrl = req.url ?? "/";

      if (method === "POST" && !isSameOriginPost(req)) {
        sendJson(res, 403, { error: "Cross-site POST request rejected." });
        return;
      }

      // Check raw path before URL normalization so `/files/../../.env` cannot silently resolve.
      const rawPathOnly = rawUrl.split("?")[0] ?? "/";
      if (rawPathOnly.startsWith("/files/")) {
        let decodedRaw: string;
        try {
          decodedRaw = decodeURIComponent(rawPathOnly);
        } catch {
          sendText(res, 400, "Malformed path");
          return;
        }
        if (decodedRaw.includes("\0") || /(^|\/)\.\.(\/|$)/.test(decodedRaw)) {
          sendText(res, 404, "Not found");
          return;
        }
        const sub = decodedRaw.slice("/files/".length);
        const candidate = resolve(relBase, sub);
        const allowedRoots = [runsRoot, capturesRoot];
        if (!isStarter) allowedRoots.push(join(absPackDir, "anchors"));

        if (!allowedRoots.some((r) => isInsideRoot(candidate, r)) || !existsSync(candidate)) {
          sendText(res, 404, "Not found");
          return;
        }
        const realCandidate = safeRealpath(candidate);
        const realRoots = allowedRoots.map(safeRealpath).filter((r): r is string => Boolean(r));
        if (!realCandidate || !realRoots.some((r) => isInsideRoot(realCandidate, r))) {
          sendText(res, 404, "Not found");
          return;
        }
        serveBinaryFile(res, realCandidate, true);
        return;
      }

      const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
      const pathname = parsedUrl.pathname;

      if (method === "GET" && pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }

      // UI pages
      if (method === "GET" && (pathname === "/" || pathname === "/review")) {
        serveUiPage(res, "review.html", false);
        return;
      }
      if (method === "GET" && pathname === "/seed") {
        serveUiPage(res, "seed.html", false);
        return;
      }
      if (method === "GET" && pathname === "/learn") {
        serveUiPage(res, "learn.html", false);
        return;
      }
      if (method === "GET" && pathname === "/capture") {
        serveUiPage(res, "capture.html", true);
        return;
      }

      // Safe indexed anchor image endpoint (supports inherited packs)
      if (method === "GET" && pathname.startsWith("/api/anchor-image/")) {
        const id = decodeURIComponent(pathname.slice("/api/anchor-image/".length));
        const pack = loadPack(absPackDir);
        const anchor = pack.anchors.find((a) => a.id === id);
        if (!anchor?.resolvedImagePath || !isImageFile(anchor.resolvedImagePath) || !existsSync(anchor.resolvedImagePath)) {
          sendText(res, 404, "Not found");
          return;
        }
        serveBinaryFile(res, anchor.resolvedImagePath, false);
        return;
      }

      // Safe raw anchor file endpoint for anchors/{good,avoid}/<filename>
      const rawAnchorMatch = pathname.match(/^\/api\/anchor-raw\/(good|avoid)\/([^/]+)$/);
      if (method === "GET" && rawAnchorMatch) {
        const sentiment = rawAnchorMatch[1]!;
        const filename = decodeURIComponent(rawAnchorMatch[2]!);
        if (!/^[a-zA-Z0-9._-]+$/.test(filename) || !isImageFile(filename)) {
          sendText(res, 404, "Not found");
          return;
        }
        const dir = join(absPackDir, "anchors", sentiment);
        const fileAbs = resolve(dir, filename);
        if (!isInsideRoot(fileAbs, dir) || !existsSync(fileAbs)) {
          sendText(res, 404, "Not found");
          return;
        }
        serveBinaryFile(res, fileAbs, false);
        return;
      }

      // JSON APIs
      if (method === "GET" && pathname === "/api/status") {
        const pack = loadPack(absPackDir);
        const models = resolveModels(opts.provider, opts.profile, pack.config.models);
        const votes = readVotes(absPackDir);
        const unprocessed = countUnprocessedSignals(absPackDir);
        const pendingProposals = listProposals(absPackDir).filter((p) => p.status === "pending").length;
        sendJson(res, 200, {
          packName: pack.config.name,
          packDir: relative(cwd, absPackDir) || ".",
          inheritanceChain: pack.inheritanceChain,
          isStarter,
          provider: opts.provider,
          profile: opts.profile,
          models,
          hasCredentials: hasProviderCredentials(opts.provider),
          defaultReviewer,
          anchorCount: pack.anchors.length,
          voteCount: votes.length,
          unprocessed,
          pendingProposals,
          learn: pack.config.learn,
          runHint: opts.runHint ?? null,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/runs") {
        const reviewer = sanitizeReviewer(parsedUrl.searchParams.get("reviewer") || defaultReviewer);
        const allRecords = readVotes(absPackDir).map((v) => v.record);
        const latest = latestVotesByKey(allRecords);
        const runs: Array<{
          runId: string;
          createdAt: string;
          kind: string;
          packName: string;
          pairCount: number;
          pickedCount: number;
          totalVotes: number;
          labelA: string;
          labelB: string;
        }> = [];
        if (existsSync(runsRoot)) {
          for (const entry of readdirSync(runsRoot).sort().reverse()) {
            const manifest = loadManifest(runsRoot, entry);
            if (!manifest) continue;
            let pickedCount = 0;
            let totalVotes = 0;
            for (const pair of manifest.pairs) {
              if (latest.has(`${manifest.runId}::${pair.pairId}::${reviewer}`)) pickedCount++;
            }
            for (const v of latest.values()) {
              if (v.runId === manifest.runId) totalVotes++;
            }
            runs.push({
              runId: manifest.runId,
              createdAt: manifest.createdAt,
              kind: manifest.kind,
              packName: manifest.packName,
              pairCount: manifest.pairs.length,
              pickedCount,
              totalVotes,
              labelA: manifest.labelA,
              labelB: manifest.labelB,
            });
          }
        }
        sendJson(res, 200, { runs, reviewer });
        return;
      }

      const runMatch = pathname.match(/^\/api\/run\/([^/]+)$/);
      if (method === "GET" && runMatch) {
        const runId = decodeURIComponent(runMatch[1]!);
        const manifest = loadManifest(runsRoot, runId);
        if (!manifest) {
          sendJson(res, 404, { error: `Run not found: ${runId}` });
          return;
        }
        const reviewer = sanitizeReviewer(parsedUrl.searchParams.get("reviewer") || defaultReviewer);
        const allRecords = readVotes(absPackDir).map((v) => v.record);
        const latest = latestVotesByKey(allRecords);
        const myVotes = new Map<string, VoteRecord>();
        for (const v of latest.values()) {
          if (v.runId === manifest.runId && v.reviewer === reviewer) {
            myVotes.set(v.pairId, v);
          }
        }
        const allPickedByMe = manifest.pairs.length > 0 && manifest.pairs.every((p) => myVotes.has(p.pairId));

        const pairs = manifest.pairs.map((pair) => {
          const myPick = myVotes.get(pair.pairId) ?? null;
          const revealed = Boolean(myPick) || allPickedByMe;
          return {
            pairId: pair.pairId,
            briefId: pair.briefId,
            briefTitle: pair.briefTitle,
            briefTask: pair.briefTask,
            revealed,
            myPick,
            slotA: redactSlot(pair.slotA, revealed),
            slotB: redactSlot(pair.slotB, revealed),
            autoJudge: revealed ? (pair.autoJudge ?? null) : null,
            teamSummary: revealed
              ? computePairTeamSummary(manifest.runId, pair.pairId, pair.briefId, allRecords)
              : null,
          };
        });

        sendJson(res, 200, {
          runId: manifest.runId,
          createdAt: manifest.createdAt,
          kind: manifest.kind,
          packName: manifest.packName,
          provider: manifest.provider,
          profile: manifest.profile,
          labelA: manifest.labelA,
          labelB: manifest.labelB,
          reviewer,
          allRevealed: allPickedByMe,
          tally: computeRunTally(manifest, myVotes),
          pairs,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/pick") {
        if (isStarter) {
          sendJson(res, 400, { error: "Cannot save votes into the bundled starter pack. Run `npx di init` in your project first." });
          return;
        }
        const body = await readJsonBody<{
          runId?: string;
          pairId?: string;
          reviewer?: string;
          winnerSlot?: "A" | "B" | "tie";
          reason?: string;
          tags?: string[];
        }>(req, 256 * 1024);

        const runId = String(body.runId ?? "").trim();
        const pairId = String(body.pairId ?? "").trim();
        const winnerSlot = body.winnerSlot;
        if (!runId || !pairId || !winnerSlot || !["A", "B", "tie"].includes(winnerSlot)) {
          sendJson(res, 400, { error: "runId, pairId, and winnerSlot ('A' | 'B' | 'tie') are required." });
          return;
        }
        const manifest = loadManifest(runsRoot, runId);
        if (!manifest) {
          sendJson(res, 404, { error: `Run not found: ${runId}` });
          return;
        }
        const pair = manifest.pairs.find((p) => p.pairId === pairId);
        if (!pair) {
          sendJson(res, 404, { error: `Pair not found: ${pairId}` });
          return;
        }
        const reviewer = sanitizeReviewer(body.reviewer || defaultReviewer);
        const record: VoteRecord = {
          version: 2,
          timestamp: new Date().toISOString(),
          runId: manifest.runId,
          pairId: pair.pairId,
          briefId: pair.briefId,
          reviewer,
          winnerSlot,
          winnerLabel: winnerSlot === "A" ? pair.slotA.label : winnerSlot === "B" ? pair.slotB.label : "tie",
          loserLabel: winnerSlot === "A" ? pair.slotB.label : winnerSlot === "B" ? pair.slotA.label : "tie",
          slotALabel: pair.slotA.label,
          slotBLabel: pair.slotB.label,
          reason: String(body.reason ?? "").trim().slice(0, 1000),
          tags: Array.isArray(body.tags) ? body.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 12) : [],
        };
        writeVote(absPackDir, record);

        const allRecords = readVotes(absPackDir).map((v) => v.record);
        const latest = latestVotesByKey(allRecords);
        const myVotes = new Map<string, VoteRecord>();
        for (const v of latest.values()) {
          if (v.runId === manifest.runId && v.reviewer === reviewer) myVotes.set(v.pairId, v);
        }

        sendJson(res, 200, {
          record,
          slotALabel: pair.slotA.label,
          slotBLabel: pair.slotB.label,
          slotAModel: pair.slotA.model,
          slotBModel: pair.slotB.model,
          slotADirection: pair.slotA.direction ?? null,
          slotBDirection: pair.slotB.direction ?? null,
          slotAAudit: pair.slotA.render.audit,
          slotBAudit: pair.slotB.render.audit,
          slotADecisions: pair.slotA.decisions ?? null,
          slotBDecisions: pair.slotB.decisions ?? null,
          autoJudge: pair.autoJudge ?? null,
          teamSummary: computePairTeamSummary(manifest.runId, pair.pairId, pair.briefId, allRecords),
          tally: computeRunTally(manifest, myVotes),
          unprocessed: countUnprocessedSignals(absPackDir),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/preferences") {
        const reviewerFilter = parsedUrl.searchParams.get("reviewer")?.trim();
        const allRecords = readVotes(absPackDir).map((v) => v.record);
        const latest = Array.from(latestVotesByKey(allRecords).values());
        const reviewers = Array.from(new Set(latest.map((v) => v.reviewer))).sort();
        const filtered = reviewerFilter
          ? latest.filter((v) => v.reviewer === sanitizeReviewer(reviewerFilter))
          : latest;
        const winsByLabel: Record<string, number> = {};
        let ties = 0;
        for (const v of filtered) {
          if (v.winnerSlot === "tie") ties++;
          else winsByLabel[v.winnerLabel] = (winsByLabel[v.winnerLabel] ?? 0) + 1;
        }
        const recent = [...filtered].sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 20);
        sendJson(res, 200, {
          totalVotes: filtered.length,
          allTeamVotes: latest.length,
          reviewers,
          winsByLabel,
          ties,
          recent,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/anchors") {
        const pack = loadPack(absPackDir);
        const rawFiles: Array<{
          sentiment: "good" | "avoid";
          filename: string;
          caption: string;
          url: string;
        }> = [];
        for (const sentiment of ["good", "avoid"] as const) {
          const dir = join(absPackDir, "anchors", sentiment);
          if (!existsSync(dir)) continue;
          for (const f of readdirSync(dir).filter(isImageFile).sort()) {
            rawFiles.push({
              sentiment,
              filename: f,
              caption: readSidecarCaption(join(dir, f)),
              url: `/api/anchor-raw/${sentiment}/${encodeURIComponent(f)}`,
            });
          }
        }
        sendJson(res, 200, {
          isStarter,
          anchors: pack.anchors.map((a) => ({
            ...a,
            resolvedImagePath: undefined,
            imageUrl: `/api/anchor-image/${encodeURIComponent(a.id)}`,
          })),
          rawFiles,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/seed/upload") {
        if (isStarter) {
          sendJson(res, 400, { error: "Cannot mutate the bundled starter pack. Run `npx di init` in your project first." });
          return;
        }
        const body = await readJsonBody<{
          sentiment?: string;
          filename?: string;
          imageBase64?: string;
          caption?: string;
        }>(req, MAX_JSON_BYTES);

        const sentiment = body.sentiment === "avoid" ? "avoid" : body.sentiment === "good" ? "good" : null;
        if (!sentiment) {
          sendJson(res, 400, { error: "sentiment must be 'good' or 'avoid'." });
          return;
        }
        const rawName = String(body.filename ?? "anchor.png").trim();
        const ext = extname(rawName).toLowerCase() || ".png";
        if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
          sendJson(res, 400, { error: `Unsupported image type "${ext}". Use PNG, JPEG, or WebP.` });
          return;
        }
        const b64Raw = String(body.imageBase64 ?? "").replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "").trim();
        if (!b64Raw) {
          sendJson(res, 400, { error: "imageBase64 is required." });
          return;
        }
        const buf = Buffer.from(b64Raw, "base64");
        if (buf.length === 0 || buf.length > 15 * 1024 * 1024) {
          sendJson(res, 400, { error: "Image must be between 1 byte and 15 MB." });
          return;
        }
        const slug = sanitizeSlug(basename(rawName, ext), "anchor");
        const destDir = join(absPackDir, "anchors", sentiment);
        mkdirSync(destDir, { recursive: true });
        let finalName = `${slug}${ext}`;
        let counter = 2;
        while (existsSync(join(destDir, finalName))) {
          finalName = `${slug}-${counter++}${ext}`;
        }
        const destAbs = join(destDir, finalName);
        writeFileSync(destAbs, buf);
        const caption = String(body.caption ?? "").trim();
        if (caption) {
          const base = destAbs.slice(0, destAbs.length - ext.length);
          writeFileSync(`${base}.txt`, caption + "\n", "utf8");
        }
        sendJson(res, 200, {
          sentiment,
          filename: finalName,
          caption,
          url: `/api/anchor-raw/${sentiment}/${encodeURIComponent(finalName)}`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/seed/delete") {
        if (isStarter) {
          sendJson(res, 400, { error: "Cannot mutate the bundled starter pack." });
          return;
        }
        const body = await readJsonBody<{ sentiment?: string; filename?: string }>(req, 64 * 1024);
        const sentiment = body.sentiment === "avoid" ? "avoid" : body.sentiment === "good" ? "good" : null;
        const filename = String(body.filename ?? "");
        if (!sentiment || !/^[a-zA-Z0-9._-]+$/.test(filename)) {
          sendJson(res, 400, { error: "Invalid sentiment or filename." });
          return;
        }
        const dir = join(absPackDir, "anchors", sentiment);
        const target = resolve(dir, filename);
        if (!isInsideRoot(target, dir) || !existsSync(target)) {
          sendJson(res, 404, { error: "File not found." });
          return;
        }
        unlinkSync(target);
        const base = target.slice(0, target.length - extname(target).length);
        for (const ext of [".txt", ".md"]) {
          if (existsSync(base + ext)) unlinkSync(base + ext);
        }
        sendJson(res, 200, { deleted: true });
        return;
      }

      if (method === "POST" && pathname === "/api/seed/run") {
        if (isStarter) {
          sendJson(res, 400, { error: "Cannot mutate the bundled starter pack. Run `npx di init` in your project first." });
          return;
        }
        if (!hasProviderCredentials(opts.provider)) {
          sendJson(res, 400, { error: `Missing credentials for provider "${opts.provider}". Set GEMINI_API_KEY in .env (or configure your provider).` });
          return;
        }
        const body = await readJsonBody<{ applyDirectly?: boolean }>(req, 64 * 1024);
        const pack = loadPack(absPackDir);
        const models = resolveModels(opts.provider, opts.profile, pack.config.models);
        const result = await runSeed({
          packDir: absPackDir,
          adapter: getAdapter(opts.provider),
          model: models.critic,
          applyDirectly: Boolean(body.applyDirectly),
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/proposals") {
        const pack = loadPack(absPackDir);
        const ownRulesPath = join(absPackDir, "taste-rules.md");
        const currentTasteRules = existsSync(ownRulesPath) ? readFileSync(ownRulesPath, "utf8") : "";
        const allRecords = readVotes(absPackDir).map((v) => v.record);
        sendJson(res, 200, {
          isStarter,
          proposals: listProposals(absPackDir),
          currentTasteRules,
          tensions: collectAllTensions(allRecords),
          unprocessed: countUnprocessedSignals(absPackDir),
          learn: pack.config.learn,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/learn/run") {
        if (isStarter) {
          sendJson(res, 400, { error: "Cannot mutate the bundled starter pack. Run `npx di init` in your project first." });
          return;
        }
        if (!hasProviderCredentials(opts.provider)) {
          sendJson(res, 400, { error: `Missing credentials for provider "${opts.provider}".` });
          return;
        }
        const body = await readJsonBody<{ includeAll?: boolean; autoApply?: boolean }>(req, 64 * 1024);
        const pack = loadPack(absPackDir);
        const models = resolveModels(opts.provider, opts.profile, pack.config.models);
        const out = await runLearn({
          packDir: absPackDir,
          adapter: getAdapter(opts.provider),
          model: models.critic,
          includeAll: Boolean(body.includeAll),
          autoApply: Boolean(body.autoApply),
        });
        sendJson(res, 200, out);
        return;
      }

      const learnActionMatch = pathname.match(/^\/api\/learn\/([^/]+)\/(apply|reject)$/);
      if (method === "POST" && learnActionMatch) {
        if (isStarter) {
          sendJson(res, 400, { error: "Cannot mutate the bundled starter pack." });
          return;
        }
        const id = decodeURIComponent(learnActionMatch[1]!);
        const action = learnActionMatch[2]!;
        if (action === "apply") {
          const body = await readJsonBody<{ commit?: boolean; reviewer?: string }>(req, 64 * 1024);
          const proposal = applyProposal(absPackDir, id, {
            commit: Boolean(body.commit),
            appliedBy: body.reviewer ? sanitizeReviewer(body.reviewer) : defaultReviewer,
          });
          sendJson(res, 200, { proposal });
        } else {
          const proposal = rejectProposal(absPackDir, id);
          sendJson(res, 200, { proposal });
        }
        return;
      }

      if (method === "POST" && pathname === "/api/capture") {
        if (isStarter) {
          sendJson(res, 400, { error: "Cannot save captures into the bundled starter pack. Run `npx di init` in your project first." });
          return;
        }
        mkdirSync(capturesRoot, { recursive: true });
        const ct = String(req.headers["content-type"] ?? "").toLowerCase();
        const pack = loadPack(absPackDir);
        const models = resolveModels(opts.provider, opts.profile, pack.config.models);

        if (ct.startsWith("video/")) {
          const buf = await readBody(req, MAX_VIDEO_BYTES);
          if (buf.length === 0) {
            sendJson(res, 400, { error: "Empty recording body." });
            return;
          }
          const title = String(req.headers["x-capture-title"] ?? parsedUrl.searchParams.get("title") ?? "screen-review").slice(0, 120);
          const fileAbs = join(capturesRoot, `${makeRunId(title)}.webm`);
          writeFileSync(fileAbs, buf);
          const relSaved = relative(cwd, fileAbs).replace(/\\/g, "/");
          if (hasProviderCredentials(opts.provider)) {
            const adapter = getAdapter(opts.provider);
            if (adapter.supportsNativeVideo) {
              const harvested = await harvestTaste({
                pack,
                adapter,
                model: models.critic,
                sourceLabel: `recorded review: ${title}`,
                mediaPath: fileAbs,
                save: true,
              });
              sendJson(res, 200, { savedPath: relSaved, harvested });
              return;
            }
          }
          sendJson(res, 200, {
            savedPath: relSaved,
            harvested: null,
            cliCommand: `npx di harvest --media "${relSaved}"`,
          });
          return;
        }

        const body = await readJsonBody<{
          title?: string;
          notes?: string;
          imageBase64?: string;
          imageExt?: string;
        }>(req, MAX_JSON_BYTES);

        const title = String(body.title ?? "review-note").trim().slice(0, 120) || "review-note";
        const notes = String(body.notes ?? "").trim();
        const imageB64 = String(body.imageBase64 ?? "").replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "").trim();
        if (!notes && !imageB64) {
          sendJson(res, 400, { error: "Provide notes or a screenshot." });
          return;
        }

        const stamp = makeRunId(title);
        const imagePaths: string[] = [];
        let savedPath = "";
        if (imageB64) {
          const ext = ALLOWED_UPLOAD_EXTS.has(String(body.imageExt ?? ".png").toLowerCase())
            ? String(body.imageExt).toLowerCase()
            : ".png";
          const imgAbs = join(capturesRoot, `${stamp}${ext}`);
          const buf = Buffer.from(imageB64, "base64");
          if (buf.length > 15 * 1024 * 1024) {
            sendJson(res, 400, { error: "Screenshot exceeds 15 MB." });
            return;
          }
          writeFileSync(imgAbs, buf);
          imagePaths.push(imgAbs);
          savedPath = relative(cwd, imgAbs).replace(/\\/g, "/");
        }
        if (notes) {
          const noteAbs = join(capturesRoot, `${stamp}.md`);
          writeFileSync(noteAbs, `# ${title}\n\n${notes}\n`, "utf8");
          savedPath = relative(cwd, noteAbs).replace(/\\/g, "/");
        }

        if (hasProviderCredentials(opts.provider)) {
          const harvested = await harvestTaste({
            pack,
            adapter: getAdapter(opts.provider),
            model: models.critic,
            sourceLabel: `quick note: ${title}`,
            textContent: notes || undefined,
            imagePaths: imagePaths.length > 0 ? imagePaths : undefined,
            save: true,
          });
          sendJson(res, 200, { savedPath, harvested });
          return;
        }

        const imgFlag = imagePaths.length > 0 ? ` --images "${relative(cwd, imagePaths[0]!).replace(/\\/g, "/")}"` : "";
        sendJson(res, 200, {
          savedPath,
          harvested: null,
          cliCommand: notes
            ? `npx di harvest --file "${savedPath}"${imgFlag}`
            : `npx di harvest --images "${savedPath}"`,
        });
        return;
      }

      const exportMatch = pathname.match(/^\/api\/export\/([^/]+)$/);
      if (method === "POST" && exportMatch) {
        const runId = decodeURIComponent(exportMatch[1]!);
        const result = exportStaticBundle(absPackDir, runId);
        sendJson(res, 200, {
          shareDir: relative(cwd, result.shareDir).replace(/\\/g, "/") || result.shareDir,
          keyPath: relative(cwd, result.keyPath).replace(/\\/g, "/") || result.keyPath,
          pairCount: result.pairCount,
        });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const status = (err as { status?: number })?.status ?? 500;
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, status, { error: message });
    }
  });

  return server;
}

export function startReviewServer(opts: ReviewServerOptions): Server {
  const port = opts.port ?? 4173;
  const server = createReviewServer(opts);
  server.listen(port, "127.0.0.1", () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    const base = `http://127.0.0.1:${actualPort}`;
    console.log(`Design Intelligence local UI running at ${base}`);
    console.log(`  Review:  ${base}/`);
    console.log(`  Seed:    ${base}/seed`);
    console.log(`  Learn:   ${base}/learn`);
    console.log(`  Capture: ${base}/capture`);
    console.log("Bound to 127.0.0.1 only. Press Ctrl+C to stop.");
  });
  return server;
}
