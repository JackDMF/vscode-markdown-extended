import * as assert from 'assert';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import MarkdownIt = require('markdown-it');
import sidenotePlugin from '../../../src/plugin/markdownItSidenote';
import { plugins } from '../../../src/plugin/plugins';
import * as vscode from 'vscode';

suite('MarkdownItSidenote Plugin Tests', () => {
    let md: MarkdownIt.MarkdownIt;

    setup(() => {
        md = new MarkdownIt();
        md.use(sidenotePlugin);
    });

    suite('Sidenote Syntax (++ref|note++)', () => {
        test('should parse basic sidenote', () => {
            const result = md.render('Text ++reference|note content++ more text');
            assert.ok(result.includes('sn-ref'), 'Should contain sidenote reference class');
            assert.ok(result.includes('sidenote'), 'Should contain sidenote class');
            assert.ok(result.includes('reference'), 'Should contain reference text');
            assert.ok(result.includes('note content'), 'Should contain note content');
        });

        test('should parse sidenote with markdown in content', () => {
            const result = md.render('++ref|**bold** and *italic*++');
            assert.ok(result.includes('<strong>bold</strong>'), 'Should render bold in note');
            assert.ok(result.includes('<em>italic</em>'), 'Should render italic in note');
        });

        test('should reject sidenote without pipe separator', () => {
            const result = md.render('++no pipe here++');
            // Without pipe, it should not be parsed as sidenote
            assert.ok(!result.includes('sidenote'), 'Should not parse as sidenote without pipe');
        });

        test('should reject sidenote with empty reference text', () => {
            const result = md.render('++|note only++');
            // Empty reference should not be parsed as sidenote
            assert.ok(!result.includes('sidenote'), 'Should not parse with empty reference');
        });

        test('should handle sidenote with empty note content', () => {
            // This was causing the crash - ++ref|++ has empty note
            const result = md.render('++Phm 2|++');
            // Should either parse it or gracefully ignore, but NOT crash
            assert.ok(typeof result === 'string', 'Should return a string without crashing');
        });
    });

    suite('Marginal Note Syntax (!!ref|note!!)', () => {
        test('should parse basic marginal note', () => {
            const result = md.render('Text !!reference|note content!! more text');
            assert.ok(result.includes('mn-ref'), 'Should contain marginal note reference class');
            assert.ok(result.includes('mnote'), 'Should contain marginal note class');
        });

        test('should handle marginal note with empty note content', () => {
            const result = md.render('!!ref|!!');
            assert.ok(typeof result === 'string', 'Should return a string without crashing');
        });
    });

    suite('Left Sidebar Syntax ($content$)', () => {
        test('should parse basic left sidebar', () => {
            const result = md.render('Text $sidebar content$ more text');
            assert.ok(result.includes('left-sidebar'), 'Should contain left-sidebar class');
            assert.ok(result.includes('sidebar content'), 'Should contain sidebar content');
        });

        test('should handle left sidebar with markdown', () => {
            const result = md.render('$**bold** sidebar$');
            assert.ok(result.includes('<strong>bold</strong>'), 'Should render markdown in sidebar');
        });
    });

    suite('Right Sidebar Syntax (@content@)', () => {
        test('should parse basic right sidebar', () => {
            const result = md.render('Text @sidebar content@ more text');
            assert.ok(result.includes('right-sidebar'), 'Should contain right-sidebar class');
            assert.ok(result.includes('sidebar content'), 'Should contain sidebar content');
        });

        test('should handle right sidebar with time notation (real-world case)', () => {
            // This is from the actual document that was crashing
            const result = md.render('## WIR SIND SOLDATEN FÜR CHRISTUS @(3 Min.)@');
            assert.ok(result.includes('right-sidebar'), 'Should contain right-sidebar class');
            assert.ok(result.includes('3 Min.'), 'Should contain time notation');
        });

        test('should handle multiple right sidebars', () => {
            const result = md.render('@first@ and @second@');
            const matches = result.match(/right-sidebar/g);
            assert.strictEqual(matches?.length, 2, 'Should have two right sidebars');
        });
    });

    suite('Silent Mode (state.pos increment)', () => {
        /**
         * This test suite validates the fix for the critical bug:
         * "Error: inline rule didn't increment state.pos"
         * 
         * The bug occurred when markdown-it called tokenizers in "silent mode"
         * (validation only). The tokenizers returned true without incrementing
         * state.pos, which violated markdown-it's contract and caused infinite loops.
         */
        
        test('should not throw "inline rule didn\'t increment state.pos" error', () => {
            // This content triggered the original crash
            const problematicContent = `
# Erfüllen wir unseren Dienst und ernten die Segnungen

## WIR SIND SOLDATEN FÜR CHRISTUS @(3 Min.)@

- Paulus bezeichnete Archippus als „Mitkämpfer" Christi (++Phm 2|++)
- Wie gute Kämpfer oder Soldaten müssen Pioniere stets dienstbereit sein (++it-2 974-975|++)

## WIR MÜSSEN DIENSTBEREIT SEIN @(6 Min.)@

- Auch Pioniere haben einen Auftrag angenommen (++Gal 6:10|++; ++w09 15. 1. 14-15 Abs. 11-13|++)
`;
            
            // This should not throw any errors
            assert.doesNotThrow(() => {
                md.render(problematicContent);
            }, 'Should parse complex document without throwing');
        });

        test('should handle nested markdown parsing without infinite loop', () => {
            // Test that we don't get stuck in infinite loops
            const start = Date.now();
            const result = md.render('$left$ text @right@ more ++ref|note++ end');
            const elapsed = Date.now() - start;
            
            assert.ok(elapsed < 1000, 'Should complete in reasonable time (not stuck in loop)');
            assert.ok(typeof result === 'string', 'Should return valid string');
        });

        test('should handle deeply nested content gracefully', () => {
            // Test recursion depth limiting
            const deepNest = '++outer|++inner|++deep|content++++++;';
            assert.doesNotThrow(() => {
                md.render(deepNest);
            }, 'Should handle deep nesting without stack overflow');
        });
    });

    suite('Edge Cases', () => {
        test('should handle unclosed markers gracefully', () => {
            const result = md.render('Text ++unclosed sidenote');
            // Without closing marker, it should just be treated as plain text
            assert.ok(typeof result === 'string', 'Should handle unclosed sidenote gracefully');
        });

        test('should handle empty content between markers', () => {
            const result = md.render('$$');
            assert.ok(typeof result === 'string', 'Should handle empty sidebar');
        });

        test('should handle marker at end of line', () => {
            const result = md.render('Text ending with @sidebar@');
            assert.ok(result.includes('right-sidebar'), 'Should parse sidebar at end of line');
        });

        test('should handle consecutive sidebars', () => {
            const result = md.render('$left$$left2$@right@@right2@');
            assert.ok(typeof result === 'string', 'Should handle consecutive markers');
        });

        test('should handle special characters in content', () => {
            const result = md.render('++ref with <>&"|special chars++');
            assert.ok(typeof result === 'string', 'Should handle special characters');
        });
    });
});

// The preview's own registry, in its order, as the preview composes it.
function preview(options: MarkdownIt.Options = {}): MarkdownIt.MarkdownIt {
    const md = new MarkdownIt({ html: true, linkify: true, ...options });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    plugins.forEach(p => md.use(p.plugin as any, ...p.args));
    return md;
}

/** The fastest of five runs of `run`, in milliseconds: the least a slow or busy machine adds. */
function fastest(run: () => void): number {
    let best = Infinity;
    for (let i = 0; i < 5; i++) {
        const started = process.hrtime.bigint();
        run();
        best = Math.min(best, Number(process.hrtime.bigint() - started) / 1e6);
    }
    return best;
}

/** The sidebars `html` holds, as `left:…`/`right:…` with their inner HTML. */
function sidebars(html: string): string[] {
    return [...html.matchAll(/<span class="(left|right)-sidebar">(.*?)<\/span>/g)].map(([, side, inner]) => `${side}:${inner}`);
}

suite('Sidebars: the closing marker is found by the inline parser, and the opening one flanks', () => {
    const md = preview();
    const inline = (text: string) => md.renderInline(text);

    test('an email address and code holding an @ make no right sidebar (the defect: a<span>b.c and `</span>x`)', () => {
        assert.strictEqual(inline('mail a@b.c and `@x`'), 'mail a@b.c and <code>@x</code>');
        assert.strictEqual(inline('mail me@example.com and `@x`'), 'mail <a href="mailto:me@example.com">me@example.com</a> and <code>@x</code>');
    });

    test('a marker after an ASCII letter or digit opens nothing, a $ before a digit closes nothing', () => {
        for (const text of ['costs $5 and $10', 'user@host and more@', 'a@b.c', 'US$5 or US$6', 'write to @{name} later', 'a@b@ c', 'Text$x$ mehr']) {
            assert.deepStrictEqual(sidebars(inline(text)), [], text);
        }
    });

    test('a character reference beside a marker counts as the character it decodes to', () => {
        for (const text of ['See REQ-&#49;$the note$ later.', 'a &#120;$y$ z', 'a &#x78;@y@ z', 'a $y$&#53; z', 'a $y$&#x35; z']) {
            assert.deepStrictEqual(sidebars(inline(text)), [], text);
        }
        assert.strictEqual(inline('a &#120;$y$ z'), 'a x$y$ z');
        // Decoding to anything but an ASCII letter or digit, escaped, or no reference at all: as before.
        assert.deepStrictEqual(sidebars(inline('a &amp;$y$ z')), ['left:y']);
        assert.deepStrictEqual(sidebars(inline('a &#233;$y$ z')), ['left:y']);
        assert.deepStrictEqual(sidebars(inline('a \\&#120;$y$ z')), ['left:y']);
        assert.deepStrictEqual(sidebars(inline('a &nosuch;$y$ z')), ['left:y']);
        assert.deepStrictEqual(sidebars(inline('a @y@&#53; z')), ['right:y'], 'an @ closes before a digit');
        assert.deepStrictEqual(sidebars(inline('a $y$&#120; z')), ['left:y'], 'a letter after a closer stops nothing');
    });

    test('beside CJK and other non-ASCII text a sidebar opens as it always did', () => {
        assert.deepStrictEqual(sidebars(inline('这是$侧边栏内容$的例子')), ['left:侧边栏内容']);
        assert.deepStrictEqual(sidebars(inline('本文@右侧注释@继续')), ['right:右侧注释']);
        assert.deepStrictEqual(sidebars(inline('é$x$ mehr')), ['left:x']);
        assert.deepStrictEqual(sidebars(inline('a @note@x and $y$z')), ['right:note', 'left:y'], 'what follows a closer may be a letter');
    });

    test('a bracketed span inside a sidebar is rendered once', () => {
        assert.strictEqual(inline('$see [x]{.c} here$'), '<span class="left-sidebar">see <span class="c">x</span> here</span>');
        assert.strictEqual(inline('[[$see [x]{.c} here$]]'), '<kbd><span class="left-sidebar">see <span class="c">x</span> here</span></kbd>');
    });

    test('many markers without a closer: four times the text grows the time about as text without markers does', () => {
        // The plugin alone: the whole registry grows faster than linearly on such text without it.
        const alone = new MarkdownIt({ html: true, linkify: true });
        alone.use(sidenotePlugin);
        // A slow machine slows both sizes alike; what is asserted is the growth, against this run's own
        // growth on text of the same length without markers. Linear is 4, quadratic 16: at most twice
        // the baseline's growth, never 10. Both sizes are long enough to be timed, so no floor hides a growth.
        const growth = (unit: string) => fastest(() => alone.render(unit.repeat(4000) + '`$@`')) / fastest(() => alone.render(unit.repeat(1000) + '`$@`'));
        for (const unit of ['$a @a ', '$x @y ', '[$a ']) {
            const baseline = growth('x'.repeat(unit.length - 1) + ' ');
            const measured = growth(unit);
            assert.ok(measured < Math.min(2 * Math.max(baseline, 4), 10), `${unit}: grew ${measured.toFixed(1)}× for four times the text; text without markers grew ${baseline.toFixed(1)}×`);
        }
    });

    test('bracketed spans nested in sidebars are not tokenized during every look-ahead', () => {
        const nested = (depth: number) => '$['.repeat(depth) + 'a' + ']{.c}$'.repeat(depth);
        // Each sidebar's look-ahead reads to its closer, past the ones nested in it: twice the depth is
        // about four times the time (the square of text without markers, which grows about 2×). When every
        // look-ahead let markdown-it-bracketed-spans tokenize, it was 15 to 18 times; 16 must fail.
        const growth = (text: (n: number) => string) => fastest(() => md.render(text(48))) / fastest(() => md.render(text(24)));
        const baseline = growth(depth => 'x'.repeat(nested(depth).length));
        const measured = growth(nested);
        assert.ok(measured < Math.min(2 * Math.max(baseline, 2) ** 2, 10), `grew ${measured.toFixed(1)}× for twice the depth; text without markers grew ${baseline.toFixed(1)}×`);
    });

    test('a URL in a sidebar ends at the sidebar\'s closing marker, as it always did, wherever the sidebar stands', () => {
        assert.strictEqual(inline('A @see https://medium.com/@user here@ and more'),
            'A <span class="right-sidebar">see <a href="https://medium.com/">https://medium.com/</a></span>user here@ and more');
        for (const before of ['A', 'Longer text']) {
            assert.strictEqual(inline(`${before} $see https://example.com/docs/$ more`),
                `${before} <span class="left-sidebar">see <a href="https://example.com/docs/">https://example.com/docs/</a></span> more`);
        }
        assert.strictEqual(inline('See @http://a.co/x@'), 'See <span class="right-sidebar"><a href="http://a.co/x">http://a.co/x</a></span>');
        // An @ of the other kind in a URL opens nothing: the URL is read whole.
        for (const before of ['a', 'Some text']) {
            assert.strictEqual(inline(`${before} $see https://medium.com/@user now$ and @r@ end.`),
                `${before} <span class="left-sidebar">see <a href="https://medium.com/@user">https://medium.com/@user</a> now</span> and <span class="right-sidebar">r</span> end.`);
        }
    });

    test('what the look-ahead learns does not leak: a sidebar nested in one is read within it, a footnote is counted once', () => {
        assert.strictEqual(inline('x $Note @costs $5 total@ end$ y'),
            'x <span class="left-sidebar">Note <span class="right-sidebar">costs $5 total</span> end</span> y');
        const html = md.render('[[$see [x^[inl] ]{.c} here$]]');
        assert.strictEqual(html.match(/class="footnote-item"/g)?.length, 1, html);
        assert.ok(html.includes('<kbd><span class="left-sidebar">see <span class="c">x<sup class="footnote-ref">'), html);
        assert.strictEqual(inline('@ [[ ab[]{.c}@'), '<span class="right-sidebar"> [[ ab<span class="c"></span></span>');
    });

    test('a rule that tokenizes while it is only asked to skip leaves no footnote behind when no sidebar closes', () => {
        // As a preview plugin from another extension may: `{{…}}` tokenized
        // whatever `silent` says, so the footnote rules list footnotes and count
        // references during a look-ahead that then finds no closer.
        const noisy = preview();
        noisy.inline.ruler.before('sidebars', 'noisy', ((inlineState: unknown) => {
            const state = inlineState as unknown as { src: string; pos: number; posMax: number; md: MarkdownIt.MarkdownIt; push(type: string, tag: string, nesting: number): unknown };
            const src = state.src;
            const end = src.indexOf('}}', state.pos + 2);
            if (src.charCodeAt(state.pos) !== 0x7b || src.charCodeAt(state.pos + 1) !== 0x7b || end === -1 || end > state.posMax) {
                return false;
            }
            const max = state.posMax;
            state.push('noisy_open', 'b', 1);
            state.pos += 2;
            state.posMax = end;
            (state.md.inline as unknown as { tokenize(s: unknown): void }).tokenize(state);
            state.posMax = max;
            state.push('noisy_close', 'b', -1);
            state.pos = end + 2;
            return true;
        }) as never);
        for (const [text, definitions] of [
            ['$a {{x[^1]}} b `$`', '\n\n[^1]: one'],
            ['[^1] $a {{x[^1]}} b `$` [^1]', '\n\n[^1]: one'],
            ['[^1] $a {{x[^2]}} b `$` [^2] [^1]', '\n\n[^1]: one\n[^2]: two'],
            ['[^1] $a {{x^[inl]}} b `$` [^1]', '\n\n[^1]: one'],
            ['$a {{x^[inl]}} b `$` and ^[after]', ''],
            ['$a @b {{x[^2]}} `@` c `$` [^2]', '\n\n[^2]: two'],
        ]) {
            // The same text with the opening marker escaped: no look-ahead at all.
            const escaped = noisy.render(text.replace('$a', '\\$a') + definitions);
            assert.strictEqual(noisy.render(text + definitions), escaped, text);
        }
    });

    test('the sidebars the corpus writes still are sidebars', () => {
        assert.deepStrictEqual(sidebars(inline('Text $sidebar content$ more @right@ end')), ['left:sidebar content', 'right:right']);
        assert.deepStrictEqual(sidebars(inline('$ left body $ and @ right body @.')), ['left: left body ', 'right: right body ']);
        assert.deepStrictEqual(sidebars(inline('WIR SIND SOLDATEN @(3 Min.)@')), ['right:(3 Min.)']);
        assert.deepStrictEqual(sidebars(inline('$left$$left2$@right@@right2@')), ['left:left', 'left:left2', 'right:right', 'right:right2']);
        assert.deepStrictEqual(sidebars(inline('a $costs $5$ b')), ['left:costs $5'], 'a $ that cannot close is the text of one');
    });

    test('a marker inside code, an autolink, inline HTML, a link or after a backslash does not close the sidebar', () => {
        assert.deepStrictEqual(sidebars(inline('$a `b$` c$')), ['left:a <code>b$</code> c']);
        assert.deepStrictEqual(sidebars(inline('@see <https://x.org/@a> now@')), ['right:see <a href="https://x.org/@a">https://x.org/@a</a> now']);
        assert.deepStrictEqual(sidebars(inline('@a <abbr title="@">b</abbr> c@')), ['right:a <abbr title="@">b</abbr> c']);
        assert.deepStrictEqual(sidebars(inline('@a [l](https://x.org/@) b@')), ['right:a <a href="https://x.org/@">l</a> b']);
        assert.deepStrictEqual(sidebars(inline('@a \\@ b@')), ['right:a @ b']);
        assert.deepStrictEqual(sidebars(inline('$a &#36; b$')), ['left:a $ b']);
    });

    test('a sidebar of the other kind inside one is read whole', () => {
        assert.deepStrictEqual(sidebars(inline('@see $x@y$ z@')), ['right:see <span class="left-sidebar">x@y']);
        assert.ok(inline('@see $x@y$ z@').includes('<span class="left-sidebar">x@y</span> z</span>'));
    });

    test('a sidebar in a link\'s text is the link\'s own; one cannot reach into a link', () => {
        assert.strictEqual(inline('[a $b$ c](u) and $x [y$](z)'), '<a href="u">a <span class="left-sidebar">b</span> c</a> and $x <a href="z">y$</a>');
    });

    test('VS Code\'s math extension claims every $ before the sidebar rule sees it; @ sidebars and email addresses are unaffected', async function () {
        const math = vscode.extensions.getExtension('vscode.markdown-math');
        if (math === undefined) {
            this.skip();
        }
        const exported = (await math.activate()) as { extendMarkdownIt?: (md: MarkdownIt.MarkdownIt) => MarkdownIt.MarkdownIt };
        if (!vscode.workspace.getConfiguration('markdown').get<boolean>('math.enabled', true) || exported?.extendMarkdownIt === undefined) {
            this.skip();
        }
        const withMath = exported.extendMarkdownIt(preview());
        const html = withMath.renderInline('$x$ and $ left $ and @right@, mail a@b.c and `@x`');
        assert.strictEqual(html.match(/<annotation encoding="application\/x-tex">/g)?.length, 2, `$x$ and $ left $ are formulas: ${html}`);
        assert.deepStrictEqual(sidebars(html), ['right:right'], 'no left sidebar');
        assert.ok(html.endsWith(', mail a@b.c and <code>@x</code>'), html);
    });
});

suite('Sidenote positions: data-sn is the number behind the letter the stylesheet prints', () => {
    const md = preview();
    /** The `data-sn` of every sidenote and marginal note in `source`, in order; `-` for none. */
    const positions = (source: string): string[] =>
        [...md.render(source).matchAll(/<span class="(?:sn|mn)-ref[^"]*"([^>]*)>/g)]
            .map(([, rest]) => /data-sn="(\d+)"/.exec(rest)?.[1] ?? '-');

    test('the count runs across paragraphs', () => {
        assert.deepStrictEqual(positions('## A\n\n++a|x++ ++b|x++\n\n++c|x++'), ['1', '2', '3']);
    });

    test('a top-level heading starts it again', () => {
        assert.deepStrictEqual(positions('## A\n\n++a|x++\n\n## B\n\n++b|x++'), ['1', '1']);
    });

    test('a note in a heading counts after the heading\'s reset', () => {
        assert.deepStrictEqual(positions('### Title (++Joh. 13:13|x++)\n\n++b|x++'), ['1', '2']);
    });

    test('question items open their own count; after the list the outer one goes on', () => {
        const source = '++a|x++\n\n- Q1 (++b|x++).{.sq}\n- Q2 (++c|x++).{.sq}\n\n++d|x++';
        assert.deepStrictEqual(positions(source), ['1', '1', '1', '2']);
    });

    test('{class=sq} opens a count as {.sq} does', () => {
        assert.deepStrictEqual(positions('++a|x++\n\n- Q (++b|x++).{class=sq}'), ['1', '1']);
    });

    test('a plain item after a question item counts on in its scope', () => {
        const source = '++z|x++\n\n- Q (++a|x++).{.sq}\n- plain ++b|x++';
        assert.deepStrictEqual(positions(source), ['1', '1', '2']);
    });

    test('a nested question item opens a count within its parent\'s', () => {
        // As the lessons write it: a question, its part, an answer, the next question.
        const source = '- Q (++a|x++).{class=sq}\n  - q (++b|x++).{.sq .part}\n  - answer ++c|x++\n- answer ++d|x++';
        const html = md.render(source);
        assert.strictEqual(html.match(/<li class="sq/g)?.length, 2, html);
        assert.deepStrictEqual(positions(source), ['1', '1', '2', '2']);
    });

    test('a quote\'s title does not reset', () => {
        assert.deepStrictEqual(positions('++z|x++\n\n- Q (++a|x++).{.sq}\n\n  > ## Joh. 3:16\n  > ++b|x++'), ['1', '1', '2']);
    });

    test('marginal notes are not counted and carry no position', () => {
        assert.deepStrictEqual(positions('++a|x++ !!b|x!! ++c|x++'), ['1', '-', '2']);
    });

    test('notes before the first heading count from 1', () => {
        assert.deepStrictEqual(positions('++a|x++'), ['1']);
    });

    test('an h6 does not reset', () => {
        assert.deepStrictEqual(positions('## A\n\n++a|x++\n\n###### Label\n\n++b|x++'), ['1', '2']);
    });

    test('an ordered list\'s question item does not reset', () => {
        assert.deepStrictEqual(positions('++a|x++\n\n1. Q (++b|x++).{.sq}'), ['1', '2']);
    });

    test('the value is never wrapped', () => {
        const notes = Array.from({ length: 27 }, (_, i) => `++n${i}|x++`).join(' ');
        assert.strictEqual(positions(notes).pop(), '27');
    });

    test('a pinned note keeps its class and still carries its position', () => {
        const html = md.render('++a|x++{class=sn-7}');
        assert.ok(html.includes('<span class="sn-ref sn-7" data-sn="1">'), html);
    });

    test('a data-sn the author wrote stands alone', () => {
        const html = md.render('++a|x++{data-sn=9}');
        assert.strictEqual(html.match(/data-sn=/g)?.length, 1, html);
        assert.ok(html.includes('data-sn="9"'), html);
    });

    test('the position stays out of the token\'s attributes, which the Visual Editor reads as written ones', () => {
        const inline = md.parse('++a|x++', {}).find(t => t.type === 'inline');
        const open = inline?.children?.find(t => t.type === 'sidenote_open');
        assert.ok(open, 'a sidenote');
        assert.strictEqual(open.attrs, null);
    });
});

suite('Note anchors: the reference text has an element of its own', () => {
    const md = preview();

    test('a sidenote is span.sn-ref > span.sn-anchor + span.sidenote', () => {
        assert.strictEqual(md.renderInline('++r|n++'),
            '<span class="sn-ref" data-sn="1"><span class="sn-anchor">r</span><span class="sidenote">n</span></span>');
    });

    test('a marginal note is span.mn-ref > span.mn-anchor + span.mnote', () => {
        assert.strictEqual(md.renderInline('!!r|n!!'),
            '<span class="mn-ref"><span class="mn-anchor">r</span><span class="mnote">n</span></span>');
    });

    test('attributes stay on the outer span; the reference\'s markup sits inside the anchor', () => {
        assert.strictEqual(md.renderInline('++**r**|n++{.x}'),
            '<span class="sn-ref x" data-sn="1"><span class="sn-anchor"><b>r</b></span><span class="sidenote">n</span></span>');
    });
});

suite('Footnotes in a note: its parts are read with the document\'s footnotes', () => {
    const md = preview();
    /** Each footnote reference's `id/subId`, in document order (nested ones too); an inline footnote's `id/-`. */
    const refs = (source: string): string[] => {
        const found: string[] = [];
        const walk = (tokens: MarkdownIt.Token[]) => tokens.forEach(token => {
            if (token.type === 'footnote_ref') {
                const { id, subId } = token.meta as { id: number; subId?: number };
                found.push(`${id}/${subId ?? '-'}`);
            }
            walk(token.children ?? []);
        });
        walk(md.parse(source, {}));
        return found;
    };
    const items = (html: string) => html.match(/class="footnote-item"/g)?.length ?? 0;

    test('a reference in a sidenote\'s text is a footnote, listed once with the paragraph\'s reference to it', () => {
        const source = 'x ++a|b[^j]++ y[^j]\n\n[^j]: J';
        assert.deepStrictEqual(refs(source), ['0/0', '0/1']);
        const html = md.render(source);
        assert.strictEqual(items(html), 1, html);
        assert.ok(html.includes('<span class="sidenote">b<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup></span>'), html);
        assert.ok(html.includes('y<sup class="footnote-ref"><a href="#fn1" id="fnref1:1">[1:1]</a></sup>'), html);
        assert.ok(html.includes('<p>J <a href="#fnref1" class="footnote-backref">↩︎</a> <a href="#fnref1:1" class="footnote-backref">↩︎</a></p>'), html);
    });

    test('an inline footnote in a sidenote\'s text is listed', () => {
        const html = md.render('x ++a|b^[n]++');
        assert.strictEqual(items(html), 1, html);
        assert.ok(html.includes('<p>n <a href="#fnref1" class="footnote-backref">↩︎</a></p>'), html);
    });

    test('a marginal note\'s text and a note\'s reference text count as well', () => {
        const html = md.render('!!a|b[^j]!!\n\n[^j]: J');
        assert.strictEqual(items(html), 1, html);
        assert.ok(html.includes('<span class="mnote">b<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup></span>'), html);
        assert.deepStrictEqual(refs('++a[^j]|b++\n\n[^j]: J'), ['0/0']);
    });

    test('numbers follow the written order, through the note', () => {
        assert.deepStrictEqual(refs('p[^a] ++x|y[^b] z^[i]++ q[^c] [^b]\n\n[^a]: A\n[^b]: B\n[^c]: C'), ['0/0', '1/0', '2/-', '3/0', '1/1']);
        const html = md.render('p[^a] ++x|y[^b]++ q[^c]\n\n[^c]: C\n[^b]: B\n[^a]: A');
        assert.deepStrictEqual([...html.matchAll(/<li id="fn\d+" class="footnote-item"><p>(\w)/g)].map(m => m[1]), ['A', 'B', 'C']);
    });

    test('a note read during a sidebar\'s look-ahead that finds no closer is counted once', () => {
        assert.deepStrictEqual(refs('$a ++x|y[^j] z^[i]++ `$` w[^j]\n\n[^j]: J'), ['0/0', '1/-', '0/1']);
        assert.strictEqual(items(md.render('$a ++x|y[^j] z^[i]++ `$` w[^j]\n\n[^j]: J')), 2);
    });

    test('a label with no definition stays text in a note as in a paragraph', () => {
        assert.strictEqual(md.renderInline('++a|b[^none]++'),
            '<span class="sn-ref" data-sn="1"><span class="sn-anchor">a</span><span class="sidenote">b[^none]</span></span>');
    });
});

suite('Long notes (#246): a note is as long as its paragraph allows', () => {
    const md = preview();
    const notes = (source: string) => {
        const found: { kind: string; ref: string; note: string }[] = [];
        for (const block of md.parse(source, {})) {
            let part: 'ref' | 'note' | null = null;
            for (const token of block.children ?? []) {
                const [, kind, step] = /^(sidenote|marginal_note)_(open|ref_open|content_open|close)$/.exec(token.type) ?? [];
                if (step === 'open') {found.push({ kind, ref: '', note: '' });}
                else if (step === 'ref_open') {part = 'ref';}
                else if (step === 'content_open') {part = 'note';}
                else if (step === 'close') {part = null;}
                else if (part !== null) {found[found.length - 1][part] += token.type === 'softbreak' ? '\n' : token.content;}
            }
        }
        return found;
    };
    /** Prose of exactly `length` characters, ending in a full stop. */
    const prose = (length: number) => 'Wort und Satz, '.repeat(Math.ceil(length / 15)).slice(0, length - 1) + '.';
    const KINDS = [['++', 'sidenote'], ['!!', 'marginal_note']] as const;

    for (const [marker, kind] of KINDS) {
        for (const length of [999, 1000, 1001, 5000, 20000]) {
            test(`${marker}: a note of ${length} characters is a note`, () => {
                const note = prose(length);
                assert.deepStrictEqual(notes(`Davor ${marker}Vers|${note}${marker} danach.`), [{ kind, ref: 'Vers', note }]);
            });
        }

        test(`${marker}: markup in a long note is read, up to its end`, () => {
            const html = md.renderInline(`a ${marker}Mat. 5:3|${prose(1500)} **fett** [Link](https://example.com/x) \`code\` 1.Petrus 2:9 ${prose(1500)} *Ende*${marker}{.x} b`);
            assert.ok(html.includes('<b>fett</b> <a href="https://example.com/x">Link</a> <code>code</code> 1.Petrus 2:9 '), html);
            assert.ok(html.endsWith('<i>Ende</i></span></span> b'), html.slice(-80));
            assert.ok(!html.includes(marker), 'no marker is left');
        });

        test(`${marker}: two long notes in one paragraph are two notes, also over soft breaks`, () => {
            const [a, b] = [prose(3000), prose(4600)];
            assert.deepStrictEqual(notes(`x ${marker}A|${a}${marker} mitte\n(${marker}B|${b}\n${b}${marker}) y`),
                [{ kind, ref: 'A', note: a }, { kind, ref: 'B', note: `${b}\n${b}` }]);
        });

        test(`${marker}: an unclosed long note does not swallow the next one`, () => {
            for (const before of [' ', '\n', ' (', ' „']) {
                assert.deepStrictEqual(notes(`x ${marker}A|${prose(2000)}${before}${marker}B|kurz${marker} y`), [{ kind, ref: 'B', note: 'kurz' }], JSON.stringify(before));
            }
            for (const ref of ['„B“', '“B”', '"B"', '»B«', '*']) {
                assert.deepStrictEqual(notes(`x ${marker}A|${prose(2000)} ${marker}${ref}|kurz${marker} y`), [{ kind, ref, note: 'kurz' }], ref);
            }
            assert.deepStrictEqual(notes(`x ${marker}A|${prose(2000)} ${marker}B|${prose(2000)}`), [], 'two unclosed ones');
        });

        test(`${marker}: a long note ending in a quotation mark ends there, whatever follows its marker`, () => {
            for (const quote of ['„Zitat“', '“quote”', '»Zitat«', '«citation»', '"quote"', '‚Zitat‘', '(Zitat)']) {
                for (const after of [', dann', '. ^18^ So', '.', ' dann', ')', '; dann', ': dann', '! Dann', '? Dann', ']', '…', '–', '—', '“ dann']) {
                    const note = `${prose(1200)} ${quote}`;
                    assert.deepStrictEqual(notes(`x ${marker}A|${note}${marker}${after} ${marker}w|n${marker} ende`),
                        [{ kind, ref: 'A', note }, { kind, ref: 'w', note: 'n' }], `${quote}${marker}${after}`);
                    assert.deepStrictEqual(notes(`x ${marker}A|${note}${marker}${after} a|b ende`), [{ kind, ref: 'A', note }], `${quote}${marker}${after} a|b`);
                }
            }
        });

        test(`${marker}: attributes glued to a long note ending in a quotation mark are the note's`, () => {
            const html = md.renderInline(`x ${marker}A|${prose(1200)} „Zitat“${marker}{.x} und a|b, ${marker}w|n${marker}`);
            assert.ok(/<span class="(sn|mn)-ref x"/.test(html), html.slice(0, 80));
            assert.ok(!html.includes('{.x}') && html.includes(' und a|b, <span'), html.slice(-160));
        });

        test(`${marker}: a long note ending in a quotation mark ends there before formatting or a note of the other kind`, () => {
            const [other, otherKind] = marker === '++' ? KINDS[1] : KINDS[0];
            const note = `${prose(1200)} „Zitat“`;
            const long = `${marker}A|${note}${marker}`;
            for (const text of [`*${long}* So`, `**${long}** So`, `==${long}== So`, long, `${long}^19^ So `]) {
                assert.deepStrictEqual(notes(`x ${text}${text === long ? '' : ' '}${other}w|n${other} ende`),
                    [{ kind, ref: 'A', note }, { kind: otherKind, ref: 'w', note: 'n' }], text.replace(note, '…'));
            }
        });

        test(`${marker}: a marker before a space opens no long note, though a | follows`, () => {
            const far = prose(1500);
            for (const text of [`In C${marker} (siehe a | b) ${far} Auch C${marker} hier`, `C${marker} kennt \`a|b\`. ${far} Und C${marker}`,
                `g${marker} main.cpp | tee log. ${far} g${marker} weiter`, `Achtung${marker} Ja|Nein ${far} Wirklich${marker}`, `C${marker}\na|b ${far} C${marker}`]) {
                assert.deepStrictEqual(notes(text), [], text.slice(0, 40));
            }
            assert.deepStrictEqual(notes(`x ${marker} A|kurz${marker} y`), [{ kind, ref: ' A', note: 'kurz' }], 'a short one is a note, as it always was');
        });

        test(`${marker}: the next note glued to a word ends an unclosed long one (accepted: nothing tells it from an end)`, () => {
            const note = `${prose(1200)} Wort`;
            assert.deepStrictEqual(notes(`x ${marker}A|${note}${marker}b|n${marker} y`), [{ kind, ref: 'A', note }]);
        });

        test(`${marker}: a note does not reach into the next paragraph`, () => {
            assert.deepStrictEqual(notes(`x ${marker}A|${prose(2000)}\n\n${prose(2000)}${marker} y`), []);
        });

        test(`${marker}: distant markers without a separator near the first are text`, () => {
            const far = prose(1500);
            assert.deepStrictEqual(notes(`C${marker} ${far} C${marker} ende`), []);
            assert.deepStrictEqual(notes(`C${marker} ${far} a|b C${marker} ende`), [], 'a separator too far for a reference');
            assert.deepStrictEqual(notes(`C${marker} ${far} ${marker}B|n${marker} ende`), [{ kind, ref: 'B', note: 'n' }]);
        });

        test(`${marker}: a long note in a link's label ends in the label`, () => {
            const html = md.renderInline(`[a ${marker}b|c](https://example.com) ${prose(1500)}`);
            assert.ok(html.startsWith(`<a href="https://example.com">a ${marker}b|c</a>`), html.slice(0, 80));
        });
    }

    test('distant prices and addresses make no sidebar', () => {
        const far = prose(1500);
        const html = md.renderInline(`kostet $5 | ${far} oder $10, a@example.com | ${far} b@example.com`);
        assert.ok(!html.includes('sidebar'), html);
    });

    test('unmatched markers: four times the text costs about four times the time', () => {
        const alone = new MarkdownIt();
        alone.use(sidenotePlugin);
        const far = prose(1100);
        const texts: [string, (n: number) => string][] = [
            ['markers alone', n => 'a ++ b '.repeat(n * 40)],
            ['a marker with a separator', n => 'a ++b|c '.repeat(n * 40)],
            ['unclosed long notes', n => `++a|${far} `.repeat(n)],
            ['one of each, brackets after', n => '++a|b !!c|d ' + '[x '.repeat(n * 40)],
        ];
        for (const [name, text] of texts) {
            const growth = fastest(() => alone.render(text(400))) / fastest(() => alone.render(text(100)));
            assert.ok(growth < 10, `${name}: grew ${growth.toFixed(1)}×`);
        }
    });
});
