import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { syncInstalledSkills } from "./commands/init.js";
import { computePairTeamSummary, listProposals, loadPack, readVotes } from "./pack.js";
import type { ModelAdapter } from "./providers/types.js";
import type { LearnProposal, PairTeamSummary, UsageStats } from "./types.js";
import { detectDefaultReviewer, extractJsonObject, makeRunId } from "./utils.js";

const LEARN_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    changes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["add", "update", "remove", "split_by_context"] },
          category: { type: "string" },
          rule: { type: "string" },
          replaces: { type: "string" },
          exception: { type: "string" },
          supportCount: { type: "number" },
          evidence: { type: "array", items: { type: "string" } },
          contradictsExisting: { type: "boolean" },
          rationale: { type: "string" },
        },
        required: ["action", "category", "rule", "supportCount", "evidence", "rationale"],
      },
    },
    tensions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          topic: { type: "string" },
          summary: { type: "string" },
          reviewers: { type: "array", items: { type: "string" } },
          suggestedResolution: { type: "string" },
        },
        required: ["topic", "summary", "reviewers", "suggestedResolution"],
      },
    },
    staleRuleCandidates: { type: "array", items: { type: "string" } },
    proposedTasteRulesMarkdown: { type: "string" },
  },
  required: ["summary", "changes", "tensions", "staleRuleCandidates", "proposedTasteRulesMarkdown"],
};

export interface RunLearnOptions {
  packDir: string;
  adapter: ModelAdapter;
  model: string;
  includeAll?: boolean;
  autoApply?: boolean;
  commit?: boolean;
  usageSink?: UsageStats;
}

export async function runLearn(opts: RunLearnOptions): Promise<{
  proposal: LearnProposal;
  autoApplied: boolean;
}> {
  const packDir = resolve(opts.packDir);
  const pack = loadPack(packDir);
  const existingProposals = listProposals(packDir).filter((p) => p.status !== "rejected");
  const seenVotes = new Set<string>();
  const seenJournal = new Set<string>();
  if (!opts.includeAll) {
    for (const p of existingProposals) {
      for (const f of p.sourceVoteFiles ?? []) seenVotes.add(f);
      for (const f of p.sourceJournalFiles ?? []) seenJournal.add(f);
    }
  }

  const allVoteEntries = readVotes(packDir);
  const newVotes = allVoteEntries.filter((v) => !seenVotes.has(v.file));

  const jDir = join(packDir, "journal");
  const newJournalFiles = existsSync(jDir)
    ? readdirSync(jDir)
        .filter((f) => f.endsWith(".md") && !seenJournal.has(`journal/${f}`))
        .sort()
    : [];

  if (newVotes.length === 0 && newJournalFiles.length === 0) {
    throw new Error("No unprocessed votes or journal entries to learn from. Use --all to re-synthesize everything.");
  }

  // Group into pair-level team consensus/tension summaries
  const pairKeys = new Map<string, { runId: string; pairId: string; briefId: string }>();
  for (const v of allVoteEntries) {
    pairKeys.set(`${v.record.runId}::${v.record.pairId}`, {
      runId: v.record.runId,
      pairId: v.record.pairId,
      briefId: v.record.briefId,
    });
  }
  const allRecords = allVoteEntries.map((v) => v.record);
  const pairSummaries: PairTeamSummary[] = Array.from(pairKeys.values()).map((k) =>
    computePairTeamSummary(k.runId, k.pairId, k.briefId, allRecords)
  );
  const detectedTensions = pairSummaries.filter((s) => s.status === "tension");

  const ownRulesPath = join(packDir, "taste-rules.md");
  const ownRules = existsSync(ownRulesPath) ? readFileSync(ownRulesPath, "utf8") : "# Taste Rules\n";

  const journalText = newJournalFiles
    .map((f) => `### journal/${f}\n${readFileSync(join(jDir, f), "utf8").slice(0, 6000)}`)
    .join("\n\n");

  const prompt = [
    `Synthesize unprocessed design feedback into an updated \`taste-rules.md\` for pack "${pack.config.name}".`,
    `Strict core rule budget: at most **${pack.config.learn.maxCoreRules}** concise bullet rules in \`proposedTasteRulesMarkdown\`. Merge duplicates and drop fluff to stay within budget.`,
    "Do NOT average away disagreements between reviewers — surface split votes as `tensions` with a concrete suggested resolution (e.g., split by surface/persona or pick a house rule).",
    "Do NOT emit generic textbook platitudes (like 'maintain good contrast' or 'use clear hierarchy'). Every rule must be sharp, falsifiable, and backed by the evidence below.",
    "Also check if any existing rule appears stale (never needed or already violated by no baseline examples).",
    "",
    "## Current `taste-rules.md`",
    "```markdown",
    ownRules.trim(),
    "```",
    "",
    `## New Blind A/B Votes (${newVotes.length})`,
    "```json",
    JSON.stringify(newVotes.map((v) => ({ file: v.file, ...v.record })), null, 2),
    "```",
    detectedTensions.length > 0
      ? `\n## Detected Team Split-Vote Tensions (${detectedTensions.length})\n\`\`\`json\n${JSON.stringify(detectedTensions, null, 2)}\n\`\`\``
      : "",
    journalText ? `\n## New Journal Entries (${newJournalFiles.length})\n${journalText}` : "",
    "",
    "Return ONLY valid JSON matching the schema.",
  ]
    .filter(Boolean)
    .join("\n");

  const res = await opts.adapter.generate({
    model: opts.model,
    systemInstruction:
      "You maintain a crisp, non-bloated team taste-rules.md file from real blind A/B votes and review notes. Output ONLY valid JSON.",
    parts: [{ type: "text", text: prompt }],
    thinkingLevel: "high",
    jsonSchema: LEARN_SCHEMA,
    usageSink: opts.usageSink,
  });

  const parsed = extractJsonObject<
    Pick<LearnProposal, "summary" | "changes" | "tensions" | "staleRuleCandidates" | "proposedTasteRulesMarkdown">
  >(res.text);

  const id = makeRunId("learn");
  const proposal: LearnProposal = {
    id,
    createdAt: new Date().toISOString(),
    packName: pack.config.name,
    status: "pending",
    model: opts.model,
    sourceVoteFiles: newVotes.map((v) => v.file),
    sourceJournalFiles: newJournalFiles.map((f) => `journal/${f}`),
    ...parsed,
  };

  const proposalsDir = join(packDir, "proposals");
  mkdirSync(proposalsDir, { recursive: true });
  writeFileSync(join(proposalsDir, `${id}.json`), JSON.stringify(proposal, null, 2) + "\n", "utf8");
  writeFileSync(join(proposalsDir, `${id}.md`), formatProposalMarkdown(proposal), "utf8");

  const canAutoApply =
    Boolean(opts.autoApply) &&
    pack.config.learn.mode === "auto" &&
    proposal.changes.length > 0 &&
    proposal.tensions.length === 0 &&
    proposal.changes.every(
      (c) => !c.contradictsExisting && c.supportCount >= pack.config.learn.minSupport
    );

  if (canAutoApply) {
    applyProposal(packDir, id, { commit: opts.commit, appliedBy: "auto" });
    proposal.status = "applied";
  }

  return { proposal, autoApplied: canAutoApply };
}

export function formatProposalMarkdown(p: LearnProposal): string {
  const lines = [
    `# Learn Proposal: ${p.id}`,
    "",
    `**Pack:** ${p.packName} | **Status:** ${p.status} | **Model:** ${p.model} | **Sources:** ${p.sourceVoteFiles.length} vote(s), ${p.sourceJournalFiles.length} journal note(s)`,
    "",
    p.summary,
    "",
    "## Proposed Changes",
    ...p.changes.map(
      (c) =>
        `- **[${c.action.toUpperCase()} · ${c.category}]** ${c.rule}${c.exception ? ` *(Exception: ${c.exception})*` : ""}\n  - Support: ${c.supportCount} | Contradicts existing: ${Boolean(c.contradictsExisting)} | Evidence: ${c.evidence.join("; ")}\n  - Rationale: ${c.rationale}`
    ),
  ];
  if (p.tensions.length > 0) {
    lines.push("", "## Team Taste Tensions (Resolve in Crit)");
    for (const t of p.tensions) {
      lines.push(`- **${t.topic}** (${t.reviewers.join(", ")}): ${t.summary} -> *Suggested:* ${t.suggestedResolution}`);
    }
  }
  if (p.staleRuleCandidates.length > 0) {
    lines.push("", "## Stale Rule Candidates");
    for (const s of p.staleRuleCandidates) lines.push(`- ${s}`);
  }
  lines.push("", "Apply with: `npx di learn --apply " + p.id + "`", "");
  return lines.join("\n");
}

export function applyProposal(
  packDir: string,
  proposalId: string,
  opts: { commit?: boolean; appliedBy?: string } = {}
): LearnProposal {
  if (!/^[a-zA-Z0-9._-]+$/.test(proposalId)) throw new Error(`Invalid proposal ID: ${proposalId}`);
  const pPath = join(resolve(packDir), "proposals", `${proposalId}.json`);
  if (!existsSync(pPath)) throw new Error(`Proposal not found: ${proposalId}`);
  const proposal = JSON.parse(readFileSync(pPath, "utf8")) as LearnProposal;
  if (proposal.status === "applied") return proposal;

  writeFileSync(join(resolve(packDir), "taste-rules.md"), proposal.proposedTasteRulesMarkdown.trim() + "\n", "utf8");
  proposal.status = "applied";
  proposal.appliedAt = new Date().toISOString();
  proposal.appliedBy = opts.appliedBy ?? detectDefaultReviewer();
  writeFileSync(pPath, JSON.stringify(proposal, null, 2) + "\n", "utf8");
  writeFileSync(join(resolve(packDir), "proposals", `${proposalId}.md`), formatProposalMarkdown(proposal), "utf8");

  const synced = syncInstalledSkills(resolve(packDir));

  if (opts.commit) {
    const repoBase = resolve(packDir).endsWith(".design-intelligence") ? dirname(resolve(packDir)) : resolve(packDir);
    const filesToStage = [join(resolve(packDir), "taste-rules.md"), pPath, ...synced];
    execFileSync("git", ["-C", repoBase, "add", ...filesToStage], { stdio: "ignore" });
    execFileSync("git", ["-C", repoBase, "commit", "-m", `chore(design-intelligence): apply learn proposal ${proposalId}`], {
      stdio: "ignore",
    });
  }
  return proposal;
}

export function rejectProposal(packDir: string, proposalId: string): LearnProposal {
  if (!/^[a-zA-Z0-9._-]+$/.test(proposalId)) throw new Error(`Invalid proposal ID: ${proposalId}`);
  const pPath = join(resolve(packDir), "proposals", `${proposalId}.json`);
  if (!existsSync(pPath)) throw new Error(`Proposal not found: ${proposalId}`);
  const proposal = JSON.parse(readFileSync(pPath, "utf8")) as LearnProposal;
  proposal.status = "rejected";
  writeFileSync(pPath, JSON.stringify(proposal, null, 2) + "\n", "utf8");
  return proposal;
}
