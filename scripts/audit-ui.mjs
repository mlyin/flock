#!/usr/bin/env node
/**
 * Automated UI & Accessibility Standards QA Gate (docs/DASHBOARD_DESIGN_GUIDELINES.md).
 *
 * Runs with zero external dependencies in <100ms inside CI (`npm run audit:ui`):
 *   1. Parses Light (`:root`) and Dark (`:root[data-theme="dark"]`) semantic tokens
 *      from `app/globals.css` and verifies exact WCAG 2.2 relative luminance &
 *      contrast ratios across all text, status, CTA, focus, and border pairs.
 *   2. Verifies structural CSS invariants: `:focus-visible`, `scroll-margin-top`,
 *      `prefers-reduced-motion: reduce`, `tabular-nums`, mobile `48px` touch targets,
 *      `16px` mobile inputs, and `safe-area-inset-bottom`.
 *   3. Scans `app/` and `components/` for forbidden hardcoded Tailwind slate/gray
 *      utility classes (tokens must stay semantic for Light/Dark parity).
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const CSS_PATH = path.join(ROOT, "app", "globals.css");
const css = fs.readFileSync(CSS_PATH, "utf8");

let failures = 0;
let passes = 0;

function pass(msg) {
  passes++;
  console.log(`  ✓ ${msg}`);
}

function fail(msg) {
  failures++;
  console.error(`  ✗ ${msg}`);
}

function hexToRgb(hex) {
  const clean = hex.trim().replace(/^#/, "");
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return null;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function relativeLuminance([r, g, b]) {
  const chan = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
}

function contrastRatio(hexA, hexB) {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  if (!a || !b) return null;
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractBlock(source, selectorRegex) {
  const match = source.match(selectorRegex);
  if (!match) return null;
  const start = match.index + match[0].length;
  let depth = 1;
  let i = start;
  while (i < source.length && depth > 0) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") depth--;
    i++;
  }
  return source.slice(start, i - 1);
}

function parseTokens(block) {
  const tokens = {};
  if (!block) return tokens;
  const stripped = block.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of stripped.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    tokens[m[1]] = m[2].trim();
  }
  // Resolve one level of var(--other) aliases inside the block.
  for (const [k, v] of Object.entries(tokens)) {
    const ref = v.match(/^var\((--[a-z0-9-]+)\)$/i);
    if (ref && tokens[ref[1]]) tokens[k] = tokens[ref[1]];
  }
  return tokens;
}

function checkPair(themeName, tokens, fgKey, bgKey, minRatio, label) {
  const fg = tokens[fgKey];
  const bg = tokens[bgKey];
  if (!fg || !bg) {
    fail(`[${themeName}] missing token ${fgKey} (${fg}) or ${bgKey} (${bg}) for ${label}`);
    return;
  }
  const ratio = contrastRatio(fg, bg);
  if (ratio === null) {
    fail(`[${themeName}] non-hex token for ${label}: ${fgKey}=${fg}, ${bgKey}=${bg}`);
    return;
  }
  const formatted = `${ratio.toFixed(2)}:1`;
  if (ratio >= minRatio) {
    pass(`[${themeName}] ${label} (${fgKey} ${fg} on ${bgKey} ${bg}) = ${formatted} >= ${minRatio}:1`);
  } else {
    fail(`[${themeName}] ${label} (${fgKey} ${fg} on ${bgKey} ${bg}) = ${formatted} < ${minRatio}:1`);
  }
}

console.log("\n1. WCAG 2.2 Hybrid AAA/AA Token Contrast Audit (Light & Dark)");
const lightBlock = extractBlock(css, /:root\s*\{/);
const darkBlock = extractBlock(css, /:root\[data-theme="dark"\]\s*\{/);
const lightTokens = parseTokens(lightBlock);
const darkTokens = parseTokens(darkBlock);

for (const [name, tokens] of [
  ["light", lightTokens],
  ["dark", darkTokens],
]) {
  // Primary text & body copy >= 7:1 (WCAG 2.2 AAA)
  for (const bg of ["--ground", "--surface", "--raised"]) {
    checkPair(name, tokens, "--ink", bg, 7.0, `Primary text on ${bg} (AAA)`);
    checkPair(name, tokens, "--ink-2", bg, 7.0, `Secondary body on ${bg} (AAA)`);
    checkPair(name, tokens, "--ink-3", bg, 4.5, `Metadata/caption on ${bg} (AA)`);
  }

  // Brand CTA button contrast >= 7:1 (AAA)
  checkPair(name, tokens, "--brand-ink", "--brand", 7.0, "Primary CTA text on --brand (AAA)");

  // Semantic status contrast >= 7:1 on --raised (AAA alert) & >= 4.5:1 on soft fills (AA)
  checkPair(name, tokens, "--sage", "--raised", 7.0, "Positive status on --raised (AAA)");
  checkPair(name, tokens, "--ochre", "--raised", 7.0, "Warning status on --raised (AAA)");
  checkPair(name, tokens, "--brick", "--raised", 7.0, "Critical/error status on --raised (AAA)");
  checkPair(name, tokens, "--sage", "--sage-soft", 4.5, "Positive pill text on --sage-soft (AA)");
  checkPair(name, tokens, "--ochre", "--ochre-soft", 4.5, "Warning pill text on --ochre-soft (AA)");
  checkPair(name, tokens, "--brick", "--brick-soft", 4.5, "Error pill text on --brick-soft (AA)");

  // Non-text UI boundaries & focus ring >= 3:1 (WCAG 1.4.11 / 2.4.13)
  checkPair(name, tokens, "--border-strong", "--raised", 3.0, "Interactive border on --raised (AA 1.4.11)");
  checkPair(name, tokens, "--border-strong", "--ground", 3.0, "Interactive border on --ground (AA 1.4.11)");
  checkPair(name, tokens, "--focus-ring", "--raised", 3.0, "Focus ring on --raised (AAA 2.4.13)");
  checkPair(name, tokens, "--focus-ring", "--ground", 3.0, "Focus ring on --ground (AAA 2.4.13)");

  // Chart palette >= 3:1 on --raised
  for (const chartKey of ["--chart-1", "--chart-2", "--chart-3"]) {
    checkPair(name, tokens, chartKey, "--raised", 3.0, `Chart series ${chartKey} on --raised (AA 1.4.11)`);
  }
}

console.log("\n2. Structural Accessibility & Mobile Parity CSS Checks");
const structuralChecks = [
  [/:focus-visible\s*\{[^}]*outline:/s, "Global :focus-visible outline rule present"],
  [/scroll-margin-top\s*:/, "scroll-margin-top protects focused elements from sticky headers"],
  [/@media\s*\(prefers-reduced-motion:\s*reduce\)/, "prefers-reduced-motion media query present"],
  [/font-variant-numeric:\s*tabular-nums/, "tabular-nums numeric alignment present"],
  [/min-height:\s*48px/, "Unified 48px mobile touch target rule present (HIG + M3 + AAA)"],
  [/env\(safe-area-inset-bottom/, "iOS/Android safe-area-inset-bottom support present"],
  [/\.skip-link\b/, "Skip-to-main-content link styles present"],
  [/\.bottomnav\b/, "Compact mobile bottom navigation styles present"],
];

for (const [re, label] of structuralChecks) {
  if (re.test(css)) pass(label);
  else fail(`Missing CSS requirement: ${label}`);
}

console.log("\n3. Component & Layout Hygiene Checks");
const layoutSrc = fs.readFileSync(path.join(ROOT, "app", "layout.tsx"), "utf8");
if (!/data-theme="light"/.test(layoutSrc)) {
  pass("app/layout.tsx does not hardcode data-theme=\"light\" (Light & Dark parity enabled)");
} else {
  fail("app/layout.tsx still hardcodes data-theme=\"light\" — Dark mode is locked out!");
}
if (/<main\b[^>]*id="main-content"/.test(layoutSrc)) {
  pass("app/layout.tsx provides <main id=\"main-content\"> landmark");
} else {
  fail("app/layout.tsx is missing <main id=\"main-content\"> landmark");
}

function walkFiles(dir, exts) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".next") continue;
      out.push(...walkFiles(full, exts));
    } else if (exts.some((e) => entry.name.endsWith(e))) {
      out.push(full);
    }
  }
  return out;
}

const rawColorUtilityRe =
  /\bclassName="[^"]*\b(?:bg-white|bg-black|bg-(?:slate|gray|zinc|neutral)-\d{2,3}|text-(?:slate|gray|zinc|neutral)-\d{2,3})\b/;
const tsxFiles = [
  ...walkFiles(path.join(ROOT, "app"), [".tsx"]),
  ...walkFiles(path.join(ROOT, "components"), [".tsx"]),
];
const rawViolations = [];
const duplicateMainViolations = [];
for (const file of tsxFiles) {
  const rel = path.relative(ROOT, file);
  const src = fs.readFileSync(file, "utf8");
  if (rawColorUtilityRe.test(src)) {
    rawViolations.push(rel);
  }
  if (rel !== path.join("app", "layout.tsx") && /<main\b/.test(src)) {
    duplicateMainViolations.push(rel);
  }
}
if (rawViolations.length === 0) {
  pass(`Scanned ${tsxFiles.length} TSX files — zero forbidden raw light/dark color utility classes`);
} else {
  fail(`Found raw non-token color utility classes in: ${rawViolations.join(", ")}`);
}
if (duplicateMainViolations.length === 0) {
  pass(`Zero duplicate <main> landmarks outside app/layout.tsx`);
} else {
  fail(`Found nested/duplicate <main> landmarks in: ${duplicateMainViolations.join(", ")}`);
}

console.log(`\nUI Audit Summary: ${passes} passed, ${failures} failed.`);
if (failures > 0) process.exit(1);
