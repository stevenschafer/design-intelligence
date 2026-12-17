# Objective Mobile Web Floor

Mobile browsers enforce rendering and input physics that desktop responsive windows do not replicate. Treat these as technical baselines whenever a surface targets mobile web.

## Viewport & Virtual Keyboard
- **Use `100dvh`, not `100vh`:** `100vh` includes space behind browser URL/toolbars and can clip bottom-pinned controls.
- **Track the keyboard edge:** On mobile, the virtual keyboard occupies 40–60% of the viewport. Docked composers, toolbars, and suggestion lists should stay anchored above the keyboard boundary (using `viewport-fit=cover, interactive-widget=resizes-content` and/or `window.visualViewport`).
- **Conditional safe-area insets:** Apply `env(safe-area-inset-bottom)` when the keyboard is closed to clear the home indicator; remove redundant bottom safe-area padding when the keyboard is open.

## Touch & Input Behavior
- **Prevent iOS Safari auto-zoom:** Keep text-entry controls (`<input>`, `<textarea>`, `<select>`) at `font-size >= 16px` on mobile (excluding non-zooming types like `checkbox`, `radio`, `file`, `range`, `color`).
- **Guard hover-only states:** Wrap `:hover` enhancements in `@media (hover: hover) and (pointer: fine)` so touch taps don't leave elements stuck in hover.
- **Scope `touch-action`:** Prefer axis-scoped values (`pan-y` for horizontal carousels) rather than `touch-action: none` on scrollable regions.
- **Set input hints:** Provide `enterkeyhint` (`"send"`, `"search"`, `"go"`, `"next"`, `"done"`) and `inputmode` where appropriate (`"numeric"` for codes, `"email"` for email).
