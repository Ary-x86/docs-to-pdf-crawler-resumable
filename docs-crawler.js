const puppeteer = require('puppeteer');
const fs = require('fs').promises;
const path = require('path');
const { spawn } = require('child_process');
const readlinePromises = require('readline/promises');
const { PDFDocument } = require('pdf-lib');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');

class DocsCrawler {
    constructor(options = {}) {
        this.startUrl = options.url;
        this.domain = options.domain || this.extractDomain(options.url);
        this.outputName = options.output || `${this.domain}-documentation.pdf`;
        this.maxDepth = options.depth || 5;
        this.includePatterns = options.include || [];
        this.excludePatterns = options.exclude || [];
        this.selector = options.selector || 'main, article, .content, .documentation, body';
        this.waitTime = options.wait || 1000;

        // --- Resumable cache options (this fork) ---
        // --use-cache [spec]  reuse existing temp PDFs instead of re-rendering.
        //   spec: undefined/"" / "all" => every depth; "1,4" => depths 1 and 4;
        //         "2-5" => depths 2..5; "1,3-5" => a mix. Depths outside the spec
        //         are rendered fresh (and warned about, like the default mode).
        const rawUseCache = options['use-cache'];
        this.useCacheEnabled = rawUseCache !== undefined;
        this.useCacheSpec = this.useCacheEnabled ? this.parseDepthSpec(rawUseCache) : null;
        // --smart  interactive: compare live page vs cached PDF and choose per
        //   page / per depth / for all remaining pages.
        this.smart = !!options.smart;
        // Keep temp-pdfs/ so renders can be reused on later runs. Implied by the
        // cache modes (deleting a cache you just used/created makes no sense).
        this.keepTemp = !!options['keep-temp'] || this.useCacheEnabled || this.smart;

        // Cache bookkeeping / interactive decision state
        this.cacheRegenerated = []; // {file, time} existing cache that was re-rendered
        this.cacheReused = [];      // {file, time} existing cache that was kept
        this.smartGlobalDecision = null;        // 'cached' | 'new'  (applies to all)
        this.smartDepthDecisions = new Map();   // depth -> 'cached' | 'new'

        this.visitedUrls = new Set();
        this.urlsToVisit = [];
        this.pdfPaths = [];
        this.outputDir = path.join(__dirname, 'temp-pdfs');
    }

    // Parse a depth spec string ("all" | "1,4" | "2-5" | "1,3-5") into
    // { all: boolean, set: Set<number> }.
    parseDepthSpec(spec) {
        const s = (spec === '' || spec === true || spec === undefined)
            ? 'all'
            : String(spec).trim().toLowerCase();
        if (s === 'all' || s === '') return { all: true, set: new Set() };

        const set = new Set();
        for (const part of s.split(',')) {
            const t = part.trim();
            if (!t) continue;
            if (t.includes('-')) {
                let [a, b] = t.split('-').map(x => parseInt(x, 10));
                if (Number.isNaN(a) || Number.isNaN(b)) continue;
                if (a > b) [a, b] = [b, a];
                for (let i = a; i <= b; i++) set.add(i);
            } else {
                const n = parseInt(t, 10);
                if (!Number.isNaN(n)) set.add(n);
            }
        }
        return { all: false, set };
    }

    depthInCacheSpec(depth) {
        if (!this.useCacheSpec) return false;
        return this.useCacheSpec.all || this.useCacheSpec.set.has(depth);
    }

    async fileExists(p) {
        try { await fs.access(p); return true; } catch { return false; }
    }

    // Human-readable timestamp: DD-MM-YYYY HH:MM:SS
    formatTimestamp(date) {
        const p = n => String(n).padStart(2, '0');
        return `${p(date.getDate())}-${p(date.getMonth() + 1)}-${date.getFullYear()} `
            + `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
    }

    // Open a URL or local file in the OS default application (best effort).
    openExternally(target) {
        let cmd, args;
        if (process.platform === 'darwin') { cmd = 'open'; args = [target]; }
        else if (process.platform === 'win32') { cmd = 'cmd'; args = ['/c', 'start', '', target]; }
        else { cmd = 'xdg-open'; args = [target]; }
        try {
            const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
            child.on('error', () => { /* opener missing – ignore */ });
            child.unref();
        } catch (e) { /* ignore */ }
    }

    // Decide whether to (re)render a page or reuse its cached temp PDF.
    // Returns 'render' or 'reuse'. Also records warnings/reuse for the summary
    // and drives the interactive prompt in --smart mode.
    async resolveCacheAction({ url, depth, pdfPath, fileName }) {
        const cached = await this.fileExists(pdfPath);
        if (!cached) return 'render';

        const mtime = (await fs.stat(pdfPath)).mtime;
        const ts = this.formatTimestamp(mtime);

        // Interactive mode
        if (this.smart) {
            let decision = this.smartGlobalDecision
                || this.smartDepthDecisions.get(depth)
                || null;
            if (!decision) {
                decision = await this.promptSmartDecision(url, depth, pdfPath, fileName, ts);
            }
            if (decision === 'cached') {
                console.log(`  ↳ Using CACHED version: ${fileName} (${ts})`);
                this.cacheReused.push({ file: fileName, time: ts });
                return 'reuse';
            }
            console.log(`  ↳ Rendering NEW version (overwriting cache): ${fileName}`);
            return 'render';
        }

        // Non-interactive reuse for the selected depths
        if (this.useCacheEnabled && this.depthInCacheSpec(depth)) {
            console.log(`  ♻ Using cached PDF: ${fileName} (${ts})`);
            this.cacheReused.push({ file: fileName, time: ts });
            return 'reuse';
        }

        // Default (or --use-cache for a depth outside the spec): regenerate + warn
        console.log(`  ⚠ Cached temp PDF already exists → regenerating: ${fileName} (previously rendered ${ts})`);
        this.cacheRegenerated.push({ file: fileName, time: ts });
        return 'render';
    }

    // Interactive prompt for --smart mode. Opens the live page and the cached
    // PDF for comparison, then asks what to use and at what scope.
    async promptSmartDecision(url, depth, pdfPath, fileName, ts) {
        if (!process.stdin.isTTY) {
            console.log('  ⚠ --smart needs an interactive terminal; no TTY detected → rendering fresh.');
            return 'new';
        }

        this.openExternally(url);       // live page in the default browser
        this.openExternally(pdfPath);   // cached PDF in the default viewer

        const menu =
            '\n────────────────────────────────────────────────────────────\n' +
            '⚠  A cached version already exists for this page.\n' +
            `   URL:    ${url}\n` +
            `   Depth:  ${depth}\n` +
            `   Cached: ${fileName}\n` +
            `           (rendered ${ts})\n\n` +
            '   Opened for you to compare:\n' +
            '     • the LIVE page in your web browser\n' +
            '     • the CACHED PDF in your default viewer\n\n' +
            '   What should I use?\n' +
            '     [n]   NEW    – re-render        (this page only)   [default]\n' +
            '     [c]   CACHED – keep cached      (this page only)\n' +
            `     [nd]  NEW    – for every page at THIS depth (${depth})\n` +
            `     [cd]  CACHED – for every page at THIS depth (${depth})\n` +
            '     [N]   NEW    – for ALL remaining pages\n' +
            '     [C]   CACHED – for ALL remaining pages\n' +
            '   Choice [n/c/nd/cd/N/C] (default n): ';

        const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
        let choice = null;
        try {
            let prompt = menu;
            while (!choice) {
                const ans = (await rl.question(prompt)).trim();
                if (ans === '' || ans === 'n') choice = { scope: 'page', use: 'new' };
                else if (ans === 'c') choice = { scope: 'page', use: 'cached' };
                else if (ans === 'N') choice = { scope: 'global', use: 'new' };
                else if (ans === 'C') choice = { scope: 'global', use: 'cached' };
                else if (ans.toLowerCase() === 'nd') choice = { scope: 'depth', use: 'new' };
                else if (ans.toLowerCase() === 'cd') choice = { scope: 'depth', use: 'cached' };
                else {
                    prompt = '   Please enter one of: n, c, nd, cd, N, C : ';
                }
            }
        } finally {
            rl.close();
        }

        if (choice.scope === 'global') {
            this.smartGlobalDecision = choice.use;
            console.log(`  → Applying "${choice.use}" to ALL remaining pages.`);
        } else if (choice.scope === 'depth') {
            this.smartDepthDecisions.set(depth, choice.use);
            console.log(`  → Applying "${choice.use}" to every page at depth ${depth}.`);
        }
        return choice.use;
    }

    // End-of-run summary of cache hits.
    printCacheSummary() {
        if (this.cacheRegenerated.length) {
            console.log('\n⚠  Pre-existing cached temp PDFs were found and regenerated');
            console.log('   (run again with --use-cache or --smart to reuse them next time):');
            console.log('   ' + this.cacheRegenerated.map(e => `${e.file} (${e.time})`).join(', '));
        }
        if (this.cacheReused.length) {
            console.log(`\n♻  Reused ${this.cacheReused.length} cached temp PDF(s):`);
            console.log('   ' + this.cacheReused.map(e => `${e.file} (${e.time})`).join(', '));
        }
    }

    extractDomain(url) {
        try {
            const urlObj = new URL(url);
            return urlObj.hostname.replace('www.', '').split('.')[0];
        } catch (e) {
            return 'documentation';
        }
    }

    async init() {
        // Create temp directory for individual PDFs
        await fs.mkdir(this.outputDir, { recursive: true });
        
        // Start with the provided URL
        this.urlsToVisit.push(this.startUrl);
        
        console.log(`Starting crawler for: ${this.startUrl}`);
        console.log(`Domain: ${this.domain}`);
        console.log(`Output: ${this.outputName}`);
        console.log(`Max depth: ${this.maxDepth}`);
        if (this.includePatterns.length > 0) {
            console.log(`Include patterns: ${this.includePatterns.join(', ')}`);
        }
        if (this.excludePatterns.length > 0) {
            console.log(`Exclude patterns: ${this.excludePatterns.join(', ')}`);
        }
        console.log('---\n');
    }

    shouldCrawlUrl(url) {
        // Check if URL belongs to the same domain
        try {
            const urlObj = new URL(url);
            const startUrlObj = new URL(this.startUrl);
            
            // Must be same domain
            if (urlObj.hostname !== startUrlObj.hostname) {
                return false;
            }
            
            // Check include patterns if specified
            if (this.includePatterns.length > 0) {
                const matchesInclude = this.includePatterns.some(pattern => 
                    url.includes(pattern)
                );
                if (!matchesInclude) return false;
            }
            
            // Check exclude patterns
            const matchesExclude = this.excludePatterns.some(pattern => 
                url.includes(pattern)
            );
            if (matchesExclude) return false;
            
            // Avoid anchors, images, and other non-documentation links
            const invalidExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.pdf', '.zip', '.tar', '.gz'];
            if (invalidExtensions.some(ext => url.toLowerCase().endsWith(ext))) {
                return false;
            }
            
            return true;
        } catch (e) {
            return false;
        }
    }

    async crawlAndGeneratePDFs() {
        const browser = await puppeteer.launch({
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox']
        });

        const urlDepthMap = new Map();
        urlDepthMap.set(this.startUrl, 0);

        try {
            while (this.urlsToVisit.length > 0) {
                const currentUrl = this.urlsToVisit.shift();
                const currentDepth = urlDepthMap.get(currentUrl) || 0;
                
                if (this.visitedUrls.has(currentUrl)) {
                    continue;
                }

                if (currentDepth > this.maxDepth) {
                    console.log(`Skipping ${currentUrl} - max depth reached`);
                    continue;
                }

                console.log(`[Depth ${currentDepth}] Processing: ${currentUrl}`);
                this.visitedUrls.add(currentUrl);

                const page = await browser.newPage();
                
                try {
                    // Set viewport for consistent rendering
                    await page.setViewport({ width: 1280, height: 800 });
                    
                    // Navigate to the page
                    await page.goto(currentUrl, { 
                        waitUntil: 'networkidle2',
                        timeout: 60000 
                    });

                    // Wait for content to load
                    await page.waitForSelector(this.selector.split(',')[0].trim(), { 
                        timeout: 10000 
                    }).catch(() => {
                        console.log('Primary selector not found, trying fallback...');
                        return page.waitForSelector('body', { timeout: 5000 });
                    });

                    // Extract all links
                    const links = await page.evaluate(() => {
                        const anchorElements = document.querySelectorAll('a');
                        const docLinks = [];
                        
                        anchorElements.forEach(anchor => {
                            const href = anchor.getAttribute('href');
                            if (href && !href.startsWith('#') && !href.startsWith('mailto:')) {
                                // Convert relative URLs to absolute
                                const absoluteUrl = new URL(href, window.location.href).href;
                                docLinks.push(absoluteUrl);
                            }
                        });
                        
                        return [...new Set(docLinks)]; // Remove duplicates
                    });

                    // Add new links to visit
                    links.forEach(link => {
                        if (!this.visitedUrls.has(link) && 
                            !this.urlsToVisit.includes(link) && 
                            this.shouldCrawlUrl(link)) {
                            this.urlsToVisit.push(link);
                            urlDepthMap.set(link, currentDepth + 1);
                        }
                    });

                    // Generate PDF for current page (unless a cached one is reused)
                    const pdfFileName = this.urlToFileName(currentUrl);
                    const pdfPath = path.join(this.outputDir, pdfFileName);

                    const action = await this.resolveCacheAction({
                        url: currentUrl,
                        depth: currentDepth,
                        pdfPath,
                        fileName: pdfFileName
                    });

                    // Only (re-)render the page when we're not reusing a cached PDF.
                    if (action === 'render') {
                    // Add custom CSS to improve PDF rendering
                    await page.addStyleTag({
                        content: `
                            /* Hide navigation and sidebars for cleaner PDFs */
                            nav, aside, .sidebar, .navigation, header, footer, 
                            .header, .footer, .nav, .navbar, .breadcrumb,
                            [class*="cookie"], [class*="banner"], [class*="popup"],
                            [class*="modal"], [class*="overlay"], [class*="alert"] { 
                                display: none !important; 
                            }
                            /* Ensure main content takes full width */
                            main, .main-content, article, .content, .documentation {
                                max-width: 100% !important;
                                margin: 0 auto !important;
                                padding: 20px !important;
                            }
                            /* Improve code block rendering */
                            pre, code {
                                white-space: pre-wrap !important;
                                word-wrap: break-word !important;
                                max-width: 100% !important;
                                overflow-x: auto !important;
                            }
                            /* Better table rendering */
                            table {
                                max-width: 100% !important;
                                overflow-x: auto !important;
                                display: block !important;
                            }
                        `
                    });

                    await page.pdf({ 
                        path: pdfPath, 
                        format: 'A4', 
                        printBackground: true,
                        margin: {
                            top: '20mm',
                            right: '20mm',
                            bottom: '20mm',
                            left: '20mm'
                        }
                    });

                    console.log(`✓ Generated PDF: ${pdfFileName}`);
                    } // end if (action === 'render')

                    // Include the page (freshly rendered or reused cache) in the merge.
                    this.pdfPaths.push({ url: currentUrl, path: pdfPath, depth: currentDepth });

                } catch (error) {
                    console.error(`✗ Error processing ${currentUrl}:`, error.message);
                } finally {
                    await page.close();
                }

                // Add a small delay to avoid overwhelming the server
                if (this.waitTime > 0) {
                    await new Promise(resolve => setTimeout(resolve, this.waitTime));
                }
            }
        } finally {
            await browser.close();
        }

        console.log(`\n📊 Crawl Summary:`);
        console.log(`   Visited: ${this.visitedUrls.size} pages`);
        console.log(`   PDFs generated: ${this.pdfPaths.length}`);
    }

    urlToFileName(url) {
        // Convert URL to a safe filename
        const urlPath = url.replace(/^https?:\/\//, '')
            .replace(/[^a-zA-Z0-9-]/g, '_')
            .replace(/_+/g, '_')
            .replace(/^_|_$/g, '');
        
        // Truncate if too long
        const maxLength = 100;
        if (urlPath.length > maxLength) {
            return urlPath.substring(0, maxLength) + '.pdf';
        }
        
        return `${urlPath}.pdf`;
    }

    async mergePDFs() {
        console.log('\n📑 Merging PDFs into a single document...');
        
        const mergedPdf = await PDFDocument.create();
        
        // Sort PDFs by depth first, then by URL
        this.pdfPaths.sort((a, b) => {
            if (a.depth !== b.depth) return a.depth - b.depth;
            return a.url.localeCompare(b.url);
        });
        
        // Add a title page
        const titlePage = mergedPdf.addPage();
        const { width, height } = titlePage.getSize();
        const fontSize = 30;
        const text = this.outputName.replace('.pdf', '').replace(/-/g, ' ');
        
        titlePage.drawText(text, {
            x: 50,
            y: height - 100,
            size: fontSize,
        });
        
        titlePage.drawText(`Generated on: ${new Date().toLocaleDateString()}`, {
            x: 50,
            y: height - 150,
            size: 12,
        });
        
        titlePage.drawText(`Total pages crawled: ${this.pdfPaths.length}`, {
            x: 50,
            y: height - 180,
            size: 12,
        });
        
        titlePage.drawText(`Source: ${this.startUrl}`, {
            x: 50,
            y: height - 210,
            size: 10,
        });

        // Add table of contents
        const tocPage = mergedPdf.addPage();
        tocPage.drawText('Table of Contents', {
            x: 50,
            y: height - 50,
            size: 20,
        });
        
        let tocY = height - 100;
        const tocItems = [];
        
        // Merge all PDFs
        for (let i = 0; i < this.pdfPaths.length; i++) {
            const { url, path: pdfPath, depth } = this.pdfPaths[i];
            console.log(`Merging ${i + 1}/${this.pdfPaths.length}: ${url}`);
            
            try {
                const pdfBytes = await fs.readFile(pdfPath);
                const pdf = await PDFDocument.load(pdfBytes);
                const pages = await mergedPdf.copyPages(pdf, pdf.getPageIndices());
                
                // Add a separator page with the URL
                const separatorPage = mergedPdf.addPage();
                const { width: sepWidth, height: sepHeight } = separatorPage.getSize();
                
                // Draw section header
                const indent = depth * 20;
                separatorPage.drawText('Section:', {
                    x: 50 + indent,
                    y: sepHeight - 100,
                    size: 14,
                });
                
                // Draw URL (truncate if necessary)
                const maxUrlLength = 80;
                const displayUrl = url.length > maxUrlLength 
                    ? url.substring(0, maxUrlLength) + '...' 
                    : url;
                    
                separatorPage.drawText(displayUrl, {
                    x: 50 + indent,
                    y: sepHeight - 130,
                    size: 10,
                });
                
                // Add the actual content pages
                pages.forEach(page => mergedPdf.addPage(page));
                
                // Track for TOC
                tocItems.push({ url: displayUrl, depth });
                
            } catch (error) {
                console.error(`✗ Error merging PDF for ${url}:`, error.message);
            }
        }

        // Save the merged PDF
        const mergedPdfBytes = await mergedPdf.save();
        const outputPath = path.join(__dirname, this.outputName);
        await fs.writeFile(outputPath, mergedPdfBytes);
        
        console.log(`\n✅ Merged PDF saved as: ${outputPath}`);

        // Cleanup temporary PDFs (kept when caching so they can be reused later)
        if (this.keepTemp) {
            console.log('\n📁 Keeping temporary PDFs in temp-pdfs/ (--keep-temp / cache mode).');
        } else {
            await this.cleanup();
        }
    }

    async cleanup() {
        console.log('\n🧹 Cleaning up temporary files...');
        
        for (const { path: pdfPath } of this.pdfPaths) {
            try {
                await fs.unlink(pdfPath);
            } catch (error) {
                console.error(`Error deleting ${pdfPath}:`, error.message);
            }
        }
        
        try {
            await fs.rmdir(this.outputDir);
        } catch (error) {
            console.error(`Error removing temp directory:`, error.message);
        }
    }

    async run() {
        console.log('🚀 Starting documentation crawler...\n');
        
        await this.init();
        await this.crawlAndGeneratePDFs();
        await this.mergePDFs();
        this.printCacheSummary();

        console.log('\n✨ Process completed!');
    }
}

// CLI setup
function buildArgv() {
    return yargs(hideBin(process.argv))
    .usage('Usage: $0 --url <url> [options]')
    .option('url', {
        alias: 'u',
        describe: 'Starting URL to crawl',
        type: 'string',
        demandOption: true
    })
    .option('output', {
        alias: 'o',
        describe: 'Output PDF filename',
        type: 'string'
    })
    .option('depth', {
        alias: 'd',
        describe: 'Maximum crawl depth',
        type: 'number',
        default: 5
    })
    .option('include', {
        alias: 'i',
        describe: 'URL patterns to include (can be used multiple times)',
        type: 'array',
        default: []
    })
    .option('exclude', {
        alias: 'e',
        describe: 'URL patterns to exclude (can be used multiple times)',
        type: 'array',
        default: []
    })
    .option('selector', {
        alias: 's',
        describe: 'CSS selector for main content',
        type: 'string',
        default: 'main, article, .content, .documentation, body'
    })
    .option('wait', {
        alias: 'w',
        describe: 'Wait time between requests (ms)',
        type: 'number',
        default: 1000
    })
    .option('use-cache', {
        describe: 'Reuse existing temp PDFs instead of re-rendering. Optionally limit to depths: "all" (default), a list ("1,4"), a range ("2-5"), or a mix ("1,3-5"). Depths outside the spec are rendered fresh. Implies --keep-temp.',
        type: 'string'
    })
    .option('smart', {
        describe: 'Interactive cache mode: for each page that already has a cached temp PDF, open the live page + cached PDF and ask whether to use the cached or a freshly rendered version — per page, per depth, or for all remaining pages. Implies --keep-temp.',
        type: 'boolean',
        default: false
    })
    .option('keep-temp', {
        describe: 'Do not delete temp-pdfs/ after merging (needed to reuse renders on later runs). Implied by --use-cache and --smart.',
        type: 'boolean',
        default: false
    })
    .example('$0 --url https://docs.example.com', 'Crawl documentation starting from the given URL')
    .example('$0 --url https://docs.example.com --include /api/ /guides/', 'Only crawl URLs containing /api/ or /guides/')
    .example('$0 --url https://docs.example.com --exclude /blog/ /forum/', 'Exclude blog and forum pages')
    .example('$0 --url https://docs.example.com --depth 3 --output my-docs.pdf', 'Limit depth and specify output name')
    .example('$0 --url https://docs.example.com --use-cache', 'Reuse every existing temp PDF; only render pages not cached yet')
    .example('$0 --url https://docs.example.com --use-cache 0-1', 'Reuse cached temp PDFs for depths 0 and 1 only; render the rest')
    .example('$0 --url https://docs.example.com --smart', 'Interactively choose cached vs freshly rendered for each already-cached page')
    .help()
    .argv;
}

// Run the crawler only when invoked directly (so the class can be imported/tested).
if (require.main === module) {
    (async () => {
        const crawler = new DocsCrawler(buildArgv());
        await crawler.run();
    })().catch(console.error);
}

module.exports = { DocsCrawler };