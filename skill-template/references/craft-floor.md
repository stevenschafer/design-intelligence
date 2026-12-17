# Objective Craft Floor

This file holds **universal, measurable baseline standards** (accessibility, semantics, and safety). Subjective aesthetic choices (density, alignment, color palette, illustration style, type scale) belong in `taste-rules.md`, not here.

## Contrast & Targets
- **Text contrast (WCAG AA):** `>= 4.5:1` for normal text (`< 24px`, or `< 18.66px` when bold `>= 700`); `>= 3:1` for large text and non-text UI boundaries / focus indicators.
- **Touch targets (coarse pointers / mobile):** `>= 44×44px` hit area (use `min-block-size` / `min-inline-size` or padding so small icons keep generous tap areas).
- **Desktop targets (fine pointers):** `>= 24×24px` minimum (WCAG 2.5.8); prefer `>= 32px` for frequently clicked controls.
- **Horizontal overflow:** Zero unintended horizontal overflow across target desktop and mobile viewports.

## Keyboard, Focus & Semantics
- **Logical tab order:** Never use positive `tabindex` values (`tabindex > 0`).
- **Visible focus:** Style `:focus-visible`. Never suppress `outline` without providing an equivalent `>= 3:1` focus indicator (`outline` + `outline-offset`).
- **Landmarks & headings:** Set `lang` on `<html>`, a descriptive non-empty `<title>`, a single `<main>` landmark, a visible `<h1>`, and sequential heading levels.
- **Native controls:** Prefer `<button>`, `<a href>`, and native form controls over clickable `<div>`/`<span>`. Give every interactive control an accessible name (visible text, `aria-label`, `img[alt]`, or inline `svg > title`).
- **Forms:** Associate every input with a real `<label for="...">` (never placeholder-only labels). Set accurate `type` and `autocomplete` attributes, and link hints/errors with `aria-describedby`.
- **Tabular numerals:** Apply `font-variant-numeric: tabular-nums` to numeric columns, balances, counts, and timestamps so values scan without jitter.

## Web Platform Primitives
- **Modals:** Use native `<dialog>` opened via `showModal()`. Do not add redundant `role="dialog"`, `aria-modal`, or hand-rolled focus traps. Prevent backdrop scroll chaining with `overscroll-behavior: contain` on `dialog:modal` and `overflow: hidden; overscroll-behavior: contain` on `dialog::backdrop`. Scope any `display` override to `dialog[open]`. Put `autofocus` on the safe action in destructive confirmations.
- **Non-modal overlays:** Use the `popover` attribute for dropdowns, menus, tooltips, and non-blocking panels.
- **Color scheme:** Declare `<meta name="color-scheme" content="...">` and matching `color-scheme` on `:root` so scrollbars, canvas background, and native controls match without flashing.
- **Safe `[hidden]` toggling:** Whenever setting explicit `display` (`flex`, `grid`, `inline-flex`) on elements toggled via the `hidden` attribute (loading spinners, alerts, alternate icons), declare `[hidden] { display: none !important; }` so hidden state UI never leaks into resting views.
- **Safe DOM rendering:** Insert dynamic or untrusted text with `textContent` or `document.createElement` — never `innerHTML`, `outerHTML`, `document.write`, or `eval`.
