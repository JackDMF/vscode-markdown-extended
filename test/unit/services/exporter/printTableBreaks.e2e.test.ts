import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import * as vscode from 'vscode';
import * as puppeteer from 'puppeteer';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import MarkdownIt = require('markdown-it');
import { plugins } from '../../../../src/plugin/plugins';

const EXTENSION_ID = 'jackdmf.markdown-extended-pro';

/**
 * A heading followed by a table taller than a page, printed as a reader exports to PDF: the heading
 * stands on the same page as the table's first rows and the table continues on the next page —
 * it no longer jumps there whole, leaving the heading alone and the page below it empty
 * (`styles/markdown-extended-default.css`, `@media print`).
 *
 * Skips, never fails, where the host cannot run it, as `notePdf.e2e.test.ts` does: no browser, no
 * `node` on PATH, or a Node pdf-parse does not support. With `MEP_SHOTS_DIR` set the PDF is kept there.
 */
suite('Print table breaks (e2e)', () => {
    const SKIP_EXIT = 3;
    // pdf-parse's own engines range: >=20.16.0 <21 || >=22.3.0
    const childScript = "const [maj,min]=process.versions.node.split('.').map(Number);"
        + "if(!((maj===20&&min>=16)||(maj===22&&min>=3)||maj>22))process.exit(" + SKIP_EXIT + ");"
        + "const {PDFParse}=require(process.argv[1]);"
        + "new PDFParse({data:new Uint8Array(require('fs').readFileSync(process.argv[2]))})"
        + ".getText().then(r=>process.stdout.write(JSON.stringify(r.pages.map(p=>p.text))));";
    const ROWS = 150;
    const HEADER_CELL = 'Probecolumn';
    const SOURCE = [
        '# Break probe',
        '',
        // Some text above the heading, so it does not start the first page.
        ...Array.from({ length: 6 }, (_, i) => `Filler paragraph ${i + 1} sits above the heading and takes up part of the first page.\n`),
        '## Probe heading',
        '',
        `| ${HEADER_CELL} | Value |`,
        '| --- | --- |',
        ...Array.from({ length: ROWS }, (_, i) => `| Probe${String(i + 1).padStart(3, '0')} | value of row ${i + 1} |`),
        '',
    ].join('\n');
    let executablePath: string | undefined;
    let styles: string;

    suiteSetup(function () {
        const extensionPath = vscode.extensions.getExtension(EXTENSION_ID)?.extensionPath;
        const sheets = extensionPath ? ['markdown-extended.css', 'markdown-extended-default.css'].map(f => path.join(extensionPath, 'styles', f)) : [];
        if (sheets.length === 0 || !sheets.every(f => fs.existsSync(f))) {
            this.skip();
        }
        styles = sheets.map(f => `<style>${fs.readFileSync(f, 'utf8')}</style>`).join('\n');
        const envChrome = process.env.MTE_E2E_CHROME;
        if (envChrome && fs.existsSync(envChrome)) {
            executablePath = envChrome;
        } else {
            try {
                const bundled = puppeteer.executablePath();
                executablePath = bundled && fs.existsSync(bundled) ? bundled : undefined;
            } catch {
                executablePath = undefined;
            }
        }
        if (!executablePath) {
            this.skip();
        }
    });

    /** The PDF's text, one entry per page, or undefined when this host cannot read it back. */
    async function pdfPages(file: string): Promise<string[] | undefined> {
        const env = { ...process.env };
        delete env.ELECTRON_RUN_AS_NODE;
        return new Promise<string[] | undefined>((resolve, reject) => {
            execFile('node', ['-e', childScript, require.resolve('pdf-parse'), file], { env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
                (err, stdout) => {
                    if (!err) {
                        resolve(JSON.parse(stdout) as string[]);
                    } else if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as { code?: unknown }).code === SKIP_EXIT) {
                        resolve(undefined);
                    } else {
                        reject(err);
                    }
                });
        });
    }

    test('a table taller than a page starts under its heading and continues on the next page, header row repeated', async function () {
        this.timeout(60000);
        const md = new MarkdownIt({ html: true });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        plugins.forEach(p => md.use(p.plugin as any, ...p.args));
        const html = `<!DOCTYPE html><html><head><meta charset="UTF-8">${styles}</head>`
            + `<body class="markdown-body vscode-body vscode-light">${md.render(SOURCE)}</body></html>`;
        const browser = await puppeteer.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
        const shots = process.env.MEP_SHOTS_DIR;
        const file = shots ? path.join(shots, 'print-table-breaks.pdf') : path.join(os.tmpdir(), `mep-table-breaks-${process.pid}-${Date.now()}.pdf`);
        try {
            const page = await browser.newPage();
            await page.setContent(html, { waitUntil: 'load' });
            if (shots) {
                fs.mkdirSync(shots, { recursive: true });
            }
            fs.writeFileSync(file, await page.pdf({ format: 'A4', printBackground: false, margin: { top: '15mm', bottom: '15mm', left: '15mm', right: '15mm' } }));
            const pages = await pdfPages(file);
            if (pages === undefined) {
                this.skip();
            }
            const text = pages as string[];
            const rowNo = (n: number) => `Probe${String(n).padStart(3, '0')}`;
            const pageOf = (token: string) => text.findIndex(t => t.includes(token));
            const rowsOn = (i: number) => text[i].match(/Probe\d{3}/g)?.length ?? 0;

            // (a) The heading and the table's first rows appear together.
            const headingPage = pageOf('Probe heading');
            assert.ok(headingPage >= 0, `the heading is in the PDF (${text.length} pages)`);
            assert.strictEqual(pageOf(rowNo(1)), headingPage, `the first row is on the heading's page ${headingPage + 1}, not pushed to page ${pageOf(rowNo(1)) + 1}`);
            // (b) The table is split across pages, not moved whole: the heading's page holds a good part of it,
            // and its last row stands on a later page.
            assert.ok(rowsOn(headingPage) >= 5, `the heading's page holds several rows of the table, not ${rowsOn(headingPage)}`);
            assert.ok(pageOf(rowNo(ROWS)) > headingPage, `the table continues on a later page: last row on page ${pageOf(rowNo(ROWS)) + 1}, heading on page ${headingPage + 1}`);
            // No row is lost across the break.
            for (let n = 1; n <= ROWS; n++) {
                assert.ok(pageOf(rowNo(n)) >= 0, `${rowNo(n)} is in the PDF`);
            }
            // The header row is repeated at the top of the page the table continues on.
            const continued = pageOf(rowNo(ROWS));
            assert.ok(text[continued].includes(HEADER_CELL), `the header row is repeated on page ${continued + 1}`);
        } finally {
            await browser.close();
            if (!shots) {
                fs.rmSync(file, { force: true });
            }
        }
    });
});
