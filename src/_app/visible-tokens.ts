import * as vscode from 'vscode';
import type { ClassToken } from '../_types';

export interface OffsetWindow {
    start: number;
    end: number;
}

const LINE_PADDING = 20;

export function visibleWindows(editor: vscode.TextEditor, padding = LINE_PADDING): OffsetWindow[] {
    const document = editor.document;
    const windows = editor.visibleRanges.map(range => ({
        start: document.offsetAt(new vscode.Position(Math.max(0, range.start.line - padding), 0)),
        // offsetAt clamps a position beyond the last line to the end of the document.
        end: document.offsetAt(new vscode.Position(range.end.line + padding + 1, 0)),
    })).sort((a, b) => a.start - b.start);
    const merged: OffsetWindow[] = [];
    for (const window of windows) {
        const last = merged[merged.length - 1];
        if (last != null && window.start <= last.end) {
            last.end = Math.max(last.end, window.end);
        } else {
            merged.push(window);
        }
    }
    return merged;
}

export function coversWindows(painted: readonly OffsetWindow[], visible: readonly OffsetWindow[]): boolean {
    return visible.length > 0 && visible.every(window =>
        painted.some(previous => previous.start <= window.start && previous.end >= window.end));
}

// Tokens are ordered and non-overlapping. Seek each window rather than filtering the whole file.
export function* visibleTokens(
    tokens: readonly ClassToken[], windows: readonly OffsetWindow[]
): Iterable<ClassToken> {
    let next = 0;
    for (const window of windows) {
        let lo = next;
        let hi = tokens.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (tokens[mid].end <= window.start) lo = mid + 1;
            else hi = mid;
        }
        while (lo < tokens.length && tokens[lo].start < window.end) yield tokens[lo++];
        next = lo;
    }
}

// Spend the decoration budget on the viewport before its pre-rendered margin.
export function* prioritizedVisibleTokens(
    tokens: readonly ClassToken[], viewport: readonly OffsetWindow[], padded: readonly OffsetWindow[]
): Iterable<ClassToken> {
    const seen = new Set<ClassToken>();
    for (const token of visibleTokens(tokens, viewport)) {
        seen.add(token);
        yield token;
    }
    for (const token of visibleTokens(tokens, padded)) {
        if (!seen.has(token)) yield token;
    }
}
