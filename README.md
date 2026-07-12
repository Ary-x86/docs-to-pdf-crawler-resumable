# Docs to PDF Crawler

A flexible Node.js tool that crawls any documentation website and generates comprehensive PDF files. Perfect for creating offline documentation, archiving, or using as context for AI tools like Claude.

> **This fork adds a resumable temp-PDF cache.** When a run already produced per-page temp PDFs, you can reuse them instead of re-rendering — automatically, per-depth, or by comparing the live page against the cached one and choosing interactively. See [Resumable cache](#resumable-cache-this-fork). Forked from [maximilian-V/docs-to-pdf-crawler](https://github.com/maximilian-V/docs-to-pdf-crawler) (MIT).

## Features

- 🕷️ Automatic discovery and crawling of documentation pages
- 🎯 Dynamic domain support - works with any documentation site
- 📄 Individual PDF generation for each page
- 📚 Merges all PDFs into a single comprehensive document
- 🎨 Custom CSS for optimized PDF rendering
- 🔧 Configurable crawl depth, patterns, and selectors
- 🧹 Automatic cleanup of temporary files
- ♻️ **Resumable cache: reuse already-rendered temp PDFs (`--use-cache`, `--smart`, `--keep-temp`)**

## Installation

```bash
npm install
```

## Usage

### Basic Usage

```bash
node docs-crawler.js --url <documentation-url>
```

### Examples

#### Crawl any documentation site:
```bash
node docs-crawler.js --url https://docs.example.com
```

#### Specify output filename:
```bash
node docs-crawler.js --url https://docs.example.com --output my-docs.pdf
```

#### Limit crawl depth:
```bash
node docs-crawler.js --url https://docs.example.com --depth 3
```

#### Include only specific sections:
```bash
node docs-crawler.js --url https://docs.example.com --include /api/ /reference/
```

#### Exclude certain sections:
```bash
node docs-crawler.js --url https://docs.example.com --exclude /blog/ /changelog/
```

#### Custom content selector:
```bash
node docs-crawler.js --url https://docs.example.com --selector "article.documentation"
```

#### Adjust request delay:
```bash
node docs-crawler.js --url https://docs.example.com --wait 2000
```

### Command Line Options

| Option | Alias | Description | Default |
|--------|-------|-------------|---------|
| `--url` | `-u` | Starting URL to crawl (required) | - |
| `--output` | `-o` | Output PDF filename | `<domain>-documentation.pdf` |
| `--depth` | `-d` | Maximum crawl depth | 5 |
| `--include` | `-i` | URL patterns to include (can be repeated) | [] |
| `--exclude` | `-e` | URL patterns to exclude (can be repeated) | [] |
| `--selector` | `-s` | CSS selector for main content | `main, article, .content, .documentation, body` |
| `--wait` | `-w` | Wait time between requests (ms) | 1000 |
| `--use-cache` | | Reuse existing temp PDFs instead of re-rendering. Optional depth spec (`all`, `1,4`, `2-5`, `1,3-5`). Implies `--keep-temp` | off |
| `--smart` | | Interactive: compare live page vs cached PDF and choose per page / depth / all. Implies `--keep-temp` | off |
| `--keep-temp` | | Keep `temp-pdfs/` after merging (so renders can be reused later) | off |

## Resumable cache (this fork)

Every page is rendered to an individual PDF in `temp-pdfs/` before the final merge. This fork lets you **reuse those temp PDFs** on a later run instead of re-rendering every page — useful when a previous run was interrupted, or when you only need to refresh part of a large site.

The crawler still visits each page (that is how it discovers links and keeps the crawl complete); the cache only controls whether a page's PDF is **re-rendered** or the **existing one is kept**.

### Modes

**1. Default (no flag) — never interrupts, just warns.**
The normal command behaves exactly as before: every page is rendered fresh. If a temp PDF already existed for a page, you get a warning at that moment, plus a summary at the end listing each file and when the *old* temp PDF was generated:

```
⚠  Pre-existing cached temp PDFs were found and regenerated
   (run again with --use-cache or --smart to reuse them next time):
   somepage.pdf (12-07-2026 02:20:14), otherpage.pdf (12-07-2026 02:21:03)
```

Safe to leave running unattended — it never stops to ask anything.

**2. `--use-cache [spec]` — non-interactive reuse.**
Reuse the existing temp PDF for any page that already has one, without re-rendering. The optional depth spec limits *which* depths reuse the cache; pages at other depths are rendered fresh (and warned about as in the default mode).

| Spec | Meaning |
|------|---------|
| `--use-cache` or `--use-cache all` | Reuse cached PDFs at every depth |
| `--use-cache 1,4` | Reuse only at depths 1 and 4 |
| `--use-cache 2-5` | Reuse at depths 2 through 5 |
| `--use-cache 0,2-4` | Reuse at depth 0 and depths 2–4 |

```bash
# Interrupted at depth 2 last time? Reuse depths 0–1, render the rest.
node docs-crawler.js --url https://docs.example.com --use-cache 0-1
```

**3. `--smart` — interactive, page-by-page comparison.**
For each page that already has a cached temp PDF, the crawler opens **the live page in your default browser** and **the cached PDF in your default viewer**, then asks what to use. This is for deciding when documentation has changed online and you want to pick the newer or the older (cached) version.

```
⚠  A cached version already exists for this page.
   URL:    https://docs.example.com/guide/setup
   Depth:  1
   Cached: docs_example_com_guide_setup.pdf
           (rendered 12-07-2026 02:20:14)

   Opened for you to compare:
     • the LIVE page in your web browser
     • the CACHED PDF in your default viewer

   What should I use?
     [n]   NEW    – re-render        (this page only)   [default]
     [c]   CACHED – keep cached      (this page only)
     [nd]  NEW    – for every page at THIS depth (1)
     [cd]  CACHED – for every page at THIS depth (1)
     [N]   NEW    – for ALL remaining pages
     [C]   CACHED – for ALL remaining pages
   Choice [n/c/nd/cd/N/C] (default n):
```

- Lowercase `n`/`c` decide **only the current page**, then the next cached page asks again.
- `nd`/`cd` decide the whole **current depth** — you are asked again when a new depth begins.
- Uppercase `N`/`C` decide **all remaining pages** at once (no more prompts).

`--smart` needs an interactive terminal. Without a TTY it falls back to rendering fresh.

### Keeping the cache

Reuse only works if the temp PDFs still exist. `--use-cache` and `--smart` both **keep `temp-pdfs/` after merging** automatically. For a normal run, add `--keep-temp` if you want to preserve the temp PDFs for a future cached run. (If a run is interrupted with Ctrl-C before the merge finishes, the temp PDFs are left in place regardless.)

## How It Works

The crawler:
1. Starts from the provided URL
2. Discovers all linked pages within the same domain
3. Respects the configured depth limit
4. Applies include/exclude patterns to filter URLs
5. Generates individual PDFs with custom CSS for better rendering
6. Merges all PDFs into a single document with a table of contents
7. Cleans up temporary files

## Output

- Individual PDFs are temporarily stored in `temp-pdfs/`
- Final merged PDF is saved with the specified filename
- Temporary files are automatically cleaned up — unless `--keep-temp`, `--use-cache`, or `--smart` is used, which preserve `temp-pdfs/` so the renders can be reused later

## Use Cases

- **Offline Documentation**: Create PDF versions of online documentation
- **AI Context**: Generate comprehensive documentation PDFs for use with AI assistants like Claude
- **Archiving**: Preserve documentation at a specific point in time
- **Sharing**: Distribute documentation to team members without internet access

## Requirements

- Node.js 14+
- Chrome/Chromium (automatically downloaded by Puppeteer)

## License

MIT