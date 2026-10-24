// CPU/allocation comparison with a mocked VS Code API; excludes IPC, rendering and debounce wait.
// Usage: npm run benchmark -- --baseline <git-ref>
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { createEnvironment, root } = require('./helpers.cjs');

const args = process.argv.slice(2);
if (args.length > 0 && (args.length !== 2 || args[0] !== '--baseline')) {
    throw new Error('Usage: npm run benchmark -- [--baseline <git-ref>]');
}
const row = '<div class="flex items-center gap-2 p-4 w-full text-sm font-medium bg-white rounded-lg hover:bg-slate-50 md:px-6 w-[var(--size)]">item</div>\n';
const cases = [['current', undefined]];
if (args[1]) {
    const sources = new Map();
    const revision = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', args[1] + '^{commit}'], {
        cwd: root, encoding: 'utf8',
    }).trim();
    cases.unshift(['baseline', filename => {
        const relative = path.relative(root, filename).split(path.sep).join('/');
        if (!sources.has(relative)) {
            sources.set(relative, execFileSync('git', ['show', revision + ':' + relative], { cwd: root, encoding: 'utf8' }));
        }
        return sources.get(relative);
    }]);
}
function median(values) {
    return +values.sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(3);
}

console.log('Node ' + process.version + '; mock API; 10,000 lines / 120,000 tokens; 40 visible lines.');
for (const [label, readSource] of cases) {
    const env = createEnvironment(readSource);
    const { HighlightManager } = env.load('src/_app/highlight-manager.ts');
    const doc = env.document(row.repeat(10000)), editor = env.editor(doc, 4900, 4939);
    env.setEditors([editor]);
    const manager = new HighlightManager();
    manager.register({ subscriptions: [], extensionMode: 1 });
    const timings = {};
    for (const kind of ['class replacement', 'class insert/delete', 'outside-class replacement']) {
        const samples = [];
        for (let i = 0; i < 20; i++) {
            const offset = kind === 'outside-class replacement' ? doc.text.indexOf('>') + 1 : doc.text.indexOf('p-') + 2;
            const length = kind === 'class insert/delete' ? (i % 2 ? 1 : 0) : 1;
            const inserted = kind === 'class insert/delete' ? (i % 2 ? '' : '1')
                : kind === 'outside-class replacement' ? (i % 2 ? 'i' : 'I') : (i % 2 ? '4' : '8');
            const pending = env.edit(doc, offset, length, inserted);
            const start = performance.now();
            env.emit('change', { document: doc, contentChanges: [pending.change] });
            env.clock.tick(150);
            if (i >= 5) samples.push(performance.now() - start);
        }
        timings[kind] = median(samples);
    }
    const burstSamples = [];
    const readsBeforeBursts = doc.reads;
    for (let i = 0; i < 20; i++) {
        let elapsed = 0;
        for (let j = 0; j < 3; j++) {
            const pending = env.edit(doc, doc.text.indexOf('p-') + 2, 1, String((i + j) % 9));
            // Exclude the mock document's string copying and line-index updates.
            const start = performance.now();
            env.emit('change', { document: doc, contentChanges: [pending.change] });
            env.clock.tick(j === 2 ? 150 : 50);
            elapsed += performance.now() - start;
        }
        if (i >= 5) burstSamples.push(elapsed);
    }
    timings['class burst (3 changes)'] = median(burstSamples);
    const burstDocumentReads = doc.reads - readsBeforeBursts;
    const pending = env.edit(doc, doc.text.indexOf('p-') + 2, 1, '6');
    env.counts.ranges = 0;
    env.counts.positions = 0;
    const reads = doc.reads;
    env.emit('change', { document: doc, contentChanges: [pending.change] });
    env.clock.tick(150);
    const allocations = { ...env.counts, getText: doc.reads - reads };
    editor.calls = 0;
    env.setEditors([editor]);

    const { extractClassTokens } = env.load('src/_libs');
    const unfinishedHelpers = [];
    for (const count of [6400, 12800, 25600]) {
        const input = 'cn('.repeat(count), samples = [];
        for (let i = 0; i < 3; i++) {
            const start = performance.now();
            extractClassTokens(input);
            samples.push(performance.now() - start);
        }
        unfinishedHelpers.push({ characters: input.length, medianMs: median(samples) });
    }

    const dense = createEnvironment(readSource);
    const DenseManager = dense.load('src/_app/highlight-manager.ts').HighlightManager;
    const denseDocument = dense.document(row.repeat(10000).replaceAll('\n', ''));
    const denseEditor = dense.editor(denseDocument, 0, 0);
    dense.setEditors([denseEditor]);
    const denseManager = new DenseManager();
    denseManager.register({ subscriptions: [], extensionMode: 1 });
    console.log(JSON.stringify({
        label, medianMs: timings, classEditAllocations: allocations,
        retainedRanges: editor.ranges().length, unchangedVisibilityCalls: editor.calls,
        burstDocumentReads, unfinishedHelpers, singleLineRanges: denseEditor.ranges().length,
    }, null, 2));
    denseManager.dispose();
    manager.dispose();
}
