# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

A flexible documentation crawler that converts any website's documentation into a comprehensive PDF file. The tool is designed to work with any documentation site and is particularly useful for creating offline documentation or AI context files.

This is a fork of [maximilian-V/docs-to-pdf-crawler](https://github.com/maximilian-V/docs-to-pdf-crawler) (MIT). The fork adds a **resumable temp-PDF cache** so already-rendered pages can be reused instead of re-crawled/re-rendered.

## Key Components

- **docs-crawler.js**: Universal documentation crawler
  - Accepts command-line arguments for full configurability
  - Supports custom URL patterns (include/exclude)
  - Configurable crawl depth and content selectors
  - Automatic domain detection and output naming
  - Rate limiting with configurable wait times
  - Works with any documentation website
  - **Resumable cache** (`--use-cache`, `--smart`, `--keep-temp`) — see below
  - Exports the `DocsCrawler` class; the CLI only runs under `require.main === module`, so the class is importable for tests

## Resumable cache (this fork)

Each page is rendered to a per-page PDF in `temp-pdfs/` before merging. The cache controls whether a page is **re-rendered** or its **existing temp PDF is reused**. The crawler still visits every page (needed for link discovery), so the crawl stays complete regardless of the cache mode.

- **Default (no flag):** always render fresh; if a temp PDF already existed, warn at that moment and print an end-of-run summary listing each file with the *old* PDF's timestamp (`DD-MM-YYYY HH:MM:SS`). Never blocks/prompts.
- **`--use-cache [spec]`:** non-interactive reuse of existing temp PDFs. Optional depth spec: `all` (default) / list `1,4` / range `2-5` / mix `1,3-5`. Depths outside the spec are rendered fresh (and warned). Implies `--keep-temp`.
- **`--smart`:** interactive. For each already-cached page, opens the live page (default browser) and the cached PDF (default viewer), then prompts: use NEW vs CACHED, scoped to this page (`n`/`c`), this depth (`nd`/`cd`), or all remaining pages (`N`/`C`). Requires a TTY (falls back to render-fresh otherwise). Implies `--keep-temp`.
- **`--keep-temp`:** keep `temp-pdfs/` after merging so renders can be reused later (implied by the two modes above).

Key implementation points in `docs-crawler.js`:
- `parseDepthSpec()` / `depthInCacheSpec()` — depth-spec parsing.
- `resolveCacheAction()` — returns `'render'` or `'reuse'` per page; records `cacheRegenerated` / `cacheReused`.
- `promptSmartDecision()` — interactive prompt + `openExternally()` (xdg-open/open/start) for browser & PDF; decision scope stored in `smartGlobalDecision` / `smartDepthDecisions`.
- The crawl loop renders only when `action === 'render'`, but always pushes the page into `pdfPaths` for the merge.
- `mergePDFs()` skips `cleanup()` when `keepTemp` is set.

## Common Commands

### Run the documentation crawler
```bash
# Basic usage
node docs-crawler.js --url https://docs.example.com

# With options
node docs-crawler.js --url https://docs.example.com --depth 3 --output my-docs.pdf --wait 2000

# Reuse existing temp PDFs (resume): all depths, or a depth spec
node docs-crawler.js --url https://docs.example.com --use-cache
node docs-crawler.js --url https://docs.example.com --use-cache 0-1

# Interactively pick cached vs freshly rendered per page/depth/all
node docs-crawler.js --url https://docs.example.com --smart
```

### Install dependencies
```bash
npm install
```

## Architecture

The project uses:
1. **Puppeteer** for headless browser automation and PDF generation
2. **pdf-lib** for merging individual PDFs into a single document
3. **yargs** for command-line argument parsing
4. URLs are crawled recursively up to the specified depth
5. PDFs are temporarily stored in `temp-pdfs/` before merging
6. Custom CSS is injected to hide navigation elements and optimize for PDF

## Development Notes

- The crawler respects the same-origin policy and only crawls within the provided domain
- Include/exclude patterns are applied to filter URLs during crawling
- The script handles errors gracefully and continues with other pages if one fails
- Temporary files are automatically cleaned up after merging, unless `--keep-temp`, `--use-cache`, or `--smart` is set (those preserve `temp-pdfs/` for reuse)