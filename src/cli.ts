#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { runAudit, runCompare } from "./audit.js";
import { runBenchmark, summarizeOptimize } from "./benchmark.js";
import { runCalibrate } from "./calibrate.js";
import { initProject, syncInstalledSkills, type SkillHost } from "./commands/init.js";
import {
  hasProviderCredentials,
  loadEnvironment,
  PACKAGE_ROOT,
  resolveModels,
  resolvePackDir,
  resolveProfile,
  resolveProvider,
  STARTER_PACK_DIR,
} from "./config.js";
import { exportStaticBundle, importOfflineVotes } from "./export-bundle.js";
import { harvestTaste, loadTextSource, readFilteredGitDiff } from "./harvest.js";
import { applyProposal, rejectProposal, runLearn } from "./learn.js";
import { countUnprocessedSignals, listProposals, loadPack, readVotes } from "./pack.js";
import { getAdapter } from "./providers/index.js";
import { startReviewServer } from "./review-server.js";
import { runSeed } from "./seed.js";
import { generateSketches } from "./sketch.js";
import { runTournament } from "./tournament.js";
import { hasFlag, parseFlag, parseFlags, positionalArgs } from "./utils.js";

const HELP = `design-intelligence (di) — modular, self-improving taste engine for AI coding agents

Usage: di <command> [options]

Setup & Pack:
  init [dir]          Scaffold .design-intelligence/ and install the portable Agent Skill
  sync                Re-render SKILL.md and references into installed agent skill folders
  seed                Ingest GOOD/AVOID screenshots or URLs -> anchors, draft rules & rubric
  learn               Synthesize unprocessed votes & journal notes into a taste-rules proposal
  status              Show active pack, provider/profile, anchors, votes & pending proposals

Evaluate & Generate:
  audit <file|url>    Render desktop+mobile and run deterministic DOM audit (no API key needed)
  compare <a> <b>     Compare two live URLs/files (e.g. before vs. after PR; --markdown for PR comment)
  benchmark           Blind A/B test (baseline vs. pack) across briefs
  optimize --rules F  Blind A/B test a candidate taste-rules.md against the active pack
  calibrate           Test rubric.json & pairwise judge against this pack's anchors
  tournament [prompt] Generate N divergent variants, screen, and optionally polish the winner
  sketch <prompt>     Generate or edit visual explorations (Gemini image model)

Capture & Team Review:
  review              Launch local UI (/, /seed, /learn, /capture) on 127.0.0.1
  harvest             Distill --diff, --pr-comments, --file, or --media into journal/
  export --run ID     Build a static offline blind-review bundle (share/ + separate key.json)
  import-votes <file> Import votes downloaded from an exported static bundle

Global options:
  --pack <dir>        Path to taste pack (defaults to ./.design-intelligence or starter)
  --provider <name>   gemini | openai-compat
  --profile <name>    free | balanced | frontier
  --model <id>        Override designer model
  --critic-model <id> Override critic/judge model
  --help              Show help for a command
`;

function loadCtx(args: string[]) {
  loadEnvironment(process.cwd());
  const packDir = resolvePackDir(parseFlag(args, "pack"), process.cwd());
  const pack = loadPack(packDir);
  const provider = resolveProvider(pack.config, parseFlag(args, "provider"));
  const profile = resolveProfile(pack.config, parseFlag(args, "profile"));
  const models = resolveModels(provider, profile, pack.config.models, {
    designer: parseFlag(args, "model"),
    critic: parseFlag(args, "critic-model"),
    fast: parseFlag(args, "fast-model"),
    decision: parseFlag(args, "decision-model"),
    image: parseFlag(args, "image-model"),
  });
  return { packDir, pack, provider, profile, models };
}

function assertWritablePack(packDir: string, action: string): void {
  if (resolve(packDir) === resolve(STARTER_PACK_DIR)) {
    throw new Error(
      `Cannot ${action} inside the bundled starter pack. Run \`npx di init\` in your project first (or pass --pack <dir>).`
    );
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const args = argv.slice(1);

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(HELP);
    return;
  }
  if (cmd === "--version" || cmd === "-v") {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as { version: string };
    console.log(pkg.version);
    return;
  }

  switch (cmd) {
    case "init": {
      if (hasFlag(args, "help")) {
        console.log("Usage: di init [dir] [--name my-pack] [--profile free|balanced|frontier] [--provider gemini|openai-compat] [--extends <path>] [--from <pack-dir>] [--hosts agents,claude,gemini] [--plugin] [--force]");
        return;
      }
      const pos = positionalArgs(args, ["name", "description", "profile", "provider", "extends", "from", "hosts"]);
      const hostsFlag = parseFlag(args, "hosts");
      const hosts = hostsFlag
        ? (hostsFlag.split(",").map((s) => s.trim()).filter((s): s is SkillHost => ["agents", "claude", "gemini"].includes(s)))
        : undefined;
      const res = initProject({
        targetDir: pos[0] ?? process.cwd(),
        packName: parseFlag(args, "name"),
        description: parseFlag(args, "description"),
        profile: parseFlag(args, "profile") as "free" | "balanced" | "frontier" | undefined,
        provider: parseFlag(args, "provider") as "gemini" | "openai-compat" | undefined,
        extendsRef: parseFlags(args, "extends"),
        fromPack: parseFlag(args, "from"),
        hosts,
        includePlugin: hasFlag(args, "plugin"),
        force: hasFlag(args, "force"),
      });
      console.log(`Initialized taste pack: ${res.packDir}`);
      for (const d of res.installedSkillDirs) console.log(`  installed skill: ${relative(process.cwd(), d) || "."}`);
      if (res.pluginDir) console.log(`  installed plugin: ${relative(process.cwd(), res.pluginDir)}`);
      console.log("\nNext steps:\n  1. Drop screenshots into .design-intelligence/anchors/good/ and avoid/\n  2. Set GEMINI_API_KEY in .env\n  3. Run: npx di seed   (or: npx di review -> http://127.0.0.1:4173/seed)");
      return;
    }

    case "sync": {
      if (hasFlag(args, "help")) {
        console.log("Usage: di sync [--pack <dir>]");
        return;
      }
      const { packDir } = loadCtx(args);
      assertWritablePack(packDir, "sync skills from");
      const written = syncInstalledSkills(packDir);
      console.log(`Synced ${written.length} file(s) from ${packDir}.`);
      return;
    }

    case "status": {
      if (hasFlag(args, "help")) {
        console.log("Usage: di status [--pack <dir>]");
        return;
      }
      const { packDir, pack, provider, profile, models } = loadCtx(args);
      const votes = readVotes(packDir);
      const unprocessed = countUnprocessedSignals(packDir);
      const pending = listProposals(packDir).filter((p) => p.status === "pending");
      console.log(`Pack:        ${pack.config.name} (${packDir})`);
      if (pack.inheritanceChain.length > 1) console.log(`Extends:     ${pack.inheritanceChain.join(" -> ")}`);
      console.log(`Provider:    ${provider} (credentials: ${hasProviderCredentials(provider) ? "configured" : "missing"})`);
      console.log(`Profile:     ${profile} (designer=${models.designer}, critic=${models.critic}, decision=${models.decision})`);
      console.log(`Anchors:     ${pack.anchors.length} (${pack.anchors.filter((a) => a.sentiment === "good").length} good, ${pack.anchors.filter((a) => a.sentiment === "avoid").length} avoid)`);
      console.log(`Votes:       ${votes.length} total (${unprocessed.votes} unprocessed votes, ${unprocessed.journal} unprocessed journal notes)`);
      console.log(`Proposals:   ${pending.length} pending`);
      console.log(`Learn mode:  ${pack.config.learn.mode} (minSupport=${pack.config.learn.minSupport}, maxCoreRules=${pack.config.learn.maxCoreRules})`);
      return;
    }

    case "seed": {
      if (hasFlag(args, "help")) {
        console.log("Usage: di seed [--good <file-or-url>]... [--avoid <file-or-url>]... [--mobile] [--yes] [--calibrate]");
        return;
      }
      const { packDir, provider, models } = loadCtx(args);
      assertWritablePack(packDir, "seed anchors");
      const adapter = getAdapter(provider);
      const res = await runSeed({
        packDir,
        adapter,
        model: models.critic,
        goodInputs: parseFlags(args, "good"),
        avoidInputs: parseFlags(args, "avoid"),
        mobileUrls: hasFlag(args, "mobile"),
        applyDirectly: hasFlag(args, "yes"),
      });
      console.log(`Seeded ${res.anchorCount} anchor(s) (${res.addedCount} new), drafted ${res.draftRuleCount} rule(s), added ${res.customQuestionCount} custom rubric question(s).`);
      if (res.appliedDirectly) console.log(`Updated ${join(packDir, "taste-rules.md")} and synced installed skills.`);
      else console.log(`Saved pending proposal ${res.proposalId}. Review with \`di review\` (/learn) or \`di learn --apply ${res.proposalId}\`.`);
      if (hasFlag(args, "calibrate")) {
        await runCalibrate({ pack: loadPack(packDir), adapter, models, runDecisions: true, runPairwise: false });
      }
      return;
    }

    case "learn": {
      if (hasFlag(args, "help")) {
        console.log("Usage: di learn [--all] [--auto] [--commit] [--list] [--apply <id>] [--reject <id>]");
        return;
      }
      const { packDir, provider, models } = loadCtx(args);
      if (hasFlag(args, "list")) {
        const list = listProposals(packDir);
        if (list.length === 0) { console.log("No proposals yet."); return; }
        for (const p of list) console.log(`${p.id}  [${p.status}]  ${p.changes.length} change(s), ${p.tensions.length} tension(s) — ${p.summary}`);
        return;
      }
      assertWritablePack(packDir, "update taste rules");
      const applyId = parseFlag(args, "apply");
      if (applyId) {
        const p = applyProposal(packDir, applyId, { commit: hasFlag(args, "commit") });
        console.log(`Applied proposal ${p.id} to ${join(packDir, "taste-rules.md")} and synced installed skills.`);
        return;
      }
      const rejectId = parseFlag(args, "reject");
      if (rejectId) {
        const p = rejectProposal(packDir, rejectId);
        console.log(`Rejected proposal ${p.id}.`);
        return;
      }
      const { proposal, autoApplied } = await runLearn({
        packDir,
        adapter: getAdapter(provider),
        model: models.critic,
        includeAll: hasFlag(args, "all"),
        autoApply: hasFlag(args, "auto"),
        commit: hasFlag(args, "commit"),
      });
      console.log(`Proposal ${proposal.id}: ${proposal.summary}`);
      console.log(`  changes: ${proposal.changes.length} | tensions: ${proposal.tensions.length} | stale candidates: ${proposal.staleRuleCandidates.length}`);
      if (autoApplied) console.log("Auto-applied (all thresholds met, 0 contradictions, 0 tensions).");
      else console.log(`Review in ${join(packDir, "proposals", `${proposal.id}.md`)} or \`di review\` (/learn), then run: di learn --apply ${proposal.id}`);
      return;
    }

    case "audit": {
      const pos = positionalArgs(args, ["pack", "provider", "profile", "model", "critic-model", "context", "out"]);
      if (!pos[0] || hasFlag(args, "help")) {
        console.log("Usage: di audit <file-or-url> [--context \"...\"] [--out dir] [--decisions] [--critique] [--agentic-vision] [--offline] [--json] [--strict]");
        process.exit(hasFlag(args, "help") ? 0 : 1);
      }
      const { pack, provider, models } = loadCtx(args);
      const needsApi = hasFlag(args, "decisions") || hasFlag(args, "critique");
      const report = await runAudit({
        target: pos[0],
        pack,
        adapter: needsApi ? getAdapter(provider) : undefined,
        models,
        context: parseFlag(args, "context"),
        outDir: parseFlag(args, "out"),
        runDecisions: hasFlag(args, "decisions"),
        runCritique: hasFlag(args, "critique"),
        agenticVision: hasFlag(args, "agentic-vision"),
        blockNetwork: hasFlag(args, "offline") ? true : undefined,
        json: hasFlag(args, "json"),
      });
      if (hasFlag(args, "strict") && !report.render.audit.passed) process.exit(2);
      return;
    }

    case "compare": {
      const pos = positionalArgs(args, ["pack", "provider", "profile", "model", "critic-model", "label-a", "label-b", "title"]);
      if (pos.length < 2 || hasFlag(args, "help")) {
        console.log("Usage: di compare <url-or-file-a> <url-or-file-b> [--label-a before] [--label-b after] [--title \"...\"] [--blind] [--decisions] [--judge] [--markdown]");
        process.exit(hasFlag(args, "help") ? 0 : 1);
      }
      const { pack, provider, profile, models } = loadCtx(args);
      const needsApi = hasFlag(args, "decisions") || hasFlag(args, "judge");
      await runCompare({
        targetA: pos[0]!,
        targetB: pos[1]!,
        labelA: parseFlag(args, "label-a"),
        labelB: parseFlag(args, "label-b"),
        title: parseFlag(args, "title"),
        pack,
        adapter: needsApi ? getAdapter(provider) : undefined,
        models,
        profile,
        blind: hasFlag(args, "blind"),
        runDecisions: hasFlag(args, "decisions"),
        runJudge: hasFlag(args, "judge"),
        markdown: hasFlag(args, "markdown"),
      });
      return;
    }

    case "benchmark": {
      if (hasFlag(args, "help")) {
        console.log("Usage: di benchmark [--briefs 01,02,05] [--parallel 2] [--resume <runId>] [--profile free|balanced|frontier] [--decisions] [--judge] [--no-swap] [--no-video] [--no-anchors] [--no-floor] [--max-cost 2.0]");
        return;
      }
      const { pack, provider, profile, models } = loadCtx(args);
      const bf = parseFlag(args, "briefs");
      const maxCost = parseFlag(args, "max-cost");
      await runBenchmark({
        pack,
        adapter: getAdapter(provider),
        models,
        profile,
        resumeRunId: parseFlag(args, "resume"),
        briefIds: bf ? bf.split(",").map((s) => s.trim()) : undefined,
        includeAnchors: !hasFlag(args, "no-anchors"),
        includeFloor: !hasFlag(args, "no-floor"),
        recordVideo: !hasFlag(args, "no-video"),
        runDecisions: hasFlag(args, "decisions"),
        runJudge: hasFlag(args, "judge"),
        swapCheck: !hasFlag(args, "no-swap"),
        parallel: Number(parseFlag(args, "parallel") ?? 1),
        maxCostUsd: maxCost !== undefined ? Number(maxCost) : undefined,
      });
      return;
    }

    case "optimize": {
      const rulesFile = parseFlag(args, "rules") ?? parseFlag(args, "skill");
      if (!rulesFile || hasFlag(args, "help")) {
        console.log("Usage: di optimize --rules <candidate-taste-rules.md> [--briefs 01,02] [--parallel 2] [--profile free|balanced|frontier] [--no-video]");
        process.exit(hasFlag(args, "help") ? 0 : 1);
      }
      const { pack, provider, profile, models } = loadCtx(args);
      const bf = parseFlag(args, "briefs");
      const manifest = await runBenchmark({
        kind: "optimize",
        pack,
        adapter: getAdapter(provider),
        models,
        profile,
        overrideRulesFile: rulesFile,
        briefIds: bf ? bf.split(",").map((s) => s.trim()) : undefined,
        recordVideo: !hasFlag(args, "no-video"),
        runDecisions: true,
        runJudge: true,
        swapCheck: true,
        parallel: Number(parseFlag(args, "parallel") ?? 1),
      });
      const s = summarizeOptimize(manifest);
      console.log("\n=== Optimization Summary ===");
      console.log(`Pairwise judge: candidate=${s.candidateWins}, current=${s.currentWins}, tie=${s.ties}`);
      console.log(`Rubric pass:    candidate=${s.candidateDecPass} vs current=${s.currentDecPass}`);
      console.log(`DOM fails:      candidate=${s.candidateDomFails} vs current=${s.currentDomFails}`);
      return;
    }

    case "calibrate": {
      if (hasFlag(args, "help")) {
        console.log("Usage: di calibrate [--decisions-only] [--pairwise-only] [--no-swap] [--prune 0.5]");
        return;
      }
      const { pack, provider, models } = loadCtx(args);
      const prune = parseFlag(args, "prune");
      await runCalibrate({
        pack,
        adapter: getAdapter(provider),
        models,
        runDecisions: !hasFlag(args, "pairwise-only"),
        runPairwise: !hasFlag(args, "decisions-only"),
        swapCheck: !hasFlag(args, "no-swap"),
        pruneThreshold: prune !== undefined ? Number(prune) : undefined,
      });
      return;
    }

    case "tournament": {
      const pos = positionalArgs(args, ["pack", "provider", "profile", "model", "critic-model", "brief", "count"]);
      const briefId = parseFlag(args, "brief");
      const prompt = pos.join(" ").trim();
      if ((!briefId && !prompt) || hasFlag(args, "help")) {
        console.log("Usage: di tournament (--brief 04 | \"<prompt>\") [--count 3] [--sketch] [--polish] [--no-decisions]");
        process.exit(hasFlag(args, "help") ? 0 : 1);
      }
      const { pack, provider, profile, models } = loadCtx(args);
      await runTournament({
        pack,
        adapter: getAdapter(provider),
        models,
        profile,
        briefId,
        prompt: prompt || undefined,
        count: Number(parseFlag(args, "count") ?? 3),
        sketch: hasFlag(args, "sketch"),
        polish: hasFlag(args, "polish"),
        useDecisions: !hasFlag(args, "no-decisions"),
      });
      return;
    }

    case "sketch": {
      const pos = positionalArgs(args, ["pack", "provider", "profile", "image-model", "count", "aspect", "size", "edit", "ref"]);
      const prompt = pos.join(" ").trim();
      if (!prompt || hasFlag(args, "help")) {
        console.log("Usage: di sketch \"<prompt>\" [--count 2] [--aspect 16:9] [--size 1K] [--edit path.png] [--ref a.png,b.png] [--anchors]");
        process.exit(hasFlag(args, "help") ? 0 : 1);
      }
      const { pack, provider, models } = loadCtx(args);
      const refFlag = parseFlag(args, "ref");
      const files = await generateSketches({
        pack,
        adapter: getAdapter(provider),
        model: models.image,
        prompt,
        count: Number(parseFlag(args, "count") ?? 2),
        aspectRatio: parseFlag(args, "aspect") as "16:9" | undefined,
        imageSize: parseFlag(args, "size") as "1K" | undefined,
        editImagePath: parseFlag(args, "edit"),
        referencePaths: refFlag ? refFlag.split(",").map((s) => s.trim()) : undefined,
        includeGoodAnchors: hasFlag(args, "anchors"),
      });
      for (const f of files) console.log(`Saved ${relative(process.cwd(), f)}`);
      return;
    }

    case "harvest": {
      const diffRange = parseFlag(args, "diff");
      const repoDir = parseFlag(args, "repo") ?? process.cwd();
      const filePath = parseFlag(args, "file");
      const prComments = parseFlag(args, "pr-comments");
      const mediaPath = parseFlag(args, "media");
      const imagesFlag = parseFlag(args, "images");
      if ((!diffRange && !filePath && !prComments && !mediaPath && !imagesFlag) || hasFlag(args, "help")) {
        console.log("Usage: di harvest (--diff HEAD~3..HEAD [--repo dir] | --pr-comments file.json | --file notes.txt | --media review.webm | --images a.png,b.png) [--no-save]");
        process.exit(hasFlag(args, "help") ? 0 : 1);
      }
      const { packDir, pack, provider, models } = loadCtx(args);
      if (!hasFlag(args, "no-save")) assertWritablePack(packDir, "save journal entries");
      let textContent: string | undefined;
      let sourceLabel = "capture";
      if (diffRange) {
        textContent = readFilteredGitDiff(resolve(repoDir), diffRange, packDir);
        sourceLabel = `git diff ${diffRange}`;
      }
      if (prComments) {
        const extra = loadTextSource(prComments);
        textContent = textContent ? `${textContent}\n\n## PR Comments\n${extra}` : extra;
        sourceLabel = diffRange ? `${sourceLabel} + PR comments` : `PR comments (${prComments})`;
      }
      if (filePath) {
        textContent = loadTextSource(filePath);
        sourceLabel = `file ${filePath}`;
      }
      const res = await harvestTaste({
        pack,
        adapter: getAdapter(provider),
        model: models.critic,
        sourceLabel: mediaPath ? `media ${mediaPath}` : sourceLabel,
        textContent,
        mediaPath: mediaPath ? resolve(mediaPath) : undefined,
        imagePaths: imagesFlag ? imagesFlag.split(",").map((s) => resolve(s.trim())) : undefined,
        save: !hasFlag(args, "no-save"),
      });
      console.log(`${res.title}\n${res.summary}`);
      for (const r of res.candidateRules) console.log(`  - ${r.alreadyCoveredByExistingSkill ? "[existing]" : "[NEW]"} ${r.rule}`);
      if (res.savedJournalPath) console.log(`Saved: ${res.savedJournalPath}`);
      return;
    }

    case "export": {
      const runId = parseFlag(args, "run");
      if (!runId || hasFlag(args, "help")) {
        console.log("Usage: di export --run <runId> [--out <dir>]");
        process.exit(hasFlag(args, "help") ? 0 : 1);
      }
      const { packDir } = loadCtx(args);
      const res = exportStaticBundle(packDir, runId, parseFlag(args, "out"));
      console.log(`Exported ${res.pairCount} blind pair(s).`);
      console.log(`  Share folder (no labels): ${res.shareDir}`);
      console.log(`  Private key (keep local): ${res.keyPath}`);
      return;
    }

    case "import-votes": {
      const pos = positionalArgs(args, ["pack", "key"]);
      if (!pos[0] || hasFlag(args, "help")) {
        console.log("Usage: di import-votes <votes-file.json> [--key path/to/key.json]");
        process.exit(hasFlag(args, "help") ? 0 : 1);
      }
      const { packDir } = loadCtx(args);
      assertWritablePack(packDir, "import votes");
      const res = importOfflineVotes(packDir, pos[0], parseFlag(args, "key"));
      console.log(`Imported ${res.imported} vote(s) from ${res.reviewer} for run ${res.runId}.`);
      return;
    }

    case "review": {
      if (hasFlag(args, "help")) {
        console.log("Usage: di review [--port 4173] [--run <runId>] [--pack <dir>]");
        return;
      }
      const { packDir, provider, profile } = loadCtx(args);
      startReviewServer({
        packDir,
        provider,
        profile,
        port: Number(parseFlag(args, "port") ?? 4173),
        runHint: parseFlag(args, "run"),
      });
      return;
    }

    default:
      console.error(`Unknown command: ${cmd}\nRun \`di --help\` for available commands.`);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
