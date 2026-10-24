const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');

function createEnvironment(readSource = filename => fs.readFileSync(filename, 'utf8')) {
    const listeners = new Map();
    const clock = {
        now: 0, tasks: new Map(),
        setTimeout(callback, delay) {
            const id = {};
            this.tasks.set(id, { callback, at: this.now + delay });
            return id;
        },
        clearTimeout(id) { this.tasks.delete(id); },
        tick(duration) {
            this.now += duration;
            for (const [id, task] of [...this.tasks]) {
                if (task.at <= this.now && this.tasks.delete(id)) task.callback();
            }
        },
    };
    const counts = { ranges: 0, positions: 0 };
    class Position {
        constructor(line, character) {
            this.line = line;
            this.character = character;
            counts.positions++;
        }
    }
    class Range {
        constructor(start, end) {
            this.start = start;
            this.end = end;
            counts.ranges++;
        }
    }
    const subscribe = name => callback => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(callback);
        return { dispose: () => listeners.get(name).delete(callback) };
    };
    let enabled = true;
    let nextDecoration = 0;
    const vscode = {
        Position, Range,
        ExtensionMode: { Development: 2 },
        ConfigurationTarget: { Workspace: 2, Global: 1 },
        window: {
            visibleTextEditors: [],
            createTextEditorDecorationType: options => ({
                key: String(nextDecoration++), options, dispose() {},
            }),
            onDidChangeVisibleTextEditors: subscribe('visible'),
            onDidChangeTextEditorVisibleRanges: subscribe('viewport'),
            setStatusBarMessage() {},
        },
        workspace: {
            getConfiguration: () => ({
                get: () => enabled,
                inspect: () => ({}),
                update: async (_key, value) => setEnabled(value),
            }),
            onDidChangeTextDocument: subscribe('change'),
            onDidCloseTextDocument: subscribe('close'),
            onDidOpenTextDocument: subscribe('open'),
            onDidChangeConfiguration: subscribe('config'),
        },
        commands: { registerCommand: () => ({ dispose() {} }) },
        languages: { registerHoverProvider: () => ({ dispose() {} }) },
    };
    function emit(name, value) {
        for (const listener of listeners.get(name) ?? []) listener(value);
    }
    function setEnabled(value) {
        enabled = value;
        emit('config', { affectsConfiguration: () => true });
    }
    const modules = new Map();
    function load(relative) {
        let filename = path.resolve(root, relative);
        if (fs.existsSync(filename) && fs.statSync(filename).isDirectory()) filename = path.join(filename, 'index.ts');
        else if (!path.extname(filename)) filename += '.ts';
        if (modules.has(filename)) return modules.get(filename).exports;
        const module = { exports: {} };
        modules.set(filename, module);
        const output = ts.transpileModule(readSource(filename), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
            fileName: filename,
        }).outputText;
        const localRequire = id => {
            if (id === 'vscode') return vscode;
            if (id.startsWith('.')) return load(path.resolve(path.dirname(filename), id));
            if (id.startsWith('@/')) return load(path.join(root, 'src', id.slice(2)));
            return require(id);
        };
        new Function('require', 'module', 'exports', 'setTimeout', 'clearTimeout', output)(
            localRequire, module, module.exports, clock.setTimeout.bind(clock), clock.clearTimeout.bind(clock)
        );
        return module.exports;
    }
    let nextDocument = 0;
    function document(text, languageId = 'typescriptreact') {
        let starts;
        const uri = 'file:///test-' + nextDocument++ + '.tsx';
        const result = {
            text, version: 1, languageId, isClosed: false, reads: 0,
            uri: { toString: () => uri },
            getText() { this.reads++; return this.text; },
            get lineCount() { return starts.length; },
            positionAt(offset) {
                offset = Math.max(0, Math.min(offset, this.text.length));
                let lo = 0, hi = starts.length - 1;
                while (lo < hi) {
                    const mid = (lo + hi + 1) >>> 1;
                    if (starts[mid] > offset) hi = mid - 1;
                    else lo = mid;
                }
                return new Position(lo, offset - starts[lo]);
            },
            offsetAt(position) {
                if (position.line >= starts.length) return this.text.length;
                const line = Math.max(0, position.line);
                return Math.min(starts[line] + Math.max(0, position.character), starts[line + 1] ?? this.text.length);
            },
            update(next) {
                this.text = next;
                starts = [0];
                const pattern = /\r\n|\r|\n/g;
                let match;
                while ((match = pattern.exec(next)) !== null) starts.push(match.index + match[0].length);
            },
        };
        result.update(text);
        return result;
    }
    function edit(document, offset, length, text) {
        const change = {
            rangeOffset: offset, rangeLength: length, text,
            range: new Range(document.positionAt(offset), document.positionAt(offset + length)),
        };
        document.update(document.text.slice(0, offset) + text + document.text.slice(offset + length));
        document.version++;
        return { version: document.version, change };
    }
    function editor(document, firstLine = 0, lastLine = document.lineCount - 1) {
        return {
            document,
            visibleRanges: [new Range(new Position(firstLine, 0), new Position(lastLine, 0))],
            calls: 0, buckets: new Map(),
            setDecorations(type, ranges) {
                this.calls++;
                this.buckets.set(type.key, ranges);
            },
            ranges() { return [...this.buckets.values()].flat(); },
        };
    }
    function setEditors(editors) {
        vscode.window.visibleTextEditors = editors;
        emit('visible', editors);
    }
    function scroll(editor, start, end) {
        editor.visibleRanges = [new Range(new Position(start, 0), new Position(end, 0))];
        emit('viewport', { textEditor: editor, visibleRanges: editor.visibleRanges });
    }
    return { load, document, editor, edit, emit, setEnabled, setEditors, scroll, vscode, clock, counts };
}

module.exports = { createEnvironment, root };
