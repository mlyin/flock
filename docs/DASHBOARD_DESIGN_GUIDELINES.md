# Dashboard Design Guidelines

> **Archetype:** Calm Analytical & Fintech Clarity (Stripe / Mercury style) with Bill.com-grade action safety  
> **Accessibility:** Hybrid **WCAG 2.2 AAA / AA**  
> **Mobile:** Full Mobile Parity (**Apple HIG** + **Google Material Design 3**)  
> **Theming:** Light & Dark mode required from Day 1 via semantic design tokens

---

## 1. Visual Hierarchy & Dashboard UX Principles

1. **Calm, moderate density:** Use clean neutral surfaces and crisp typographic hierarchy so KPIs, financial figures, status badges, and charts stand out without visual clutter.
2. **Progressive disclosure:** Keep 3–5 actionable KPIs or the primary work view above the fold; move deep details, audit logs, and secondary configuration into slide-over drawers or detail routes.
3. **Keyboard-first workflows:** Provide a global command bar (`⌘K` / `Ctrl+K` or `/`), predictable `Tab` order, `Esc` to dismiss overlays, and visible shortcut hints on desktop.
4. **Numeric precision & tables:**
   - Apply `font-variant-numeric: tabular-nums` to all currency values, metrics, percentages, counts, and timestamps.
   - Right-align numeric/currency columns; left-align text columns.
   - Include sticky table headers, explicit active filter pills with one-click clear, and contextual bulk-action bars that appear only on selection.
5. **Complete system states (required on every view):**
   - **Loading:** Layout-matched skeleton placeholders to prevent layout shift.
   - **Empty:** Clear explanation + primary action (create, import, or reset filters).
   - **Partial / Stale:** Explicit timestamp or inline notice when data is partial or unverified.
   - **Error:** Plain-language explanation + non-destructive retry button.
6. **Safe financial & irreversible actions:**
   - Inline validation before submission.
   - Undo snackbar for reversible operations.
   - Explicit summary confirmation dialog (amount, recipient, count, impact) before irreversible actions (payments, deletions, bulk approvals) with audit timestamps.

---

## 2. Accessibility — Hybrid WCAG 2.2 AAA / AA

| Requirement | Standard | Rule |
|---|---|---|
| **Primary text & data contrast** | WCAG 2.2 **AAA** (1.4.6) | **≥ 7:1** for body copy, table cells, KPI/financial numbers, input values, and critical alerts (in both Light & Dark modes). |
| **Secondary text & large headings** | WCAG 2.2 **AA** (1.4.3) | **≥ 4.5:1** for secondary metadata, captions, muted labels, badges, and large text (≥ 24px regular / ≥ 18.67px bold). |
| **Non-text UI & charts** | WCAG 2.2 **AA** (1.4.11) | **≥ 3:1** for input borders, checkboxes, switches, active icons, focus indicators, and chart series. |
| **Non-color encoding** | WCAG 2.2 **A** (1.4.1) | Never use color alone to convey status; always pair with an icon and/or explicit text label. |
| **Focus appearance** | WCAG 2.2 **AAA** (2.4.13) | Visible `:focus-visible` ring `≥ 2px` thick with `≥ 2px` offset and `≥ 3:1` contrast change; never obscured by sticky headers (`scroll-margin`). |
| **Touch target size** | WCAG 2.2 **AAA** (2.5.5) + M3/HIG | **≥ 48×48px** hit area on touch viewports with **≥ 8px** spacing between targets. |
| **Readability & zoom** | WCAG 2.2 **AAA** (1.4.8 / 1.4.10) | Prose capped at `65–80ch`, `line-height >= 1.5`, zero horizontal page overflow at **200% zoom** and `320px` width. |
| **Motion** | WCAG 2.2 **AAA** (2.3.3) | Respect `prefers-reduced-motion: reduce` for all non-essential transitions and animations. |
| **Semantics & screen readers** | WCAG 2.2 **AA** | Native `<button>`, `<a href>`, `<label>`, `<th scope="col|row">`, ARIA landmarks (`<header>`, `<nav>`, `<main>`), focus-trapped modals, and `aria-live="polite"` for async updates/toasts. |

---

## 3. Full Mobile Parity — Unified Apple HIG + Google Material 3

### Breakpoints & Adaptive Navigation (Material 3 Window Size Classes + HIG)

| Viewport Class | Width | Primary Navigation | Layout Pattern |
|---|---|---|---|
| **Compact (Phone)** | `< 600px` | Bottom Navigation Bar (max 4–5 items in thumb zone) | Single-column, stacked cards, bottom sheets for filters & secondary flows |
| **Medium (Tablet Portrait / Fold)** | `600–839px` | Collapsible Navigation Rail | 2-column responsive grid, slide-over detail sheet |
| **Expanded (Desktop / Tablet Landscape)** | `≥ 840px` | Persistent Left Sidebar | Multi-column dashboard, master-detail split, sticky table views |

### Mobile Ergonomics Rules
- **Unified `48×48px` touch targets** (`min-h-12 min-w-12`) with `≥ 8px` (`gap-2`) separation satisfy Google M3 (`48dp`), Apple HIG (`44pt`), and WCAG 2.2 AAA (`44px`) simultaneously.
- **Full workflow parity:** Create, filter, search, inspect, and approve workflows must work end-to-end on mobile — no desktop-only dead ends.
- **Table-to-card transformation:** Convert wide multi-column tables (`≥ 4` columns) into scannable stacked cards below `640px` (title + primary metric + status badge top-right + thumb-zone action).
- **Dynamic Type & safe areas:** Use `rem` typography, never lock text containers to fixed `px` heights, enforce `≥ 16px` (`text-base`) on mobile `<input>` fields to prevent iOS Safari auto-zoom, and honor `env(safe-area-inset-*)`.

---

## 4. Semantic Design Tokens (Light & Dark Mode from Day 1)

All components must consume semantic CSS custom properties rather than raw color values so Light and Dark modes stay contrast-compliant by construction:

```css
/* Example semantic token contract (verify exact hex pairs to >=7:1 / >=4.5:1 / >=3:1) */
:root {
  --bg-canvas: #f8fafc;
  --bg-surface: #ffffff;
  --bg-surface-elevated: #ffffff;
  --bg-subtle: #f1f5f9;

  --border-subtle: #cbd5e1;
  --border-strong: #64748b;      /* >= 3:1 against --bg-surface */

  --text-primary: #0f172a;       /* >= 15:1 AAA against --bg-surface */
  --text-secondary: #475569;     /* >= 7.0:1 AAA against --bg-surface */
  --text-inverse: #ffffff;

  --accent-primary: #1d4ed8;     /* >= 6.7:1 against --bg-surface; >= 6.7:1 white text */
  --focus-ring: #1d4ed8;

  --status-success-fg: #166534;  /* >= 7.1:1 AAA */
  --status-warning-fg: #92400e;  /* >= 7.2:1 AAA */
  --status-error-fg: #991b1b;    /* >= 8.2:1 AAA */
}

[data-theme="dark"] {
  --bg-canvas: #0b1120;
  --bg-surface: #111827;
  --bg-surface-elevated: #1f2937;
  --bg-subtle: #1e293b;

  --border-subtle: #334155;
  --border-strong: #94a3b8;      /* >= 3:1 against --bg-surface */

  --text-primary: #f8fafc;       /* >= 16:1 AAA against --bg-surface */
  --text-secondary: #cbd5e1;     /* >= 11:1 AAA against --bg-surface */
  --text-inverse: #0f172a;

  --accent-primary: #60a5fa;
  --focus-ring: #93c5fd;

  --status-success-fg: #86efac;  /* >= 11:1 AAA */
  --status-warning-fg: #fcd34d;  /* >= 12:1 AAA */
  --status-error-fg: #fca5a5;    /* >= 9.4:1 AAA */
}
```

---

## 5. Component & PR Implementation Checklist

- [ ] **Tokens only:** Zero raw hex or hardcoded light/dark utility classes (`bg-white`, `text-slate-900`, etc.) in feature components.
- [ ] **Dual-theme contrast:** Primary text/data ≥ 7:1 (AAA), secondary text ≥ 4.5:1 (AA), interactive borders/icons ≥ 3:1 in both Light and Dark themes.
- [ ] **Numbers:** All currency, counts, percentages, and timestamps use `tabular-nums` and right alignment in tables.
- [ ] **Status badges:** Always pair color with an icon and/or text label.
- [ ] **Mobile targets:** Interactive elements on `< 600px` / coarse pointer have `≥ 48×48px` hit areas and `≥ 8px` spacing.
- [ ] **Mobile inputs & zoom:** Inputs are `≥ 16px`, layout has zero horizontal scroll at `320px` and `200%` zoom, and safe-area insets are applied.
- [ ] **Responsive tables:** Wide tables adapt cleanly to stacked cards on mobile.
- [ ] **Overlays & keyboard:** Modals/drawers trap focus, dismiss on `Esc`, return focus on close, and use bottom sheets on mobile.
- [ ] **System states:** Loading (skeleton), Empty, Partial/Stale, and Error states are all implemented.
- [ ] **Motion:** Non-essential animations disabled under `prefers-reduced-motion: reduce`.

---

## 6. Automated QA & CI Gates

Enforce these checks in CI before merging UI/dashboard changes:

1. **Static Accessibility Linting:**
   - Enable `eslint-plugin-jsx-a11y` (recommended/strict) with zero errors.
   - Enforce design-token usage (forbid hardcoded light/dark color utilities outside the token theme file).
2. **Automated `axe-core` Checks (Playwright / Vitest):**
   - Run `@axe-core/playwright` on every key dashboard route in **both Light and Dark modes** with tags `['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']`, plus targeted `color-contrast-enhanced` (AAA 7:1) assertions on primary text, tables, and KPI values.
3. **Responsive & Touch-Target Assertions (Playwright):**
   - Test across `375×812` (iOS Compact), `412×915` (Android Compact), `768×1024` (Medium), and `1440×900` (Expanded).
   - Assert `document.documentElement.scrollWidth <= window.innerWidth` (zero unintended horizontal overflow) at both `100%` and `200%` zoom.
   - Assert every visible interactive element (`button, a, input, select, [role="button"]`) on mobile viewports has bounding box `width >= 44 && height >= 44` (target `48×48`) and non-overlapping spacing.
4. **Keyboard & Focus Smoke Tests:**
   - Assert every interactive control receives visible `:focus-visible` styling on `Tab` traversal and that modals trap focus and restore focus on `Esc`.
5. **Lighthouse CI:**
   - Gate Accessibility score at **`>= 98`** in both Light and Dark themes.
