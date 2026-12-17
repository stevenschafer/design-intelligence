import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { packArtifactDir, writeVote } from "./pack.js";
import type { BenchmarkManifest, VoteRecord } from "./types.js";
import { sanitizeReviewer, sanitizeSlug } from "./utils.js";

export interface ExportBundleKey {
  runId: string;
  packName: string;
  pairs: Record<string, { briefId: string; slotALabel: string; slotBLabel: string }>;
}

export function exportStaticBundle(packRoot: string, runId: string, outDir?: string): {
  shareDir: string;
  keyPath: string;
  pairCount: number;
} {
  if (!/^[a-zA-Z0-9._-]+$/.test(runId)) throw new Error(`Invalid run ID: ${runId}`);
  const runsRoot = packArtifactDir(packRoot, "runs");
  const manifestPath = join(runsRoot, runId, "manifest.json");
  if (!existsSync(manifestPath)) throw new Error(`Manifest not found: ${manifestPath}`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as BenchmarkManifest;
  const absPack = resolve(packRoot);
  const relBase = absPack === resolve(dirname(runsRoot)) ? absPack : process.cwd();

  const bundleRoot = outDir
    ? resolve(outDir)
    : join(packArtifactDir(packRoot, "exports"), sanitizeSlug(runId));
  const shareDir = join(bundleRoot, "share");
  const assetsDir = join(shareDir, "assets");
  mkdirSync(assetsDir, { recursive: true });

  const key: ExportBundleKey = { runId: manifest.runId, packName: manifest.packName, pairs: {} };
  const publicPairs = [];

  for (const pair of manifest.pairs) {
    key.pairs[pair.pairId] = {
      briefId: pair.briefId,
      slotALabel: pair.slotA.label,
      slotBLabel: pair.slotB.label,
    };

    const copySlot = (slotKey: "a" | "b", art: typeof pair.slotA) => {
      const dest = join(assetsDir, sanitizeSlug(pair.pairId), slotKey);
      mkdirSync(dest, { recursive: true });
      const states = art.render.states.map((st) => {
        const src = resolve(relBase, st.screenshotPath);
        const name = basename(src);
        if (existsSync(src)) copyFileSync(src, join(dest, name));
        return { name: st.name, viewport: st.viewport, src: `assets/${sanitizeSlug(pair.pairId)}/${slotKey}/${name}` };
      });
      let htmlSrc: string | null = null;
      if (art.htmlPath) {
        const src = resolve(relBase, art.htmlPath);
        if (existsSync(src)) {
          copyFileSync(src, join(dest, "index.html"));
          htmlSrc = `assets/${sanitizeSlug(pair.pairId)}/${slotKey}/index.html`;
        }
      }
      return { states, htmlSrc };
    };

    publicPairs.push({
      pairId: pair.pairId,
      briefId: pair.briefId,
      briefTitle: pair.briefTitle,
      briefTask: pair.briefTask,
      a: copySlot("a", pair.slotA),
      b: copySlot("b", pair.slotB),
    });
  }

  // Keep key.json OUTSIDE share/ so teammates never receive labels even if they inspect DevTools.
  const keyPath = join(bundleRoot, "key.json");
  writeFileSync(keyPath, JSON.stringify(key, null, 2) + "\n", "utf8");

  const payload = JSON.stringify({ runId: manifest.runId, packName: manifest.packName, pairs: publicPairs })
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <title>Blind Review — ${escapeHtml(manifest.packName)}</title>
  <style>
    :root { --bg:#f6f5f2; --surface:#fff; --border:#ddd9cf; --text:#18181b; --muted:#5c5a55; --accent:#18181b; --ink:#fff; --ok:#1f6f43; color-scheme:light dark; font-family:ui-sans-serif,system-ui,-apple-system,sans-serif; }
    @media (prefers-color-scheme:dark) { :root { --bg:#111113; --surface:#18181c; --border:#2c2c34; --text:#f0efe9; --muted:#9c9a92; --accent:#f0efe9; --ink:#111113; --ok:#58c285; } }
    *,*::before,*::after{box-sizing:border-box} [hidden]{display:none!important}
    body{margin:0;background:var(--bg);color:var(--text);font-size:14px;display:grid;grid-template-rows:auto 1fr auto;min-height:100dvh}
    header,footer{display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding:12px 20px;background:var(--surface);border-bottom:1px solid var(--border)}
    footer{border-bottom:0;border-top:1px solid var(--border)}
    h1{font-size:15px;margin:0} .spacer{flex:1} .muted{color:var(--muted);font-size:13px}
    input,button{font:inherit;font-size:13px;padding:6px 12px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--text);min-block-size:34px}
    button{cursor:pointer;background:var(--surface);font-weight:500}
    button.primary{background:var(--accent);color:var(--ink);border-color:var(--accent)}
    button.picked{background:var(--ok);color:var(--ink);border-color:var(--ok)}
    main{padding:16px 20px;display:grid;gap:12px;align-content:start}
    .grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}
    @media (max-width:900px){.grid{grid-template-columns:1fr}}
    .pane{min-width:0;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:12px;display:grid;gap:10px;align-content:start}
    .pane img{max-width:100%;height:auto;border:1px solid var(--border);border-radius:4px}
    .pane iframe{width:100%;min-height:620px;border:1px solid var(--border);border-radius:4px;background:#fff}
    .tabs{display:flex;flex-wrap:wrap;gap:6px}
    button[aria-pressed="true"]{border-color:var(--text);font-weight:600}
    @media (pointer:coarse),(max-width:720px){input,button{font-size:16px;min-block-size:44px}}
  </style>
</head>
<body>
  <header>
    <h1>Blind A/B Review (Offline)</h1>
    <label for="rev">Reviewer <input id="rev" type="text" placeholder="your-name" autocomplete="off"></label>
    <span class="muted" id="prog"></span>
    <span class="spacer"></span>
    <button type="button" id="prev">Prev</button>
    <button type="button" id="next">Next</button>
    <button type="button" class="primary" id="dl">Download votes</button>
  </header>
  <main>
    <div><strong id="title"></strong><div class="muted" id="task"></div></div>
    <div class="tabs" id="tabs"></div>
    <div class="grid" id="grid"></div>
  </main>
  <footer>
    <label for="why">Why?</label>
    <input id="why" type="text" style="flex:1;min-width:220px" placeholder="One-line reason for your pick">
    <button type="button" class="primary" id="pA">Pick A</button>
    <button type="button" id="pT">Tie</button>
    <button type="button" class="primary" id="pB">Pick B</button>
    <span class="muted" id="msg" aria-live="polite" style="width:100%"></span>
  </footer>
  <script>
    const DATA = ${payload};
    let idx = 0, mode = "s:0";
    const votes = {};
    const $ = (id) => document.getElementById(id);
    function render() {
      const p = DATA.pairs[idx];
      $("prog").textContent = "Pair " + (idx + 1) + "/" + DATA.pairs.length + " · " + Object.keys(votes).length + " picked";
      $("title").textContent = p.briefId + ": " + p.briefTitle;
      $("task").textContent = p.briefTask;
      $("prev").disabled = idx === 0;
      $("next").disabled = idx === DATA.pairs.length - 1;
      const modes = p.a.states.map((s, i) => ({ id: "s:" + i, label: s.name }));
      if (p.a.htmlSrc) modes.push({ id: "live", label: "Live HTML" });
      if (!modes.some((m) => m.id === mode)) mode = modes[0].id;
      const tabs = $("tabs"); tabs.replaceChildren();
      modes.forEach((m) => {
        const b = document.createElement("button"); b.type = "button"; b.textContent = m.label;
        b.setAttribute("aria-pressed", String(m.id === mode));
        b.onclick = () => { mode = m.id; render(); };
        tabs.appendChild(b);
      });
      const grid = $("grid"); grid.replaceChildren();
      [["A", p.a], ["B", p.b]].forEach(([label, slot]) => {
        const pane = document.createElement("section"); pane.className = "pane";
        const h = document.createElement("strong"); h.textContent = "Candidate " + label; pane.appendChild(h);
        if (mode === "live" && slot.htmlSrc) {
          const f = document.createElement("iframe"); f.src = slot.htmlSrc; f.sandbox = "allow-scripts allow-forms"; f.title = "Candidate " + label; pane.appendChild(f);
        } else {
          const st = slot.states[Number(mode.slice(2))] || slot.states[0];
          if (st) { const im = document.createElement("img"); im.src = st.src; im.alt = "Candidate " + label + " " + st.name; pane.appendChild(im); }
        }
        grid.appendChild(pane);
      });
      const v = votes[p.pairId];
      $("why").value = v ? v.reason : "";
      $("pA").classList.toggle("picked", v && v.winnerSlot === "A");
      $("pB").classList.toggle("picked", v && v.winnerSlot === "B");
      $("pT").classList.toggle("picked", v && v.winnerSlot === "tie");
      $("msg").textContent = v ? "Recorded locally: " + v.winnerSlot + " (click Download votes when finished)." : "Labels stay with the run organizer (not included in this bundle).";
    }
    function pick(slot) {
      const p = DATA.pairs[idx];
      votes[p.pairId] = { pairId: p.pairId, briefId: p.briefId, winnerSlot: slot, reason: $("why").value.trim(), timestamp: new Date().toISOString() };
      render();
    }
    $("pA").onclick = () => pick("A"); $("pB").onclick = () => pick("B"); $("pT").onclick = () => pick("tie");
    $("prev").onclick = () => { if (idx > 0) { idx--; render(); } };
    $("next").onclick = () => { if (idx < DATA.pairs.length - 1) { idx++; render(); } };
    $("dl").onclick = () => {
      const rev = ($("rev").value.trim() || "reviewer").toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
      const out = { format: "di-offline-votes-v1", runId: DATA.runId, reviewer: rev, votes: Object.values(votes) };
      const blob = new Blob([JSON.stringify(out, null, 2)], { type: "application/json" });
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "votes-" + DATA.runId + "-" + rev + ".json"; a.click();
    };
    render();
  </script>
</body>
</html>
`;
  writeFileSync(join(shareDir, "index.html"), html, "utf8");
  return { shareDir, keyPath, pairCount: publicPairs.length };
}

export function importOfflineVotes(
  packRoot: string,
  votesFile: string,
  keyFile?: string
): { imported: number; runId: string; reviewer: string } {
  const payload = JSON.parse(readFileSync(resolve(votesFile), "utf8")) as {
    format?: string;
    runId: string;
    reviewer: string;
    votes: Array<{ pairId: string; briefId?: string; winnerSlot: "A" | "B" | "tie"; reason?: string; timestamp?: string }>;
  };
  if (!payload.runId || !Array.isArray(payload.votes)) {
    throw new Error(`Invalid offline votes file: ${votesFile}`);
  }
  const reviewer = sanitizeReviewer(payload.reviewer || "reviewer");

  let keyMap: ExportBundleKey["pairs"] | null = null;
  if (keyFile && existsSync(resolve(keyFile))) {
    keyMap = (JSON.parse(readFileSync(resolve(keyFile), "utf8")) as ExportBundleKey).pairs;
  } else {
    const manifestPath = join(packArtifactDir(packRoot, "runs"), payload.runId, "manifest.json");
    if (existsSync(manifestPath)) {
      const m = JSON.parse(readFileSync(manifestPath, "utf8")) as BenchmarkManifest;
      keyMap = {};
      for (const p of m.pairs) {
        keyMap[p.pairId] = { briefId: p.briefId, slotALabel: p.slotA.label, slotBLabel: p.slotB.label };
      }
    }
  }
  if (!keyMap) {
    throw new Error(`Could not resolve blind key for run "${payload.runId}". Pass --key path/to/key.json.`);
  }

  let imported = 0;
  for (const v of payload.votes) {
    const info = keyMap[v.pairId];
    if (!info || !["A", "B", "tie"].includes(v.winnerSlot)) continue;
    const rec: VoteRecord = {
      version: 2,
      timestamp: v.timestamp ?? new Date().toISOString(),
      runId: payload.runId,
      pairId: v.pairId,
      briefId: v.briefId ?? info.briefId,
      reviewer,
      winnerSlot: v.winnerSlot,
      winnerLabel: v.winnerSlot === "A" ? info.slotALabel : v.winnerSlot === "B" ? info.slotBLabel : "tie",
      loserLabel: v.winnerSlot === "A" ? info.slotBLabel : v.winnerSlot === "B" ? info.slotALabel : "tie",
      slotALabel: info.slotALabel,
      slotBLabel: info.slotBLabel,
      reason: String(v.reason ?? "").trim(),
      tags: ["offline-import"],
    };
    writeVote(packRoot, rec);
    imported++;
  }
  return { imported, runId: payload.runId, reviewer };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
