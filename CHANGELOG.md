# Changelog

All notable changes to **Tailwind Pastel** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-10-24

### Fixed

- Editing long helper calls or multiline class attributes no longer drops nearby highlights. Structural edits reparse the document instead of relying on a fixed line window.
- Document edits refresh all visible split editors.
- Position mapping uses the document API, including files with CR-only line endings.
- Unfinished nested helper calls reuse parenthesis scans instead of repeatedly reading the same suffix; helpers with many string arguments no longer use argument spreading.
- Classify `drop-shadow-sm`, `drop-shadow-xl`, and other extended two-segment keywords by their category prefix.

### Changed

- Create decorations only for visible lines and a 20-line margin; reuse them while scrolling within that margin.
- Share parsing and debounce state per document, skip unchanged paints, and merge bounded bursts of edits inside the same token before copying and shifting cached tokens once.
- Remove cached document text and redundant line-start scans. Reuse unaffected tokens for equal-length edits and release caches when documents are hidden, closed, or highlighting is disabled.
- Stream extraction matches and fragments to avoid collecting and sorting all candidates.
- Skip highlighting above 2,097,152 UTF-16 source code units or 200,000 class tokens, and cap each editor at 4,000 decoration ranges with visible lines taking priority over padding.

### Added

- Regression tests and a repeatable mock API benchmark via `npm test` and `npm run benchmark`.

## [0.0.2] - 2026-05-05

### Changed

- `Tailwind Pastel: Inspect Class at Cursor` is no longer registered as a user-facing command. The same information is now exposed as a hover, but only when the extension is running in Development Host (debug) mode — production users won't see it as noise.

### Removed

- The full-class underline decoration. Only the anchor (and variant prefix, when present) is colored now — classes are no longer underlined.
- `withAlpha` color helper — unused after the underline removal.

## [0.0.1] - 2026-05-03

### Added

- Initial release.
- Category-based highlighting for Tailwind utility classes across six groups: **Layout**, **Box**, **Typography**, **Surface**, **Motion**, **Other**.
- Two-layer decoration per token:
    - **Anchor** — the prefix that determines the category (e.g. `bg` in `bg-red-500`) gets the category color in bold.
    - **Variant** — modifier prefixes (`hover:`, `md:`, `dark:`, `!`, leading `-`) get the same color at normal weight, forming a natural typographic hierarchy with the bold anchor.
- CSS custom property highlighting — `--xxx` identifiers inside arbitrary values (e.g. `bg-[var(--brand)]`) get a distinct cool tone (slate-300) so they stand out from utility names.
- Variant-aware classification — strips variant prefixes (`md:`, `hover:`, `dark:`), `!important`, and negative `-` markers before category lookup.
- Arbitrary value support — bracket contents (`w-[calc(100%-2rem)]`, `bg-[#1a1a1a]`) tokenize correctly even with spaces or colons inside.
- Class string detection from:
    - Attributes: `class`, `className`, `ngClass`, `class:list`, plus their `[bracket]` Angular forms.
    - Helpers: `clsx`, `cn`, `cx`, `cva`, `tw`, `twMerge`, `twJoin`, `classNames`, `classnames` — including namespaced (`lib.cn(...)`) and tagged template (`` cn`...` ``) calls.
- Setting `tailwindPastel.enabled` (boolean, default `true`).
- Commands:
    - `Tailwind Pastel: Toggle Highlighting` — flip the enabled setting (workspace target if defined, otherwise global).
    - `Tailwind Pastel: Inspect Class at Cursor` — show the category of the token under the cursor in the status bar.
- Supported languages: TypeScript React, JavaScript React, HTML, Vue, Svelte, Astro.
- Performance:
    - Debounced re-highlighting (150ms) on document changes.
    - Document-level token cache keyed by `TextDocument.version`.
    - Windowed incremental rescan for single-line edits — only the affected ±5 lines are re-extracted, the rest of the cache is shifted by the change delta.

[0.1.0]: https://github.com/juncha9/tailwind-pastel/releases/tag/v0.1.0
[0.0.2]: https://github.com/juncha9/tailwind-pastel/releases/tag/v0.0.2
[0.0.1]: https://github.com/juncha9/tailwind-pastel/releases/tag/v0.0.1
