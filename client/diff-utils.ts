// Converts the bridge DiffSnapshot into react-diff-view inputs:
//   - hunks in gitdiff-parser shape
//   - syntax tokens via refractor (rendered as React elements, never HTML)
//   - widget keys for inline threads (getChangeKey semantics)
//
// react-diff-view re-exports gitdiff-parser types whose CJS export-assignment
// breaks under ESM type resolution; we use local loose types and cast only at
// the library boundary.

import refractor from 'refractor/core';
import * as langC from 'refractor/lang/c';
import * as langCpp from 'refractor/lang/cpp';
import * as langCss from 'refractor/lang/css';
import * as langDart from 'refractor/lang/dart';
import * as langGo from 'refractor/lang/go';
import * as langIni from 'refractor/lang/ini';
import * as langJava from 'refractor/lang/java';
import * as langJavascript from 'refractor/lang/javascript';
import * as langJson from 'refractor/lang/json';
import * as langJsx from 'refractor/lang/jsx';
import * as langKotlin from 'refractor/lang/kotlin';
import * as langMarkdown from 'refractor/lang/markdown';
import * as langMarkup from 'refractor/lang/markup';
import * as langPhp from 'refractor/lang/php';
import * as langPython from 'refractor/lang/python';
import * as langRuby from 'refractor/lang/ruby';
import * as langRust from 'refractor/lang/rust';
import * as langSql from 'refractor/lang/sql';
import * as langSwift from 'refractor/lang/swift';
import * as langToml from 'refractor/lang/toml';
import * as langTsx from 'refractor/lang/tsx';
import * as langTypescript from 'refractor/lang/typescript';
import * as langYaml from 'refractor/lang/yaml';
import * as langBash from 'refractor/lang/bash';

// refractor 3.6: lang modules export a grammar FUNCTION (via CJS
// module.exports); under Bun's ESM interop the function arrives as
// `.default` on the module namespace. `registered` is a function, not a map.
type LangModule = { default?: unknown } & Record<string, unknown>;
function registerLang(mod: LangModule) {
  refractor.register((mod.default ?? mod) as never);
}
for (const mod of [
  langC, langCpp, langCss, langDart, langGo, langIni, langJava, langJavascript,
  langJson, langJsx, langKotlin, langMarkdown, langMarkup, langPhp, langPython,
  langRuby, langRust, langSql, langSwift, langToml, langTsx, langTypescript,
  langYaml, langBash,
]) {
  registerLang(mod);
}

import { tokenize } from 'react-diff-view';
import type { DiffFile, DiffLine, ReviewThread } from '../src/shared';

export interface RdvChange {
  type: 'insert' | 'delete' | 'normal';
  content: string;
  lineNumber?: number;
  oldLineNumber?: number;
  newLineNumber?: number;
  isInsert?: boolean;
  isDelete?: boolean;
  isNormal?: boolean;
}

export interface RdvHunk {
  content: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  changes: RdvChange[];
}

export type RdvTokens = { old: unknown[][]; new: unknown[][] };

export function toRdvHunks(file: DiffFile): RdvHunk[] {
  return file.hunks.map((h) => ({
    content: h.header,
    oldStart: h.oldStart,
    oldLines: h.oldLines,
    newStart: h.newStart,
    newLines: h.newLines,
    changes: h.lines.map((l) => toRdvChange(l)),
  }));
}

function toRdvChange(l: DiffLine): RdvChange {
  if (l.type === 'add') {
    return { type: 'insert', content: l.content, lineNumber: l.newLine ?? 0, isInsert: true };
  }
  if (l.type === 'del') {
    return { type: 'delete', content: l.content, lineNumber: l.oldLine ?? 0, isDelete: true };
  }
  return {
    type: 'normal',
    content: l.content,
    oldLineNumber: l.oldLine ?? 0,
    newLineNumber: l.newLine ?? 0,
    isNormal: true,
  };
}

export function fileTokens(file: DiffFile, hunks: RdvHunk[]): RdvTokens | null {
  const lang = file.lang && refractor.registered(file.lang) ? file.lang : null;
  if (!lang) return null;
  try {
    return tokenize(hunks as never, {
      highlight: true,
      refractor,
      language: lang,
      // Whole-document highlighting: oldSource rebuilds both sides as full
      // documents so fences no longer depend on hunk coverage.
      oldSource: file.oldSource,
    }) as unknown as RdvTokens;
  } catch {
    return null;
  }
}

// Widget key for a thread on the CURRENT diff. Mirrors react-diff-view's
// getChangeKey: 'I'+lineNumber (insert), 'D'+lineNumber (delete),
// 'N'+oldLineNumber (normal). A range thread anchors under its END line
// (GitHub renders the comment box below the last selected line).
export function threadWidgetKey(file: DiffFile, t: ReviewThread): string | null {
  const end = t.endLine ?? t.currentLine ?? t.originalLine;
  for (const h of file.hunks) {
    for (const l of h.lines) {
      if (t.side === 'new') {
        if (l.type === 'add' && l.newLine === end) return `I${l.newLine}`;
        if (l.type === 'ctx' && l.newLine === end) return `N${l.oldLine}`;
      } else {
        if (l.type === 'del' && l.oldLine === end) return `D${l.oldLine}`;
        if (l.type === 'ctx' && l.oldLine === end) return `N${l.oldLine}`;
      }
    }
  }
  return null;
}

// Widget key for a comment anchor on one side at one line number (the end of
// the selection, or the single line). Uses the RdvChange objects in hunks.
export function changeKeyAt(hunks: RdvHunk[], side: 'old' | 'new', line: number): string | null {
  for (const h of hunks) {
    for (const c of h.changes) {
      if (changeLineForSide(c, side) === line) return changeKey(c);
    }
  }
  return null;
}

export interface Anchor {
  side: 'old' | 'new';
  line: number;
  endLine: number | null;
  change: RdvChange;
}

// From a react-diff-view change to a comment anchor. Context lines have both
// sides; the caller can offer a side toggle.
export function changeToAnchor(change: RdvChange): Anchor | null {
  if (change.type === 'insert') return { side: 'new', line: change.lineNumber ?? 0, endLine: null, change };
  if (change.type === 'delete') return { side: 'old', line: change.lineNumber ?? 0, endLine: null, change };
  if (change.type === 'normal') return { side: 'new', line: change.newLineNumber ?? 0, endLine: null, change };
  return null;
}

// Mirrors react-diff-view's getChangeKey: 'I'+lineNumber (insert),
// 'D'+lineNumber (delete), 'N'+oldLineNumber (normal).
export function changeKey(c: RdvChange): string {
  if (c.type === 'insert') return `I${c.lineNumber}`;
  if (c.type === 'delete') return `D${c.lineNumber}`;
  return `N${c.oldLineNumber}`;
}

// A change can carry a comment on a side: inserts are new-side only, deletes
// are old-side only, context lines exist on both sides.
export function changeSupportsSide(c: RdvChange, side: 'old' | 'new'): boolean {
  if (c.type === 'insert') return side === 'new';
  if (c.type === 'delete') return side === 'old';
  return true;
}

// The change's line number on one side, or null when the change has no line
// on that side (e.g. an insert on the old side).
export function changeLineForSide(c: RdvChange, side: 'old' | 'new'): number | null {
  if (c.type === 'insert') return side === 'new' ? (c.lineNumber ?? null) : null;
  if (c.type === 'delete') return side === 'old' ? (c.lineNumber ?? null) : null;
  return side === 'new' ? (c.newLineNumber ?? null) : (c.oldLineNumber ?? null);
}

export interface RangeSelection {
  anchor: Anchor;
  keys: Set<string>;
}

// Build a comment range between two changes. Both endpoints must be inside
// ONE hunk; the range stays on the side of the start change (context lines
// join either side). The far endpoint is clamped to the nearest change that
// supports the start side, so a range never spans added AND deleted lines.
// Returns null when the endpoints are not in the same hunk or the start has
// no side (impossible for real changes).
export function rangeSelection(hunks: RdvHunk[], start: RdvChange, end: RdvChange): RangeSelection | null {
  const a = changeToAnchor(start);
  if (!a) return null;
  const hunk = hunks.find((h) => h.changes.includes(start) && h.changes.includes(end));
  if (!hunk) return null;
  const iStart = hunk.changes.indexOf(start);
  const iEnd = hunk.changes.indexOf(end);
  let far = iEnd;
  while (far !== iStart && !changeSupportsSide(hunk.changes[far], a.side)) {
    far += far < iStart ? 1 : -1;
  }
  const lo = Math.min(iStart, far);
  const hi = Math.max(iStart, far);
  const keys = new Set<string>();
  let endLine = a.line;
  for (let j = lo; j <= hi; j++) {
    const c = hunk.changes[j];
    if (!changeSupportsSide(c, a.side)) continue;
    keys.add(changeKey(c));
    const n = changeLineForSide(c, a.side);
    if (n !== null) endLine = Math.max(endLine, n);
  }
  const from = Math.min(a.line, endLine);
  const to = Math.max(a.line, endLine);
  return {
    anchor: {
      side: a.side,
      line: from,
      endLine: to === from ? null : to,
      change: start,
    },
    keys,
  };
}

// Change keys covered by a stored thread range (for highlighting committed
// multi-line comments). The range is on one side; context lines join either.
export function sideRangeKeys(
  hunks: RdvHunk[],
  side: 'old' | 'new',
  from: number,
  to: number,
): Set<string> {
  const keys = new Set<string>();
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  for (const h of hunks) {
    for (const c of h.changes) {
      if (!changeSupportsSide(c, side)) continue;
      const n = changeLineForSide(c, side);
      if (n !== null && n >= lo && n <= hi) keys.add(changeKey(c));
    }
  }
  return keys;
}

export function anchorLabel(a: Anchor): string {
  const base = a.side === 'new' ? 'new line' : 'old line';
  return a.endLine !== null && a.endLine !== a.line ? `${base}s ${a.line}–${a.endLine}` : `${base} ${a.line}`;
}

export function fileHeader(file: DiffFile): string {
  switch (file.status) {
    case 'added':
      return `A ${file.path}`;
    case 'deleted':
      return `D ${file.path}`;
    case 'renamed':
      return `R ${file.oldPath} → ${file.path}`;
    case 'untracked':
      return `U ${file.path}`;
    default:
      return `M ${file.path}`;
  }
}
