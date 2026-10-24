const assert = require('node:assert/strict');
const test = require('node:test');
const { createEnvironment } = require('./helpers.cjs');

function setupStore() {
    const env = createEnvironment();
    const { TokenStore } = env.load('src/_app/token-store.ts');
    return { ...env, store: new TokenStore(), ...env.load('src/_libs'), ...env.load('src/_defs') };
}

function setupManager(t, text, first = 0, last = 39) {
    const env = createEnvironment(), doc = env.document(text);
    const editor = env.editor(doc, first, Math.min(last, doc.lineCount - 1));
    env.setEditors([editor]);
    const { HighlightManager } = env.load('src/_app/highlight-manager.ts');
    const manager = new HighlightManager();
    manager.register({ subscriptions: [], extensionMode: 1 });
    t.after(() => manager.dispose());
    return { ...env, doc, editor, manager, ...env.load('src/_defs') };
}

test('a burst of insertions and deletions inside one token matches a full parse', () => {
    const env = setupStore(), doc = env.document('<div class="flex p-4 text-sm">');
    env.store.getOrExtract(doc);
    const start = doc.text.indexOf('p-4');
    const changes = [
        env.edit(doc, start + 2, 1, '8'),
        env.edit(doc, start + 3, 0, '00'),
        env.edit(doc, start, 1, 'm'),
        env.edit(doc, start + 2, 1, ''),
    ];
    const actual = env.store.getOrExtract(doc, changes);
    assert.deepEqual(actual, env.extractClassTokens(doc.text));
    assert.equal(actual[1].raw, 'm-00');
    assert.equal(doc.reads, 1);
});

test('a zero-net-length burst reuses all unaffected tokens', () => {
    const env = setupStore(), doc = env.document('<div class="p-4 flex text-sm">');
    const before = env.store.getOrExtract(doc), offset = doc.text.indexOf('4');
    const changes = [env.edit(doc, offset, 0, '0'), env.edit(doc, offset, 1, '')];
    const after = env.store.getOrExtract(doc, changes);
    assert.deepEqual(after, before);
    assert.equal(after[1], before[1]);
    assert.equal(after[2], before[2]);
    assert.equal(doc.reads, 1);
});

test('deleting and recreating a whole token within a batch keeps its neighbors', () => {
    const env = setupStore(), doc = env.document('<div class="p-4 flex">');
    env.store.getOrExtract(doc);
    const offset = doc.text.indexOf('p-4');
    const changes = [env.edit(doc, offset, 3, ''), env.edit(doc, offset, 0, 'grid')];
    assert.deepEqual(env.store.getOrExtract(doc, changes), env.extractClassTokens(doc.text));
    assert.equal(doc.reads, 1);
});

test('continuous typing is debounced once without rereading document text', t => {
    const env = setupManager(t, '<div class="p-4 flex"></div>\n'.repeat(1000));
    env.editor.calls = 0;
    for (const value of ['8', '6', '2']) {
        const pending = env.edit(env.doc, env.doc.text.indexOf('p-') + 2, 1, value);
        env.emit('change', { document: env.doc, contentChanges: [pending.change] });
        env.clock.tick(60);
    }
    assert.equal(env.editor.calls, 0);
    env.clock.tick(150);
    assert.equal(env.doc.reads, 1);
    assert.equal(env.editor.calls, 14);
});

test('structural edits, different tokens, and non-contiguous versions require a full parse', () => {
    for (const kind of ['structural', 'different token', 'missed version']) {
        const env = setupStore(), doc = env.document('<div class="p-4 flex">');
        env.store.getOrExtract(doc);
        const first = env.edit(doc, doc.text.indexOf('4'), 1, '8');
        const second = kind === 'different token'
            ? env.edit(doc, doc.text.indexOf('flex'), 4, 'grid')
            : env.edit(doc, doc.text.indexOf('8'), 1, kind === 'structural' ? '4 gap-2' : '6');
        if (kind === 'missed version') second.version++;
        assert.deepEqual(env.store.getOrExtract(doc, [first, second]), env.extractClassTokens(doc.text));
        assert.equal(doc.reads, 2, kind);
    }
});

test('pending batches respect both count and character budgets and cannot restart after overflow', () => {
    for (const budget of ['count', 'characters']) {
        const env = setupStore();
        const { RefreshScheduler } = env.load('src/_app/refresh-scheduler.ts');
        const calls = [], scheduler = new RefreshScheduler((...args) => calls.push(args));
        const width = budget === 'count' ? 1 : 200;
        const doc = env.document('x'.repeat(width));
        const count = budget === 'count' ? env.MAX_PENDING_CHANGES : Math.floor(env.MAX_PENDING_CHARACTERS / (width * 2));
        for (let i = 0; i < count; i++) {
            const pending = env.edit(doc, 0, width, 'y'.repeat(width));
            scheduler.schedule(doc, [pending.change]);
        }
        assert.equal(scheduler.pending.get(doc).changes.length, count);
        for (let i = 0; i < 2; i++) {
            const pending = env.edit(doc, 0, width, 'z'.repeat(width));
            scheduler.schedule(doc, [pending.change]);
            assert.equal(scheduler.pending.get(doc).changes, undefined);
        }
        assert.equal(env.clock.tasks.size, 1);
        scheduler.flush(doc);
        assert.equal(calls[0][1], undefined);
        scheduler.dispose();
    }
});

test('documents over the source budget skip getText and recover when shortened', t => {
    const { MAX_DOCUMENT_CHARACTERS } = createEnvironment().load('src/_defs');
    const prefix = '<div class="flex">';
    const env = setupManager(t, prefix + ' '.repeat(MAX_DOCUMENT_CHARACTERS));
    assert.equal(env.doc.reads, 0);
    assert.equal(env.editor.ranges().length, 0);
    env.scroll(env.editor, 0, 0);
    assert.equal(env.doc.reads, 0);
    const pending = env.edit(env.doc, prefix.length, MAX_DOCUMENT_CHARACTERS, '');
    env.emit('change', { document: env.doc, contentChanges: [pending.change] });
    env.clock.tick(150);
    assert.equal(env.doc.reads, 1);
    assert.equal(env.editor.ranges().length, 1);
});

test('crossing the source budget removes old highlights and retained tokens', t => {
    const env = setupManager(t, '<div class="flex">');
    const pending = env.edit(env.doc, env.doc.text.length, 0, ' '.repeat(env.MAX_DOCUMENT_CHARACTERS));
    env.emit('change', { document: env.doc, contentChanges: [pending.change] });
    env.clock.tick(150);
    assert.equal(env.doc.reads, 1, 'only the initial small document was read');
    assert.equal(env.editor.ranges().length, 0);
    assert.deepEqual(env.manager.tokenStore.cache.get(env.doc).tokens, []);
});

test('source and token budgets allow their boundaries and reject excess without a partial index', () => {
    const env = setupStore(), prefix = '<div class="flex">';
    assert.equal(env.extractClassTokens(prefix.padEnd(env.MAX_DOCUMENT_CHARACTERS)).length, 1);
    assert.deepEqual(env.extractClassTokens(prefix.padEnd(env.MAX_DOCUMENT_CHARACTERS + 1)), []);
    assert.equal(env.extractClassTokens('<div class="' + 'p '.repeat(env.MAX_CLASS_TOKENS) + '">').length, env.MAX_CLASS_TOKENS);
    const doc = env.document('<div class="' + 'p '.repeat(env.MAX_CLASS_TOKENS + 1) + '">');
    assert.deepEqual(env.store.getOrExtract(doc), []);
    assert.deepEqual(env.store.getOrExtract(doc), []);
    assert.equal(doc.reads, 1, 'a skipped token-heavy version is not repeatedly rescanned');
});

test('a dense single line cannot allocate more than the decoration budget', t => {
    const env = setupManager(t, '<div class="' + 'hover:bg-red-500 '.repeat(10000) + '">');
    assert.equal(env.editor.ranges().length, env.MAX_DECORATION_RANGES);
    assert.ok(env.counts.ranges <= env.MAX_DECORATION_RANGES + 1);
});

test('the range budget also limits annotations within one arbitrary-value token', t => {
    const env = setupManager(t, '<div class="w-[' + '--size_'.repeat(6000).split('_').join(' ') + ']">');
    assert.equal(env.editor.ranges().length, env.MAX_DECORATION_RANGES);
    assert.ok(env.counts.ranges <= env.MAX_DECORATION_RANGES + 1);
});

test('visible lines take priority over dense padding and capped paints repaint on scroll', t => {
    const rows = Array(100).fill('<div class="flex">');
    rows[20] = '<div class="' + 'p-4 '.repeat(6000) + '">';
    const env = setupManager(t, rows.join('\n'), 40, 40);
    assert.ok(env.editor.ranges().some(range => range.start.line === 40));
    assert.equal(env.editor.ranges().length, env.MAX_DECORATION_RANGES);
    env.editor.calls = 0;
    env.scroll(env.editor, 41, 41);
    assert.equal(env.editor.calls, 14);
    assert.ok(env.editor.ranges().some(range => range.start.line === 41));
    assert.ok(env.editor.ranges().every(range => range.start.line >= 21));
});

test('streamed extraction preserves mixed attributes, helpers, comments, and escaped literals', () => {
    const env = setupStore();
    const text = '<div class="p-4">\n' +
        "cn('flex', /* ')' ignored */ other('grid'), // ')' ignored\n 'text-sm');\n" +
        '<div className={`bg-red-500`}>\n' + 'cn`m-2`;';
    const tokens = env.extractClassTokens(text);
    assert.deepEqual(tokens.map(token => token.raw), ['p-4', 'flex', 'grid', 'text-sm', 'bg-red-500', 'm-2']);
    assert.ok(tokens.every(token => text.slice(token.start, token.end) === token.raw));
    const escaped = String.raw`cn('content-[\'x\'] flex', 'p-2')`;
    assert.deepEqual(env.extractClassTokens(escaped).map(token => token.raw), [String.raw`content-[\'x\']`, 'flex', 'p-2']);
});

test('unfinished outer helpers preserve complete nested calls and later valid helpers', () => {
    const env = setupStore();
    const text = "cn('unfinished', cn('flex'), cn('p-4')\n<div class=\"text-sm\">";
    assert.deepEqual(env.extractClassTokens(text).map(token => token.raw), ['flex', 'p-4', 'text-sm']);
    assert.deepEqual(env.extractClassTokens("cn('flex'); cn('p-2');").map(token => token.raw), ['flex', 'p-2']);
});

test('deeply unfinished helper calls complete without recursion or repeated suffix scans', () => {
    const env = setupStore();
    assert.deepEqual(env.extractClassTokens('cn('.repeat(25600)), []);
    assert.deepEqual(env.extractClassTokens('cn('.repeat(2000) + "'flex'" + ')'.repeat(2000)).map(token => token.raw), ['flex']);
});

test('one helper with many literals avoids spread-argument limits', () => {
    const env = setupStore();
    const tokens = env.extractClassTokens('cn(' + "'p-4',".repeat(150000) + ')');
    assert.equal(tokens.length, 150000);
    assert.equal(tokens.at(-1).raw, 'p-4');
});

test('two-segment exact prefixes classify drop-shadow utilities correctly', () => {
    const env = setupStore();
    for (const raw of ['drop-shadow-sm', 'drop-shadow-xl', 'hover:drop-shadow-[0_1px_2px_black]']) {
        const parsed = env.parseRawClass(raw);
        assert.equal(parsed.category, 'surface');
        assert.equal(parsed.anchorLength, 'drop-shadow'.length);
    }
});
