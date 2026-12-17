export type ProviderName = "gemini" | "openai-compat";
export type ModelProfileName = "free" | "balanced" | "frontier";
export type ThinkingLevel = "low" | "medium" | "high" | "xhigh";
export type LearnMode = "review" | "auto";

export interface ModelSet {
  designer: string;
  critic: string;
  fast: string;
  decision: string;
  image: string;
}

export interface UsageStats {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  thinkingTokens?: number;
  estimatedCostUsd: number;
  calls: number;
}

export interface PackLearnConfig {
  mode: LearnMode;
  minSupport: number;
  maxCoreRules: number;
  autoTriggerEvery: number;
}

export interface PackDesignSystemConfig {
  summary?: string;
  files?: string[];
  storybookUrl?: string;
}

export interface PackConfig {
  version: number;
  name: string;
  description?: string;
  extends?: string[];
  provider?: ProviderName;
  profile?: ModelProfileName;
  models?: Partial<ModelSet>;
  includeCraftFloor?: boolean;
  includeMobileFloor?: boolean;
  anchors?: {
    maxPerPrompt?: number;
  };
  learn?: Partial<PackLearnConfig>;
  designSystem?: PackDesignSystemConfig;
}

export interface AnchorSpec {
  id: string;
  name: string;
  sentiment: "good" | "avoid" | "mixed";
  image: string; // relative to owning pack directory (or absolute once resolved)
  resolvedImagePath?: string;
  sourcePack?: string;
  platform: "desktop" | "mobile" | "web" | "ios" | "android" | "other";
  category?: string;
  theme?: "light" | "dark" | "both" | "unknown";
  tags: string[];
  screens_shown?: string;
  product_description?: string;
  design_goals?: string[];
  ui_execution_tier: "strong" | "mixed" | "weak";
  product_domain_tier?: "strong" | "mixed" | "weak";
  ui_execution_summary: string;
  product_domain_summary?: string;
  user_caption?: string;
  expected_decisions?: Record<string, boolean | string>;
}

export interface AnchorsFile {
  version: number;
  description?: string;
  anchors: AnchorSpec[];
  expected_pairwise: Array<{
    winner: string;
    loser: string;
    reason?: string;
  }>;
}

export type RubricQuestion =
  | {
      type: "noul";
      group: string;
      instructions: string;
      true_description?: string;
      false_description?: string;
    }
  | {
      type: "choice";
      group: string;
      instructions: string;
      options: Record<string, string>;
    }
  | {
      type: "score";
      group: string;
      instructions: string;
      levels: Record<string, string>;
    };

export interface RubricFile {
  version: number;
  description?: string;
  low_confidence_threshold: number;
  questions: Record<string, RubricQuestion>;
}

export interface ResolvedPack {
  rootDir: string;
  config: PackConfig & {
    extends: string[];
    provider: ProviderName;
    profile: ModelProfileName;
    includeCraftFloor: boolean;
    includeMobileFloor: boolean;
    anchors: { maxPerPrompt: number };
    learn: PackLearnConfig;
    designSystem: Required<PackDesignSystemConfig>;
  };
  inheritanceChain: string[];
  tasteRulesMarkdown: string;
  anchors: AnchorSpec[];
  expectedPairwise: AnchorsFile["expected_pairwise"];
  rubric: RubricFile;
  customBriefDirs: string[];
}

export interface LoadedMedia {
  label: string;
  path: string;
  mimeType: string;
  base64: string;
}

export interface ViewportSpec {
  name: string;
  width: number;
  height: number;
  isMobile: boolean;
}

export type StateAction =
  | { type: "click"; selector: string }
  | { type: "fill"; selector: string; value: string }
  | { type: "hover"; selector: string }
  | { type: "press"; key: string }
  | { type: "wait"; ms: number };

export interface StateSpec {
  name: string;
  viewport: string;
  actions: StateAction[];
}

export interface Brief {
  id: string;
  title: string;
  category: string;
  platform?: "desktop" | "mobile" | "web" | "other";
  tags?: string[];
  theme?: "light" | "dark" | "both" | "unknown";
  task: string;
  context: string;
  viewports: ViewportSpec[];
  requirements: string[];
  states: StateSpec[];
  recordVideo?: boolean;
}

export interface AuditFinding {
  rule: string;
  severity: "fail" | "warn" | "info";
  message: string;
  detail?: string;
}

export interface ViewportAudit {
  viewport: string;
  width: number;
  height: number;
  isMobile: boolean;
  horizontalOverflowPx: number;
  distinctTypeStyles: number;
  typeStyles: string[];
  smallTouchTargetCount: number;
  smallMobileInputCount: number;
  lowContrastCount: number;
  unlabeledInputCount: number;
  unlabeledButtonCount: number;
  truncatedTextCount: number;
  consoleErrorCount: number;
  pageErrorCount: number;
  findings: AuditFinding[];
  passed: boolean;
}

export interface DomAuditSummary {
  passed: boolean;
  failCount: number;
  warnCount: number;
  infoCount: number;
  viewports: ViewportAudit[];
}

export interface CapturedState {
  name: string;
  viewport: string;
  screenshotPath: string; // relative to artifactsBase (pack.rootDir)
  actionWarnings: string[];
}

export interface RenderResult {
  states: CapturedState[];
  videoPath?: string; // relative to pack.rootDir
  audit: DomAuditSummary;
  consoleErrors: string[];
  pageErrors: string[];
}

export interface DecisionQuestionResult {
  id: string;
  group: string;
  type: "noul" | "choice" | "score";
  value: boolean | string | number | null;
  confidence: number | null;
  probabilityTrue?: number | null;
  probabilities?: Record<string, number>;
  lowConfidence: boolean;
}

export interface DecisionEvalResult {
  model: string;
  provider: ProviderName;
  lowConfidenceThreshold: number;
  needsHumanReview: boolean;
  passCount: number;
  failCount: number;
  lowConfidenceCount: number;
  uiExecutionTier: string | null;
  productDomainTier: string | null;
  answers: Record<string, DecisionQuestionResult>;
}

export interface CritiqueIssue {
  severity: "high" | "medium" | "low";
  scope: "ui_execution" | "product_domain";
  issue: string;
  suggestedFix: string;
  region?: string;
}

export interface CritiqueResult {
  model: string;
  gutRead: string;
  uiExecutionVerdict: "strong" | "mixed" | "weak";
  productDomainVerdict: "strong" | "mixed" | "weak";
  uiExecutionSummary: string;
  productDomainSummary: string;
  strengths: string[];
  issues: CritiqueIssue[];
}

export interface PairwiseResult {
  model: string;
  winner: "A" | "B" | "tie";
  confidence: "high" | "medium" | "low";
  positionConsistent?: boolean;
  summary: string;
  aStrengths: string[];
  bStrengths: string[];
  decisiveDifferences: string[];
  rawPasses?: Array<{
    order: "AB" | "BA";
    winnerInOriginalLabels: "A" | "B" | "tie";
    summary: string;
  }>;
}

export interface CandidateArtifact {
  id: string;
  label: string;
  model: string;
  mode: "baseline" | "pack" | "variant" | "candidate-rules" | "url";
  direction?: string;
  htmlPath?: string; // relative to pack.rootDir
  sourceUrl?: string;
  retried?: boolean;
  render: RenderResult;
  decisions?: DecisionEvalResult;
  critique?: CritiqueResult;
}

export interface BlindPair {
  pairId: string;
  briefId: string;
  briefTitle: string;
  briefTask: string;
  slotA: CandidateArtifact;
  slotB: CandidateArtifact;
  autoJudge?: PairwiseResult;
}

export interface BenchmarkManifest {
  runId: string;
  createdAt: string;
  kind: "benchmark" | "tournament" | "optimize" | "compare";
  packName: string;
  provider: ProviderName;
  profile: ModelProfileName;
  designerModel: string;
  criticModel?: string;
  decisionModel?: string;
  labelA: string;
  labelB: string;
  usage: UsageStats;
  pairs: BlindPair[];
}

export interface VoteRecord {
  version: 2;
  timestamp: string;
  runId: string;
  pairId: string;
  briefId: string;
  reviewer: string;
  role?: string;
  surface?: string;
  winnerSlot: "A" | "B" | "tie";
  winnerLabel: string;
  loserLabel: string;
  slotALabel: string;
  slotBLabel: string;
  reason: string;
  tags: string[];
}

export interface PairTeamSummary {
  runId: string;
  pairId: string;
  briefId: string;
  totalVotes: number;
  votesByLabel: Record<string, number>;
  ties: number;
  agreementRatio: number; // 0..1 among non-tie votes
  status: "unvoted" | "single" | "consensus" | "tension";
  votes: Array<{ reviewer: string; winnerLabel: string; winnerSlot: "A" | "B" | "tie"; reason: string }>;
}

export interface ProposedRuleChange {
  action: "add" | "update" | "remove" | "split_by_context";
  category: string;
  rule: string;
  replaces?: string;
  exception?: string;
  supportCount: number;
  evidence: string[];
  contradictsExisting?: boolean;
  rationale: string;
}

export interface TasteTension {
  topic: string;
  summary: string;
  reviewers: string[];
  suggestedResolution: string;
}

export interface LearnProposal {
  id: string;
  createdAt: string;
  packName: string;
  status: "pending" | "applied" | "rejected";
  model: string;
  sourceVoteFiles: string[];
  sourceJournalFiles: string[];
  summary: string;
  changes: ProposedRuleChange[];
  tensions: TasteTension[];
  staleRuleCandidates: string[];
  proposedTasteRulesMarkdown: string;
  appliedAt?: string;
  appliedBy?: string;
}
