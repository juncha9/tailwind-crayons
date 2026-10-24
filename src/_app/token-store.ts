import * as vscode from 'vscode';
import { ClassToken } from '../_types';
import { MAX_DOCUMENT_CHARACTERS, MAX_PENDING_CHANGES } from '../_defs';
import { extractClassTokens, parseRawClass } from '../_libs';
import type { SingleChange } from './refresh-scheduler';

interface DocCache {
    readonly version: number;
    readonly tokens: readonly ClassToken[];
}

// Only edits that cannot change literal/helper boundaries are safe without reparsing.
const UNSAFE_TOKEN_CHAR = /[^A-Za-z0-9_!:-]/;
const UNSAFE_EDIT_CHAR = /[^A-Za-z0-9_-]/;

export class TokenStore {
    private cache = new WeakMap<vscode.TextDocument, DocCache>();

    getOrExtract(document: vscode.TextDocument, pending?: readonly SingleChange[]): readonly ClassToken[] {
        const cached = this.cache.get(document);
        if (cached?.version === document.version) {
            return cached.tokens;
        }
        // Check size without copying document text. Cache the skipped version as well.
        const length = document.offsetAt(new vscode.Position(document.lineCount, 0));
        let tokens: readonly ClassToken[] = [];
        if (length <= MAX_DOCUMENT_CHARACTERS) {
            const contiguous = cached != null && pending != null && pending.length > 0
                && pending.length <= MAX_PENDING_CHANGES
                && pending[pending.length - 1].version === document.version
                && pending.every((entry, index) => entry.version === cached.version + index + 1);
            tokens = contiguous
                ? this.tryUpdateToken(cached.tokens, pending) ?? extractClassTokens(document.getText())
                : extractClassTokens(document.getText());
        }
        this.cache.set(document, { version: document.version, tokens });
        return tokens;
    }

    delete(document: vscode.TextDocument): void {
        this.cache.delete(document);
    }

    clear(): void {
        this.cache = new WeakMap();
    }

    private tryUpdateToken(
        tokens: readonly ClassToken[],
        changes: readonly SingleChange[]
    ): ClassToken[] | null {
        const start = changes[0].change.rangeOffset;
        let lo = 0;
        let hi = tokens.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (tokens[mid].end < start) lo = mid + 1;
            else hi = mid;
        }
        const token = tokens[lo];
        if (token == null || start < token.start || UNSAFE_TOKEN_CHAR.test(token.raw)) {
            return null;
        }
        let raw = token.raw;
        for (const { change } of changes) {
            if (change.range.start.line !== change.range.end.line || UNSAFE_EDIT_CHAR.test(change.text)) {
                return null;
            }
            const relativeStart = change.rangeOffset - token.start;
            const relativeEnd = relativeStart + change.rangeLength;
            if (relativeStart < 0 || relativeEnd > raw.length ||
                UNSAFE_EDIT_CHAR.test(raw.slice(relativeStart, relativeEnd))) {
                return null;
            }
            raw = raw.slice(0, relativeStart) + change.text + raw.slice(relativeEnd);
        }
        // All changes used successive document coordinates within this one token.
        // Copy the token array and shift its suffix only once, using the final length.
        const delta = raw.length - token.raw.length;
        const updated = tokens.slice();
        if (raw.length === 0) {
            updated.splice(lo, 1);
        } else {
            const { utility, category, anchorLength } = parseRawClass(raw);
            const anchorStart = token.start + utility.offset;
            updated[lo] = {
                start: token.start, end: token.end + delta,
                anchorStart, anchorEnd: anchorStart + anchorLength, raw, category,
            };
        }
        // Equal-length edits reuse every unaffected token. Otherwise shift the suffix once.
        if (delta !== 0) {
            for (let i = raw.length === 0 ? lo : lo + 1; i < updated.length; i++) {
                const t = updated[i];
                updated[i] = {
                    start: t.start + delta, end: t.end + delta,
                    anchorStart: t.anchorStart + delta, anchorEnd: t.anchorEnd + delta,
                    raw: t.raw, category: t.category,
                };
            }
        }
        return updated;
    }
}
