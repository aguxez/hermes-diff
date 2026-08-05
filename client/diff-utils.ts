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
    }) as unknown as RdvTokens;
  } catch {
    return null;
  }
}

// Widget key for a thread on the CURRENT diff. Mirrors react-diff-view's
// getChangeKey: 'I'+lineNumber (insert), 'D'+lineNumber (delete),
// 'N'+oldLineNumber (normal).
export function threadWidgetKey(file: DiffFile, t: ReviewThread): string | null {
  const line = t.currentLine ?? t.originalLine;
  for (const h of file.hunks) {
    for (const l of h.lines) {
      if (t.side === 'new') {
        if (l.type === 'add' && l.newLine === line) return `I${l.newLine}`;
        if (l.type === 'ctx' && l.newLine === line) return `N${l.oldLine}`;
      } else {
        if (l.type === 'del' && l.oldLine === line) return `D${l.oldLine}`;
        if (l.type === 'ctx' && l.oldLine === line) return `N${l.oldLine}`;
      }
    }
  }
  return null;
}

export interface Anchor {
  side: 'old' | 'new';
  line: number;
  change: RdvChange;
}

// From a react-diff-view change to a comment anchor. Context lines have both
// sides; the caller can offer a side toggle.
export function changeToAnchor(change: RdvChange): Anchor | null {
  if (change.type === 'insert') return { side: 'new', line: change.lineNumber ?? 0, change };
  if (change.type === 'delete') return { side: 'old', line: change.lineNumber ?? 0, change };
  if (change.type === 'normal') return { side: 'new', line: change.newLineNumber ?? 0, change };
  return null;
}

export function anchorLabel(a: Anchor): string {
  return a.side === 'new' ? `new line ${a.line}` : `old line ${a.line}`;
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
