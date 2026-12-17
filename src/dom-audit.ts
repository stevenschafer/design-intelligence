import type { AuditFinding, DomAuditSummary, ViewportAudit } from "./types.js";

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

export function parseRgba(input: string): Rgba | null {
  const trimmed = input.trim().toLowerCase();
  if (trimmed === "transparent") return { r: 0, g: 0, b: 0, a: 0 };

  const rgbMatch = trimmed.match(
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/
  );
  if (rgbMatch) {
    let a = 1;
    if (rgbMatch[4] !== undefined) {
      a = rgbMatch[4].endsWith("%") ? Number(rgbMatch[4].slice(0, -1)) / 100 : Number(rgbMatch[4]);
    }
    return {
      r: Math.max(0, Math.min(255, Number(rgbMatch[1]))),
      g: Math.max(0, Math.min(255, Number(rgbMatch[2]))),
      b: Math.max(0, Math.min(255, Number(rgbMatch[3]))),
      a: Math.max(0, Math.min(1, a)),
    };
  }

  const srgbMatch = trimmed.match(
    /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\)$/
  );
  if (srgbMatch) {
    let a = 1;
    if (srgbMatch[4] !== undefined) {
      a = srgbMatch[4].endsWith("%") ? Number(srgbMatch[4].slice(0, -1)) / 100 : Number(srgbMatch[4]);
    }
    return {
      r: Number(srgbMatch[1]) * 255,
      g: Number(srgbMatch[2]) * 255,
      b: Number(srgbMatch[3]) * 255,
      a,
    };
  }
  return null;
}

export function blendOver(fg: Rgba, bg: Rgba): Rgba {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
    g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
    b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
    a,
  };
}

export function relativeLuminance({ r, g, b }: Rgba): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

export function contrastRatio(fg: Rgba, bg: Rgba): number {
  const eff = fg.a < 1 ? blendOver(fg, bg) : fg;
  const l1 = relativeLuminance(eff);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export interface RawDomSnapshot {
  viewport: string;
  width: number;
  height: number;
  isMobile: boolean;
  horizontalOverflowPx: number;
  typeStyles: string[];
  smallTouchTargets: Array<{ label: string; width: number; height: number }>;
  smallMobileInputs: Array<{ label: string; fontSize: number }>;
  missingEnterKeyHint: string[];
  lowContrast: Array<{ text: string; ratio: number; required: number; fg: string; bg: string }>;
  unlabeledInputs: string[];
  unlabeledButtons: string[];
  truncatedText: string[];
  positiveTabIndexCount: number;
  mainCount: number;
  h1Count: number;
  hasLang: boolean;
  hasTitle: boolean;
  hasColorSchemeMeta: boolean;
  redundantDialogRoleCount: number;
  customDialogRoleCount: number;
  uses100VhWithoutDvh: boolean;
  interactiveCount?: number;
  consoleErrors: string[];
  pageErrors: string[];
}

export function evaluateRawSnapshot(raw: RawDomSnapshot): ViewportAudit {
  const findings: AuditFinding[] = [];

  if (raw.horizontalOverflowPx > 1) {
    findings.push({
      rule: "horizontal-overflow",
      severity: "fail",
      message: `Horizontal overflow of ${Math.round(raw.horizontalOverflowPx)}px at ${raw.width}px width.`,
    });
  }

  // Informational unless extreme fragmentation; exact preferred count is a team taste choice.
  const warnTypeCap = raw.isMobile ? 6 : 8;
  const failTypeCap = raw.isMobile ? 10 : 12;
  if (raw.typeStyles.length > failTypeCap) {
    findings.push({
      rule: "type-style-fragmentation",
      severity: "fail",
      message: `${raw.typeStyles.length} distinct type styles detected.`,
      detail: raw.typeStyles.join(" | "),
    });
  } else if (raw.typeStyles.length > warnTypeCap) {
    findings.push({
      rule: "type-style-fragmentation",
      severity: "warn",
      message: `${raw.typeStyles.length} distinct type styles detected.`,
      detail: raw.typeStyles.join(" | "),
    });
  }

  if (raw.smallTouchTargets.length > 0) {
    const min = raw.isMobile ? 44 : 24;
    findings.push({
      rule: "touch-target-size",
      severity: raw.isMobile ? "fail" : "warn",
      message: `${raw.smallTouchTargets.length} interactive target(s) smaller than ${min}×${min}px.`,
      detail: raw.smallTouchTargets.slice(0, 6).map((t) => `${t.label} (${t.width}×${t.height})`).join(", "),
    });
  }

  if (raw.isMobile && raw.smallMobileInputs.length > 0) {
    findings.push({
      rule: "mobile-input-font-size",
      severity: "fail",
      message: `${raw.smallMobileInputs.length} mobile input(s) under 16px (triggers iOS Safari auto-zoom).`,
      detail: raw.smallMobileInputs.map((i) => `${i.label} (${i.fontSize}px)`).join(", "),
    });
  }

  if (raw.isMobile && raw.missingEnterKeyHint.length > 0) {
    findings.push({
      rule: "mobile-enterkeyhint",
      severity: "info",
      message: `${raw.missingEnterKeyHint.length} mobile text input(s) missing enterkeyhint.`,
      detail: raw.missingEnterKeyHint.slice(0, 4).join(", "),
    });
  }

  if (raw.lowContrast.length > 0) {
    findings.push({
      rule: "color-contrast-aa",
      severity: "fail",
      message: `${raw.lowContrast.length} text element(s) below WCAG AA contrast.`,
      detail: raw.lowContrast
        .slice(0, 5)
        .map((c) => `"${c.text}" (${c.ratio.toFixed(2)}:1 < ${c.required}:1)`)
        .join("; "),
    });
  }

  if (raw.unlabeledInputs.length > 0) {
    findings.push({
      rule: "labeled-inputs",
      severity: "fail",
      message: `${raw.unlabeledInputs.length} form control(s) lack an accessible label.`,
      detail: raw.unlabeledInputs.slice(0, 5).join(", "),
    });
  }

  if (raw.unlabeledButtons.length > 0) {
    findings.push({
      rule: "accessible-button-names",
      severity: "fail",
      message: `${raw.unlabeledButtons.length} button/link(s) lack an accessible name.`,
      detail: raw.unlabeledButtons.slice(0, 5).join(", "),
    });
  }

  if (raw.positiveTabIndexCount > 0) {
    findings.push({
      rule: "no-positive-tabindex",
      severity: "fail",
      message: `${raw.positiveTabIndexCount} element(s) use tabindex > 0.`,
    });
  }

  if (raw.mainCount !== 1) {
    findings.push({ rule: "single-main-landmark", severity: "warn", message: `Expected 1 <main> landmark, found ${raw.mainCount}.` });
  }
  if (raw.h1Count < 1) {
    findings.push({ rule: "heading-h1", severity: "warn", message: "Missing <h1> heading." });
  }
  if (!raw.hasLang) {
    findings.push({ rule: "html-lang", severity: "warn", message: "Missing lang attribute on <html>." });
  }
  if (!raw.hasTitle) {
    findings.push({ rule: "page-title", severity: "warn", message: "Missing or empty <title>." });
  }
  if (!raw.hasColorSchemeMeta) {
    findings.push({ rule: "color-scheme-meta", severity: "info", message: 'Missing <meta name="color-scheme"> declaration.' });
  }
  if (raw.redundantDialogRoleCount > 0) {
    findings.push({
      rule: "native-dialog-semantics",
      severity: "warn",
      message: `${raw.redundantDialogRoleCount} <dialog> element(s) include redundant role="dialog" or aria-modal.`,
    });
  }
  if (raw.customDialogRoleCount > 0) {
    findings.push({
      rule: "prefer-native-dialog",
      severity: "info",
      message: `${raw.customDialogRoleCount} custom [role="dialog"] element(s) could use native <dialog>.`,
    });
  }
  if (raw.isMobile && raw.uses100VhWithoutDvh) {
    findings.push({
      rule: "mobile-dvh",
      severity: "warn",
      message: "Stylesheet uses 100vh without 100dvh (can clip behind mobile browser chrome).",
    });
  }
  if (raw.truncatedText.length > 0) {
    findings.push({
      rule: "truncated-text",
      severity: "info",
      message: `${raw.truncatedText.length} clipped/truncated text element(s) observed.`,
      detail: raw.truncatedText.slice(0, 4).join("; "),
    });
  }
  if (raw.pageErrors.length > 0) {
    findings.push({
      rule: "runtime-page-errors",
      severity: "fail",
      message: `${raw.pageErrors.length} uncaught runtime JS error(s).`,
      detail: raw.pageErrors.slice(0, 3).join(" | "),
    });
  }
  if (raw.consoleErrors.length > 0) {
    findings.push({
      rule: "console-errors",
      severity: "warn",
      message: `${raw.consoleErrors.length} console.error message(s).`,
      detail: raw.consoleErrors.slice(0, 3).join(" | "),
    });
  }
  if (raw.interactiveCount === 0 && raw.mainCount === 0 && raw.h1Count === 0) {
    findings.push({
      rule: "empty-or-truncated-render",
      severity: "fail",
      message: "Page has zero interactive controls, no <main>, and no <h1> (likely truncated/broken HTML extraction).",
    });
  }

  return {
    viewport: raw.viewport,
    width: raw.width,
    height: raw.height,
    isMobile: raw.isMobile,
    horizontalOverflowPx: Math.round(raw.horizontalOverflowPx),
    distinctTypeStyles: raw.typeStyles.length,
    typeStyles: raw.typeStyles,
    smallTouchTargetCount: raw.smallTouchTargets.length,
    smallMobileInputCount: raw.smallMobileInputs.length,
    lowContrastCount: raw.lowContrast.length,
    unlabeledInputCount: raw.unlabeledInputs.length,
    unlabeledButtonCount: raw.unlabeledButtons.length,
    truncatedTextCount: raw.truncatedText.length,
    consoleErrorCount: raw.consoleErrors.length,
    pageErrorCount: raw.pageErrors.length,
    findings,
    passed: findings.every((f) => f.severity !== "fail"),
  };
}

export function summarizeDomAudit(viewports: ViewportAudit[]): DomAuditSummary {
  let failCount = 0;
  let warnCount = 0;
  let infoCount = 0;
  for (const vp of viewports) {
    for (const f of vp.findings) {
      if (f.severity === "fail") failCount++;
      else if (f.severity === "warn") warnCount++;
      else infoCount++;
    }
  }
  return { passed: failCount === 0, failCount, warnCount, infoCount, viewports };
}

export function hasFatalRenderFailure(audit: DomAuditSummary): boolean {
  return audit.viewports.some((vp) =>
    vp.findings.some((f) => f.rule === "empty-or-truncated-render" || f.rule === "runtime-page-errors")
  );
}

export function formatAuditForPrompt(audit: DomAuditSummary): string {
  const lines: string[] = [
    `Deterministic DOM audit: ${audit.passed ? "PASS" : "FAIL"} (${audit.failCount} fail, ${audit.warnCount} warn, ${audit.infoCount} info)`,
  ];
  for (const vp of audit.viewports) {
    lines.push(
      `- [${vp.viewport} ${vp.width}×${vp.height}] overflow=${vp.horizontalOverflowPx}px, typeStyles=${vp.distinctTypeStyles}, smallTargets=${vp.smallTouchTargetCount}, lowContrast=${vp.lowContrastCount}, unlabeledInputs=${vp.unlabeledInputCount}`
    );
    for (const f of vp.findings) {
      lines.push(`  * ${f.severity.toUpperCase()} (${f.rule}): ${f.message}${f.detail ? ` — ${f.detail}` : ""}`);
    }
  }
  return lines.join("\n");
}
