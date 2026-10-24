import * as vscode from 'vscode';
import { CATEGORY_STYLE_MAP, SUPPORTED_LANGUAGES } from '../_defs';
import { ClassToken, SourceLanguage } from '../_types';
import { DecorationRegistry } from './decoration-registry';
import { TokenStore } from './token-store';
import { RefreshScheduler, SingleChange } from './refresh-scheduler';
import { coversWindows, OffsetWindow, prioritizedVisibleTokens, visibleWindows } from './visible-tokens';

const CONFIG_NAMESPACE = 'tailwindPastel';

function isEnabled(): boolean {
    return vscode.workspace.getConfiguration(CONFIG_NAMESPACE).get<boolean>('enabled', true);
}

function isSupported(document: vscode.TextDocument): boolean {
    return SUPPORTED_LANGUAGES.has(document.languageId as SourceLanguage);
}

interface PaintState {
    readonly document: vscode.TextDocument;
    readonly version: number;
    readonly windows: readonly OffsetWindow[];
}

// Parse once per document; each split editor paints only its own viewport.
export class HighlightManager implements vscode.Disposable {
    private readonly decorations = new DecorationRegistry();
    private readonly tokenStore = new TokenStore();
    private readonly scheduler = new RefreshScheduler((document, pending) => this.refresh(document, pending));
    private visibleEditors = new Set<vscode.TextEditor>();
    private painted = new WeakMap<vscode.TextEditor, PaintState>();
    private enabled = isEnabled();
    private disposed = false;

    register(context: vscode.ExtensionContext): void {
        context.subscriptions.push(
            vscode.window.onDidChangeVisibleTextEditors(editors => this.syncEditors(editors)),
            vscode.window.onDidChangeTextEditorVisibleRanges(({ textEditor }) => {
                if (this.enabled && this.visibleEditors.has(textEditor)
                    && !this.scheduler.has(textEditor.document)) {
                    this.refresh(textEditor.document);
                }
            }),
            vscode.workspace.onDidChangeTextDocument(event => {
                if (!this.enabled || event.contentChanges.length === 0 || !isSupported(event.document)) return;
                for (const editor of this.visibleEditors) {
                    if (editor.document === event.document) {
                        this.scheduler.schedule(event.document, event.contentChanges);
                        break;
                    }
                }
            }),
            vscode.workspace.onDidCloseTextDocument(document => {
                this.scheduler.cancel(document);
                this.tokenStore.delete(document);
                for (const editor of this.visibleEditors) {
                    if (editor.document === document) {
                        this.clearEditor(editor);
                        this.visibleEditors.delete(editor);
                    }
                }
            }),
            // Changing a document's language also emits close/open without necessarily replacing its editor.
            vscode.workspace.onDidOpenTextDocument(document => {
                if (vscode.window.visibleTextEditors.some(editor => editor.document === document)) {
                    this.syncEditors(vscode.window.visibleTextEditors);
                }
            }),
            vscode.workspace.onDidChangeConfiguration(event => {
                if (!event.affectsConfiguration(CONFIG_NAMESPACE) || this.disposed) return;
                const enabled = isEnabled();
                if (enabled === this.enabled) return;
                this.enabled = enabled;
                if (enabled) {
                    this.refreshAll();
                } else {
                    this.scheduler.clear();
                    this.tokenStore.clear();
                    for (const editor of this.visibleEditors) this.clearEditor(editor);
                }
            }),
            vscode.commands.registerCommand(`${CONFIG_NAMESPACE}.toggle`, () => this.toggleEnabled()),
            this
        );

        if (context.extensionMode === vscode.ExtensionMode.Development) {
            for (const language of SUPPORTED_LANGUAGES) {
                context.subscriptions.push(
                    vscode.languages.registerHoverProvider(
                        { language, scheme: 'file' },
                        { provideHover: (doc, pos) => this.provideDebugHover(doc, pos) }
                    )
                );
            }
        }
        this.syncEditors(vscode.window.visibleTextEditors);
    }

    dispose(): void {
        this.disposed = true;
        this.scheduler.dispose();
        this.tokenStore.clear();
        this.painted = new WeakMap();
        this.visibleEditors.clear();
        this.decorations.dispose();
    }

    private syncEditors(editors: readonly vscode.TextEditor[]): void {
        if (this.disposed) return;
        const next = new Set(editors);
        const documents = new Set(editors.map(editor => editor.document));
        for (const previous of this.visibleEditors) {
            if (!next.has(previous)) this.clearEditor(previous);
            if (!documents.has(previous.document)) {
                this.scheduler.cancel(previous.document);
                this.tokenStore.delete(previous.document);
            }
        }
        this.visibleEditors = next;
        if (this.enabled) this.refreshAll();
    }

    private clearEditor(editor: vscode.TextEditor): void {
        if (!this.painted.has(editor)) return;
        this.decorations.clear(editor);
        this.painted.delete(editor);
    }

    private refresh(document: vscode.TextDocument, pending?: readonly SingleChange[]): void {
        if (this.disposed || !this.enabled || document.isClosed || !isSupported(document)) return;
        const editors = [...this.visibleEditors].filter(editor => editor.document === document);
        if (editors.length === 0) return;
        const tokens = this.tokenStore.getOrExtract(document, pending);
        for (const editor of editors) this.paint(editor, tokens);
    }

    private paint(editor: vscode.TextEditor, tokens: readonly ClassToken[]): void {
        const previous = this.painted.get(editor);
        const viewport = visibleWindows(editor, 0);
        if (previous?.document === editor.document && previous.version === editor.document.version
            && coversWindows(previous.windows, viewport)) return;
        const windows = visibleWindows(editor);
        const complete = this.decorations.apply(editor, prioritizedVisibleTokens(tokens, viewport, windows));
        // A capped paint did not cover the entire padded window; scrolling must retry it.
        this.painted.set(editor, { document: editor.document, version: editor.document.version, windows: complete ? windows : [] });
    }

    private refreshAll(): void {
        const documents = new Set([...this.visibleEditors].map(editor => editor.document));
        for (const document of documents) this.scheduler.flush(document);
    }

    /*
     * workspace 설정이 정의돼 있으면 그쪽을, 아니면 global을 갱신.
     * 설정 변경은 onDidChangeConfiguration이 자동으로 받아 reinit + repaint한다.
     */
    private async toggleEnabled(): Promise<void> {
        const cfg = vscode.workspace.getConfiguration(CONFIG_NAMESPACE);
        const current = cfg.get<boolean>('enabled', true);
        const inspected = cfg.inspect<boolean>('enabled');
        const target = inspected?.workspaceValue !== undefined
            ? vscode.ConfigurationTarget.Workspace
            : vscode.ConfigurationTarget.Global;
        await cfg.update('enabled', !current, target);
        vscode.window.setStatusBarMessage(
            `Tailwind Pastel: ${!current ? 'enabled' : 'disabled'}`,
            2000
        );
    }

    /*
     * 디버그/검증용 hover. Extension Development Host에서만 등록되며,
     * 호버 위치의 토큰을 TokenStore 캐시에서 찾아 카테고리/anchor 정보를 보여준다.
     */
    private provideDebugHover(
        document: vscode.TextDocument,
        position: vscode.Position
    ): vscode.Hover | null {
        const language = document.languageId as SourceLanguage;
        if (SUPPORTED_LANGUAGES.has(language) === false) {
            return null;
        }
        if (this.enabled === false) {
            return null;
        }
        const offset = document.offsetAt(position);
        const tokens = this.tokenStore.getOrExtract(document);
        const hit = tokens.find(t => t.start <= offset && offset < t.end);
        if (hit == null) {
            return null;
        }
        const label = CATEGORY_STYLE_MAP.get(hit.category)?.label ?? hit.category;
        const md = new vscode.MarkdownString();
        md.appendMarkdown(`**Tailwind Pastel** · \`${hit.raw}\`\n\n`);
        md.appendMarkdown(`- category: \`${hit.category}\` (${label})\n`);
        md.appendMarkdown(`- token offset: \`${hit.start}\`–\`${hit.end}\`\n`);
        md.appendMarkdown(`- anchor offset: \`${hit.anchorStart}\`–\`${hit.anchorEnd}\``);
        const range = new vscode.Range(
            document.positionAt(hit.start),
            document.positionAt(hit.end)
        );
        return new vscode.Hover(md, range);
    }
}
