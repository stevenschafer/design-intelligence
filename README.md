# Design Intelligence

A modular, self-improving design taste engine and live-browser evaluation harness for AI coding agents.

Good design is subjective — every designer and team has a different bar. Design Intelligence separates an **opinion-free engine** from a **swappable, version-controlled taste pack** (`.design-intelligence/`) that lives inside your repository:

1. **Seed** it with screenshots of interfaces your team loves (`good/`) and dislikes (`avoid/`).
2. **Sync** it automatically into a portable Agent Skill (`.agents/skills`, `.claude/skills`, `.gemini/skills`, or an optional agent plugin).
3. **Evaluate** outputs with deterministic Playwright DOM checks, blind A/B comparisons, and optional model-backed rubric/pairwise judges.
4. **Learn** from blind team votes, PR diffs, and short narrated critiques — synthesizing scoped, reviewable proposals for `taste-rules.md` while surfacing team taste tensions instead of averaging them away.

---

## 60-Second Quickstart

Requires **Node.js >= 20.11.0**.

```bash
# 1. Initialize .design-intelligence/ and install the portable Agent Skill
npx design-intelligence init

# 2. Ensure Playwright Chromium is installed (and ffmpeg for walkthrough video)
npx playwright-core install chromium ffmpeg

# 3. Add a model API key to .env (or copy .env.example)
cp .env.example .env
# Edit .env and set GEMINI_API_KEY=... (or use Vertex AI / OpenAI-compatible)

# 4. Drop 3–10 screenshots into .design-intelligence/anchors/good/ and avoid/
#    Then synthesize anchors, draft taste rules, and custom rubric questions:
npx di seed --profile free
#    (Or launch the drag-and-drop UI: npx di review -> http://127.0.0.1:4173/seed)

# 5. Run a blind A/B benchmark (baseline vs. your pack)
npx di benchmark --briefs 01,02,05 --profile free

# 6. Judge blindly in the local browser UI
npx di review

# 7. Turn your blind votes and notes into an updated taste-rules.md proposal
npx di learn
npx di learn --apply <proposal-id>
```

> **Tip:** `npx di audit <file-or-url>` works completely offline with **no API key** — it renders desktop (`1440×900`) and mobile (`390×844`) viewports and runs deterministic accessibility, contrast, overflow, and mobile checks.

---

## Architecture: Engine vs. Taste Pack

```text
your-project/
├── .design-intelligence/        # Commit this folder (transient artifacts are gitignored)
│   ├── pack.json                # Pack metadata, extends, provider/profile, learn & designSystem config
│   ├── taste-rules.md           # Sharp, falsifiable taste-delta rules (budgeted by maxCoreRules)
│   ├── anchors.json             # Indexed anchor metadata & expected pairwise/rubric outcomes
│   ├── visual-anchors.md        # Generated index table linking to anchors/
│   ├── rubric.json              # Boolean/choice/score evaluation questions
│   ├── .diignore                # Glob patterns excluded from seed & harvest --diff
│   ├── anchors/{good,avoid}/    # Curated reference screenshots (+ optional .txt captions)
│   ├── preferences/             # One JSON file per (run, pair, reviewer) — zero merge conflicts
│   ├── journal/                 # Distilled design review notes from `harvest` / `/capture`
│   ├── proposals/               # Reviewable `learn` proposals (.json + .md)
│   ├── runs/                    # (gitignored) Benchmark, compare, audit & tournament outputs
│   ├── captures/                # (gitignored) Local recordings & uploaded notes
│   ├── sketches/                # (gitignored) Generated visual explorations
│   └── exports/                 # (gitignored) Static offline blind-review bundles
├── .agents/skills/design-intelligence/
├── .claude/skills/design-intelligence/
└── .gemini/skills/design-intelligence/
```

The bundled `packs/starter/` pack is intentionally blank and copyright-safe. The engine provides only an objective floor (`craft-floor.md`, `mobile-floor.md`, and deterministic DOM checks — toggleable via `includeCraftFloor` / `includeMobileFloor` in `pack.json`).

---

## Pack Inheritance & Design-System Awareness

Configure `.design-intelligence/pack.json` to inherit from a shared company/org pack and point agents at your existing design tokens:

```json
{
  "version": 1,
  "name": "checkout-web",
  "extends": ["../company-design-pack"],
  "profile": "balanced",
  "anchors": { "maxPerPrompt": 6 },
  "learn": {
    "mode": "review",
    "minSupport": 3,
    "maxCoreRules": 25,
    "autoTriggerEvery": 5
  },
  "designSystem": {
    "summary": "Reuse existing spacing/color tokens and Button/Dialog primitives.",
    "files": ["src/styles/tokens.css", "src/components/ui/index.ts"],
    "storybookUrl": "https://storybook.example.com"
  }
}
```

- `extends` merges rules, anchors, rubric questions, and `designSystem` entries from parent to child, with circular-inheritance detection.
- When a pack grows beyond `maxPerPrompt` anchors, `selectAnchors` dynamically retrieves a balanced, alternating mix of `good` and `avoid` references matched by platform, category, theme, and tags.
- Run `npx di init --plugin` to also emit a plugin manifest under `.agents/plugins/design-intelligence/`.

---

## Team Workflow & Offline Blind Review

- **Per-reviewer blind redaction:** On `http://127.0.0.1:4173/`, each reviewer enters their handle (persisted locally or via `DI_REVIEWER` / git config). Labels, models, DOM audits, auto-judge verdicts, and teammates' votes stay hidden on the server until **that reviewer** submits their pick.
- **Conflict-free storage:** Each vote is written to its own file: `preferences/<run>__<pair>__<reviewer>.json`.
- **Consensus vs. tension:** Pairs with multiple reviewers compute an agreement ratio. Splits below `75%` are flagged as **taste tensions** on `/review` (post-vote) and `/learn` so the team can resolve them in critique instead of silently averaging them out.
- **Zero-infra offline sharing:** Share a benchmark with teammates who don't have Node or API keys:
  ```bash
  npx di export --run <run-id>
  # Share `exports/<run-id>/share/` (contains zero labels).
  # Keep `exports/<run-id>/key.json` private.
  # Teammates open share/index.html, vote, click "Download votes", and send you the JSON:
  npx di import-votes votes-<run-id>-alex.json --key exports/<run-id>/key.json
  ```

---

## Providers & Model Profiles

Gemini is the primary provider, with first-class support for the Decisions API (`gemini-decision-2`), Interactions API (`gemini-4-*`), native video review, and image sketching (`gemini-nano-banana-2.1`).

| Profile | Designer | Critic / Judge | Fast | Decision |
|---|---|---|---|---|
| `free` | `gemini-3-flash-preview` | `gemini-3-flash-preview` | `gemini-3.5-flash-lite` | `gemini-decision-2` |
| `balanced` (default) | `gemini-4-hydrogen` | `gemini-4-neon` | `gemini-4-hydrogen` | `gemini-decision-2` |
| `frontier` | `gemini-4-neon` | `gemini-4-carbon` | `gemini-4-hydrogen` | `gemini-decision-2` |

Other provider options:
- **Vertex AI:** Set `GOOGLE_GENAI_USE_VERTEXAI=true`, `GOOGLE_CLOUD_PROJECT`, and optionally `GOOGLE_CLOUD_LOCATION=global`.
- **OpenAI-compatible (OpenAI, OpenRouter, Ollama, vLLM):** Set `DI_PROVIDER=openai-compat`, `OPENAI_BASE_URL`, `OPENAI_API_KEY` (optional for `localhost`/`127.0.0.1`), and `OPENAI_MODEL_DESIGNER` / `OPENAI_MODEL_CRITIC` / `OPENAI_MODEL_FAST`. Rubric evaluation automatically falls back to structured JSON scoring.

Transient 429/5xx errors retry briefly, while free-tier `limit: 0` quota errors fail fast with an actionable tip. Use `--parallel <n>` and `--max-cost <usd>` on `benchmark` to control throughput and advisory spend.

---

## PR Comparisons & CI

Compare two live preview URLs or local HTML files (and output a markdown PR comment):

```bash
npx di compare https://main.preview.example.com https://pr-42.preview.example.com \
  --label-a main --label-b pr-42 --judge --markdown
```

Harvest taste notes from a git diff or PR review comments (honoring `.diignore`):

```bash
npx di harvest --diff origin/main..HEAD
npx di harvest --pr-comments comments.json
```

Copy [templates/github/design-review.yml](templates/github/design-review.yml) into `.github/workflows/design-review.yml` for a ready-to-use GitHub Actions workflow.

---

## CLI Reference

| Command | Description |
|---|---|
| `di init [dir]` | Scaffold `.design-intelligence/` and install Agent Skills (`--plugin`, `--extends`, `--from`, `--hosts`, `--profile`, `--provider`) |
| `di sync` | Re-render `SKILL.md` and references into installed skill directories |
| `di status` | Show active pack, inheritance chain, provider/profile, anchors, votes, and pending proposals |
| `di seed` | Ingest `anchors/{good,avoid}` (or `--good` / `--avoid <file\|url>`) into `anchors.json`, draft rules, and custom rubric questions (`--yes`, `--mobile`, `--calibrate`) |
| `di learn` | Synthesize unprocessed votes & journal notes into a proposal (`--all`, `--auto`, `--commit`, `--list`, `--apply <id>`, `--reject <id>`) |
| `di audit <file\|url>` | Render desktop + mobile and run deterministic DOM audit (`--decisions`, `--critique`, `--agentic-vision`, `--offline`, `--json`, `--strict`) |
| `di compare <a> <b>` | Compare two URLs or HTML files (`--label-a`, `--label-b`, `--blind`, `--decisions`, `--judge`, `--markdown`) |
| `di benchmark` | Blind A/B test baseline vs. pack (`--briefs`, `--parallel`, `--resume`, `--decisions`, `--judge`, `--no-swap`, `--no-video`, `--max-cost`) |
| `di optimize --rules <file>` | Blind A/B test a candidate `taste-rules.md` against the active pack |
| `di calibrate` | Check `rubric.json` and pairwise judge against this pack's annotated anchors |
| `di tournament [prompt]` | Generate N divergent variants, screen, and optionally `--sketch` / `--polish` the winner |
| `di sketch <prompt>` | Generate or edit visual explorations (`--count`, `--aspect`, `--size`, `--edit`, `--ref`, `--anchors`) |
| `di review` | Start the local loopback-only UI (`/`, `/seed`, `/learn`, `/capture`) on `127.0.0.1:4173` |
| `di harvest` | Distill `--diff`, `--pr-comments`, `--file`, `--media`, or `--images` into `journal/` |
| `di export --run <id>` | Create a static offline blind-review bundle (`share/` + separate `key.json`) |
| `di import-votes <file>` | Import votes downloaded from an exported static bundle (`--key`) |

---

## Security & License

- See [SECURITY.md](SECURITY.md) for data-flow disclosure, `.diignore` guidance, and sandboxing details.
- See [CONTRIBUTING.md](CONTRIBUTING.md) for development guidelines.
- Released under the [MIT License](LICENSE).
