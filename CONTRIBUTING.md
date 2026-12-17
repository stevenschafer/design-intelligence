# Contributing to Design Intelligence

Thank you for helping improve Design Intelligence.

## Core design principle: keep the engine opinion-free

Design Intelligence separates two layers:

1. **The Engine (`src/`, `ui/`, `skill-template/`, `briefs/`, `packs/starter/`)** — objective rendering, accessibility/craft checks, model adapters, blind A/B tooling, and synthesis mechanics. It must stay neutral about visual aesthetics (palette, density, border radii, typography count beyond extreme fragmentation, brand tone).
2. **Taste Packs (`.design-intelligence/` in user repositories)** — subjective rules, visual anchors, and custom rubric questions that belong to an individual or team.

When proposing changes:
- Put only objective, broadly testable checks (e.g., WCAG AA contrast, horizontal overflow, unlabeled inputs, mobile touch targets, iOS 16px auto-zoom, fatal render errors) in `src/dom-audit.ts`, `src/browser.ts`, and `skill-template/references/`.
- Keep `packs/starter/` blank and copyright-safe. Do not commit proprietary app screenshots or brand-specific references.
- Keep `briefs/` fictional and domain-neutral.

## Development setup

Requires Node.js `>=20.11.0`.

```bash
npm install
npx playwright-core install chromium ffmpeg
npm run typecheck
npm run build
npm test
```

All tests in `test/` run completely offline without API keys.

## Security & privacy expectations

- Never commit `.env` files, API keys, or machine-specific home directory paths.
- Keep `src/review-server.ts` bound strictly to `127.0.0.1` and never expose credentials to client HTML/JS.
- Keep generated candidate HTML rendered inside `<iframe sandbox="allow-scripts allow-forms">` without `allow-same-origin`.
- Avoid `innerHTML` with dynamic data in `ui/*.html`; construct DOM nodes with `createElement` and `textContent`.
- Preserve strict per-reviewer blind redaction on `GET /api/run/:runId`.

## Submitting a pull request

1. Fork the repository and create a focused branch from `main`.
2. Add or update unit/Playwright tests for behavior changes.
3. Ensure `npm run typecheck`, `npm run build`, and `npm test` pass.
4. Explain the problem, approach, and any trade-offs clearly in the PR description.
