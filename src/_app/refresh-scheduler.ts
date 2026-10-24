import type * as vscode from 'vscode';
import { MAX_PENDING_CHANGES, MAX_PENDING_CHARACTERS, UPDATE_DEBOUNCE_MS } from '../_defs';

const MAX_SINGLE_CHANGE_LENGTH = 200;

export interface SingleChange {
    readonly version: number;
    readonly change: vscode.TextDocumentContentChangeEvent;
}

export type RefreshFn = (document: vscode.TextDocument, pending?: readonly SingleChange[]) => void;

interface PendingRefresh {
    readonly timer: NodeJS.Timeout;
    readonly changes: readonly SingleChange[] | undefined;
    readonly characters: number;
}

// Keep a bounded, version-contiguous batch. Unsafe or excessive batches require a full scan.
export class RefreshScheduler implements vscode.Disposable {
    private readonly pending = new Map<vscode.TextDocument, PendingRefresh>();
    private disposed = false;

    constructor(private readonly refresh: RefreshFn) {}

    schedule(document: vscode.TextDocument, changes: readonly vscode.TextDocumentContentChangeEvent[]): void {
        if (this.disposed || changes.length === 0) return;
        const previous = this.pending.get(document);
        const change = changes[0];
        const characters = (previous?.characters ?? 0) + change.text.length + change.rangeLength;
        const batch = previous?.changes;
        const canAppend = previous == null || (batch != null && batch.length < MAX_PENDING_CHANGES
            && batch[batch.length - 1].version + 1 === document.version);
        const pendingChanges = canAppend && changes.length === 1 && characters <= MAX_PENDING_CHARACTERS
            && change.text.length <= MAX_SINGLE_CHANGE_LENGTH && change.rangeLength <= MAX_SINGLE_CHANGE_LENGTH
            ? [...(batch ?? []), { version: document.version, change }]
            : undefined;
        if (previous != null) clearTimeout(previous.timer);
        const timer = setTimeout(() => this.flush(document), UPDATE_DEBOUNCE_MS);
        this.pending.set(document, { timer, changes: pendingChanges, characters: pendingChanges == null ? 0 : characters });
    }

    has(document: vscode.TextDocument): boolean {
        return this.pending.has(document);
    }

    flush(document: vscode.TextDocument): void {
        if (this.disposed) return;
        const changes = this.pending.get(document)?.changes;
        this.cancel(document);
        this.refresh(document, changes);
    }

    cancel(document: vscode.TextDocument): void {
        const pending = this.pending.get(document);
        if (pending != null) clearTimeout(pending.timer);
        this.pending.delete(document);
    }

    clear(): void {
        for (const pending of this.pending.values()) clearTimeout(pending.timer);
        this.pending.clear();
    }

    dispose(): void {
        this.disposed = true;
        this.clear();
    }
}
