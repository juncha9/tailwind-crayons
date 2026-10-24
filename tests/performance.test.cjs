const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { createEnvironment, root } = require('./helpers.cjs');
const batch = pending => pending == null ? undefined : [pending];

function setupStore() {
    const env = createEnvironment();
    const { TokenStore } = env.load('src/_app/token-store.ts');
    const { extractClassTokens } = env.load('src/_libs');
    return { ...env, TokenStore, extractClassTokens };
}

function setupManager(text = '<div class="flex p-4"></div>') {
    const env = createEnvironment();
    const doc = env.document(text);
    const editor = env.editor(doc, 0, Math.min(39, doc.lineCount - 1));
    env.setEditors([editor]);
    const { HighlightManager } = env.load('src/_app/highlight-manager.ts');
    const manager = new HighlightManager();
    manager.register({ subscriptions: [], extensionMode: 1 });
    return { ...env, createEditor: env.editor, doc, editor, manager };
}

test('editing long helper/attribute literals preserves all tokens without reading the whole document', () => {
    for (const initial of [
        'const x = cn(\n' + Array.from({ length: 24 }, (_, i) => "  'p-" + (i + 1) + "',").join('\n') + '\n);',
        '<div class="' + Array.from({ length: 24 }, (_, i) => '\n p-' + (i + 1)).join('') + '\n">',
    ]) {
        const env = setupStore(), doc = env.document(initial), store = new env.TokenStore();
        const before = store.getOrExtract(doc);
        const pending = env.edit(doc, initial.indexOf('p-12'), 1, 'm');
        const actual = store.getOrExtract(doc, batch(pending));
        assert.deepEqual(actual, env.extractClassTokens(doc.text));
        assert.equal(actual.length, 24);
        assert.equal(doc.reads, 1);
        assert.equal(actual[0], before[0], 'unchanged tokens are reused');
    }
});

test('helper renames invalidate the whole call, including tokens far from the edit', () => {
    const env = setupStore(), store = new env.TokenStore();
    const doc = env.document("const x = cn(\n" + "  'p-4',\n".repeat(24) + ');');
    store.getOrExtract(doc);
    const pending = env.edit(doc, doc.text.indexOf('cn('), 2, 'zz');
    assert.deepEqual(store.getOrExtract(doc, batch(pending)), []);
    assert.equal(doc.reads, 2);
});

test('structural edits and token boundary edits agree with a full parse', () => {
    const env = setupStore();
    const cases = [
        ['<div class="flex p-4 text-sm">', 'p-4', 3, ''],
        ['<div class="flex p-4 text-sm">', 'p-4', 0, 'm-'],
        ['<div class="flex p-4 text-sm">', ' text-sm', 0, '0'],
        ['<div class="flex p-4 text-sm">', 'p-4', 1, 'border'],
        ['<div class="flex p-4 text-sm">', 'p-4', 3, 'grid gap-2'],
        ['<div class="flex p-4 text-sm">', 'p-4', 3, 'grid\n gap-2'],
        ['<div class="flex p-4 text-sm">', 'p-4', 3, 'grid\r gap-2'],
        ['<div class="flex p-4 text-sm">', 'p-4', 3, 'grid\r\n gap-2'],
        ['<div class="flex p-4 text-sm">', 'p-4', 0, '"'],
        ['const x = cn("flex p-4");', 'p-4', 0, '\\'],
        ['const x = cn(\x60flex p-4\x60);', 'p-4', 0, '$' + '{x}'],
        ['<div class="flex bg-[var(--color)]">', 'color', 5, 'brand'],
        ['<div class="flex hover:bg-blue-500">', 'hover:', 6, ''],
    ];
    for (const [initial, needle, length, inserted] of cases) {
        const doc = env.document(initial), store = new env.TokenStore();
        store.getOrExtract(doc);
        const pending = env.edit(doc, initial.indexOf(needle), length, inserted);
        assert.deepEqual(store.getOrExtract(doc, batch(pending)), env.extractClassTokens(doc.text), JSON.stringify({ initial, needle, inserted }));
    }
});

test('missed versions, stale events and batched edits fall back to a full parse', () => {
    const env = setupStore();
    for (const kind of ['gap', 'stale', 'batch']) {
        const doc = env.document('<div class="flex p-4">'), store = new env.TokenStore();
        store.getOrExtract(doc);
        const first = env.edit(doc, doc.text.indexOf('flex'), 4, 'grid');
        const second = env.edit(doc, doc.text.indexOf('p-4'), 3, 'px-8');
        const pending = kind === 'gap' ? second : kind === 'stale' ? first : undefined;
        assert.deepEqual(store.getOrExtract(doc, batch(pending)), env.extractClassTokens(doc.text));
        assert.equal(doc.reads, 2);
    }
});

test('every sample token supports replacement, insertion and deletion without losing neighboring tokens', () => {
    const env = setupStore();
    let checked = 0;
    for (const file of fs.readdirSync(path.join(root, 'samples')).filter(name => /\.(html|tsx|vue|svelte|astro)$/.test(name))) {
        const original = fs.readFileSync(path.join(root, 'samples', file), 'utf8');
        for (const token of env.extractClassTokens(original)) {
            for (const [length, inserted] of [[1, 'm'], [0, 'x'], [1, '']]) {
                const doc = env.document(original), store = new env.TokenStore();
                store.getOrExtract(doc);
                const pending = env.edit(doc, token.start, length, inserted);
                assert.deepEqual(store.getOrExtract(doc, batch(pending)), env.extractClassTokens(doc.text), file + ': ' + token.raw);
                checked++;
            }
        }
    }
    assert.ok(checked > 1500);
});

test('scheduler bounds bursts, debounces per document and cancels timers on disposal', () => {
    const env = createEnvironment();
    const { RefreshScheduler } = env.load('src/_app/refresh-scheduler.ts');
    const calls = [], scheduler = new RefreshScheduler((...args) => calls.push(args));
    const doc = env.document('<div class="p-4">');
    const first = env.edit(doc, doc.text.indexOf('4'), 1, '8');
    scheduler.schedule(doc, [first.change]);
    env.clock.tick(149);
    assert.equal(calls.length, 0);
    for (let i = 0; i < 5000; i++) scheduler.schedule(doc, [first.change]);
    assert.equal(env.clock.tasks.size, 1);
    assert.equal(scheduler.pending.get(doc).changes, undefined, 'invalid or excessive bursts retain no change strings');
    env.clock.tick(150);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1], undefined);
    scheduler.schedule(doc, [first.change]);
    scheduler.dispose();
    assert.equal(env.clock.tasks.size, 0);
    env.clock.tick(1000);
    assert.equal(calls.length, 1);
    scheduler.schedule(doc, [first.change]);
    assert.equal(env.clock.tasks.size, 0);
});

test('scheduler retains small changes, but drops large or multi-cursor changes', () => {
    const env = createEnvironment();
    const { RefreshScheduler } = env.load('src/_app/refresh-scheduler.ts');
    const calls = [], scheduler = new RefreshScheduler((...args) => calls.push(args));
    const doc = env.document('<div class="p-4">');
    const pending = env.edit(doc, doc.text.indexOf('4'), 1, '8');
    scheduler.schedule(doc, [pending.change]);
    scheduler.flush(doc);
    assert.deepEqual(calls.pop()[1], [pending]);
    assert.equal(env.clock.tasks.size, 0);
    scheduler.schedule(doc, [{ ...pending.change, text: 'x'.repeat(10000) }]);
    scheduler.flush(doc);
    assert.equal(calls.pop()[1], undefined);
    scheduler.schedule(doc, [pending.change, pending.change]);
    scheduler.flush(doc);
    assert.equal(calls.pop()[1], undefined);
});

test('both split editors repaint after an edit, with a single document read', () => {
    const env = setupManager();
    const second = env.createEditor(env.doc);
    env.setEditors([env.editor, second]);
    env.editor.calls = second.calls = 0;
    const pending = env.edit(env.doc, env.doc.text.indexOf('p-4'), 3, 'm-8');
    env.emit('change', { document: env.doc, contentChanges: [pending.change] });
    assert.equal(env.clock.tasks.size, 1);
    env.clock.tick(150);
    assert.equal(env.editor.calls, 14);
    assert.equal(second.calls, 14);
    assert.deepEqual(env.editor.ranges(), second.ranges());
    assert.equal(env.doc.reads, 1);
    env.manager.dispose();
});

test('unchanged visibility and scrolling inside the padding do no extra painting or text reads', () => {
    const env = setupManager('<div class="flex p-4"></div>\n'.repeat(1000));
    env.editor.calls = 0;
    env.setEditors([env.editor]);
    env.scroll(env.editor, 1, 40);
    assert.equal(env.editor.calls, 0);
    assert.equal(env.doc.reads, 1);
    env.manager.dispose();
});

test('scrolling replaces old ranges and handles separate folded ranges', () => {
    const env = setupManager('<div class="flex p-4"></div>\n'.repeat(1000));
    env.scroll(env.editor, 500, 539);
    const ranges = env.editor.ranges();
    assert.equal(ranges.length, 80 * 2);
    assert.ok(ranges.every(range => range.start.line >= 480 && range.end.line <= 559));
    env.editor.visibleRanges = [
        new env.vscode.Range(new env.vscode.Position(10, 0), new env.vscode.Position(12, 0)),
        new env.vscode.Range(new env.vscode.Position(900, 0), new env.vscode.Position(902, 0)),
    ];
    env.emit('viewport', { textEditor: env.editor });
    assert.ok(env.editor.ranges().every(range => range.start.line < 33 || range.start.line >= 880));
    assert.equal(env.doc.reads, 1);
    env.manager.dispose();
});

test('viewport selection matches a full filter and deduplicates spanning tokens', () => {
    const env = setupStore();
    const { visibleTokens } = env.load('src/_app/visible-tokens.ts');
    const tokens = env.extractClassTokens('<div class="flex w-[calc(1 +\n 2)] p-4">');
    const windows = [{ start: 17, end: 24 }, { start: 27, end: 34 }];
    const expected = tokens.filter(token => windows.some(window => token.end > window.start && token.start < window.end));
    assert.deepEqual([...visibleTokens(tokens, windows)], expected);
});

test('scroll events during an edit keep the debounce and paint the latest viewport', () => {
    const env = setupManager('<div class="flex p-4"></div>\n'.repeat(1000));
    const pending = env.edit(env.doc, env.doc.text.indexOf('4'), 1, '8');
    env.emit('change', { document: env.doc, contentChanges: [pending.change] });
    env.editor.calls = 0;
    env.scroll(env.editor, 500, 539);
    assert.equal(env.editor.calls, 0);
    env.clock.tick(150);
    assert.ok(env.editor.ranges().every(range => range.start.line >= 480 && range.end.line <= 559));
    env.manager.dispose();
});

test('hidden and closed documents release caches and pending timers', () => {
    const env = setupManager();
    const pending = env.edit(env.doc, env.doc.text.indexOf('4'), 1, '8');
    env.emit('change', { document: env.doc, contentChanges: [pending.change] });
    env.setEditors([]);
    assert.equal(env.clock.tasks.size, 0);
    assert.equal(env.editor.ranges().length, 0);
    env.setEditors([env.editor]);
    assert.equal(env.doc.reads, 2, 'hidden documents are reparsed on return');
    env.doc.isClosed = true;
    env.emit('close', env.doc);
    assert.equal(env.manager.tokenStore.cache.has(env.doc), false);
    assert.equal(env.manager.visibleEditors.size, 0);
    env.manager.dispose();
});

test('disable clears caches and timers; disabled, unsupported and empty edits schedule no work', () => {
    const env = setupManager();
    const pending = env.edit(env.doc, env.doc.text.indexOf('4'), 1, '8');
    env.emit('change', { document: env.doc, contentChanges: [pending.change] });
    env.setEnabled(false);
    assert.equal(env.clock.tasks.size, 0);
    assert.equal(env.manager.tokenStore.cache.has(env.doc), false);
    assert.equal(env.editor.ranges().length, 0);
    env.editor.calls = 0;
    env.emit('change', { document: env.doc, contentChanges: [pending.change] });
    env.clock.tick(500);
    assert.equal(env.editor.calls, 0);
    env.setEnabled(true);
    assert.equal(env.doc.reads, 2);
    env.editor.calls = 0;
    env.emit('change', { document: env.doc, contentChanges: [] });
    const plain = env.document('hello', 'plaintext'), editor = env.createEditor(plain);
    env.setEditors([env.editor, editor]);
    env.emit('change', { document: plain, contentChanges: [pending.change] });
    assert.equal(env.clock.tasks.size, 0);
    assert.equal(env.editor.calls, 0);
    assert.equal(plain.reads, 0);
    env.manager.dispose();
});

test('CRLF and CR documents use the document position mapping', () => {
    for (const newline of ['\r\n', '\r']) {
        const env = setupManager('<div class="flex">' + newline + '<div class="p-4">');
        const positions = env.editor.ranges().map(range => [range.start.line, range.start.character]);
        assert.deepEqual(positions.sort((a, b) => a[0] - b[0]), [[0, 12], [1, 12]]);
        env.manager.dispose();
    }
});

test('large documents allocate decoration ranges for the viewport, not the whole file', () => {
    const row = '<div class="flex p-4 hover:bg-blue-500 w-[var(--size)]"></div>\n';
    const env = setupManager(row.repeat(10000));
    // 40 visible lines plus 20 lines of padding at the start of a document.
    assert.equal(env.editor.ranges().length, 60 * 7);
    assert.ok(env.counts.ranges < 500);
    assert.ok(env.counts.positions < 1000);
    assert.equal(env.doc.reads, 1);
    env.manager.dispose();
});

test('edits at every offset preserve full-parse results, including trailing newlines and delimiters', () => {
    const env = setupStore();
    const initial = '<div class="flex p-4 hover:bg-red-500">\n' + "const x = cn('p-2', 'text-sm');";
    for (let offset = 0; offset <= initial.length; offset++) {
        for (const inserted of ['', 'm', '-', ' ', '\n', 'x\n', 'x\r', "'", '"', '[', ']', '\\', ':']) {
            for (const length of [0, Math.min(1, initial.length - offset)]) {
                const doc = env.document(initial), store = new env.TokenStore();
                store.getOrExtract(doc);
                const pending = env.edit(doc, offset, length, inserted);
                assert.deepEqual(store.getOrExtract(doc, batch(pending)), env.extractClassTokens(doc.text),
                    JSON.stringify({ offset, length, inserted }));
            }
        }
    }
});

test('different split viewports remain independent and hiding one preserves the other cache', () => {
    const env = setupManager('<div class="flex p-4"></div>\n'.repeat(1000));
    const second = env.createEditor(env.doc, 800, 839);
    env.setEditors([env.editor, second]);
    const pending = env.edit(env.doc, env.doc.text.indexOf('p-4'), 3, 'bg-red-500');
    env.emit('change', { document: env.doc, contentChanges: [pending.change] });
    env.clock.tick(150);
    assert.ok(env.editor.ranges().every(range => range.start.line < 60));
    assert.ok(second.ranges().every(range => range.start.line >= 780 && range.end.line <= 859));
    const reads = env.doc.reads;
    env.setEditors([second]);
    assert.equal(env.editor.ranges().length, 0);
    assert.equal(env.doc.reads, reads);
    assert.ok(second.ranges().length > 0);
    env.manager.dispose();
});

test('an immediate visibility refresh consumes the pending edit and prevents a second repaint', () => {
    const env = setupManager();
    const pending = env.edit(env.doc, env.doc.text.indexOf('4'), 1, '8');
    env.emit('change', { document: env.doc, contentChanges: [pending.change] });
    env.editor.calls = 0;
    env.setEditors([env.editor]);
    assert.equal(env.editor.calls, 14);
    assert.equal(env.clock.tasks.size, 0);
    env.clock.tick(150);
    assert.equal(env.editor.calls, 14);
    env.manager.dispose();
});

test('language close/open events refresh an existing editor without a visibility event', () => {
    const env = setupManager();
    env.emit('close', env.doc);
    env.doc.languageId = 'plaintext';
    env.emit('open', env.doc);
    assert.equal(env.editor.ranges().length, 0);
    env.emit('close', env.doc);
    env.doc.languageId = 'html';
    env.emit('open', env.doc);
    assert.equal(env.editor.ranges().length, 2);
    const pending = env.edit(env.doc, env.doc.text.indexOf('4'), 1, '8');
    env.editor.calls = 0;
    env.emit('change', { document: env.doc, contentChanges: [pending.change] });
    env.clock.tick(150);
    assert.equal(env.editor.calls, 14);
    env.manager.dispose();
});
