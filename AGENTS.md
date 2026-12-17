# Design Intelligence — Repository Guide

This repository contains the open-source **Design Intelligence** CLI, modular taste-pack engine, local blind-review web UI, and Playwright evaluation harness (TypeScript ESM, `@google/genai`, `playwright-core`).

## Layout

- `src/` — CLI (`cli.ts`), pack loader/inheritance/anchor selection (`pack.ts`), provider adapters (`providers/`), Playwright renderer & DOM audit (`browser.ts`, `dom-audit.ts`), `seed.ts`, `learn.ts`, `benchmark.ts`, `calibrate.ts`, `tournament.ts`, `sketch.ts`, `audit.ts`, `harvest.ts`, `export-bundle.ts`, and local server (`review-server.ts`).
- `ui/` — Self-contained local HTML pages (`review.html`, `seed.html`, `learn.html`, `capture.html`) served with per-request CSP nonces.
- `skill-template/` — Portable Agent Skill template (`SKILL.template.md`) and objective craft/mobile floor references.
- `packs/starter/` — Blank, copyright-safe starter pack copied by `di init`. Do not mutate it at runtime or add subjective opinions/screenshots.
- `briefs/` — Neutral, fictional benchmark briefs (`01`–`05`).
- `templates/github/` — Reusable GitHub Actions workflow templates for adopters.
- `test/` — Offline Node test runner (`tsx --test`) + Playwright integration tests.

## Common Commands

- `npm run typecheck` — strict TypeScript check (`tsc --noEmit`)
- `npm run build` — compile to `dist/` and mark `dist/src/cli.js` executable
- `npm test` — offline unit + Playwright + server security tests (no API key needed)
- `npm run di -- <args>` — run CLI directly from TypeScript via `tsx`

## Invariants

- **Keep the engine opinion-free.** Subjective design preferences belong in user taste packs (`.design-intelligence/`), not in `src/`, `briefs/`, or `packs/starter/`.
- **Never commit secrets or personal data.** `.env`, `runs/`, `captures/`, `sketches/`, `exports/`, and personal backups stay gitignored. Never include API keys or local machine paths in tracked files.
- **Keep `review-server.ts` bound to `127.0.0.1`.** Never expose API keys to client HTML/JS. Preserve per-request CSP nonces, `Sec-Fetch-Site` / `Origin` checks on `POST`, and `realpathSync` confinement on `/files/*`.
- **Keep generated HTML sandboxed.** Always render candidate HTML in `<iframe sandbox="allow-scripts allow-forms">` without `allow-same-origin`, and keep `blockNetwork: true` for local candidate renders.
- **Preserve strict blind redaction.** `GET /api/run/:runId` must never return `label`, `mode`, `model`, `direction`, `audit`, `decisions`, `autoJudge`, or `teamSummary` for a pair until the requesting reviewer has voted (or completed all pairs in the run).
