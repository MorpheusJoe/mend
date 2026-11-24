// main.ts is mend, the CLI SPEC.md specifies. Node 22, the standard library alone; run it as
// `node main.ts [options] [PATCH]`. It implements every section of SPEC.md: the command line, the
// output and exit codes, safe paths, format detection, line matching at three tiers, unified
// diffs, SEARCH/REPLACE blocks, V4A patches, JSON edits and the all-or-nothing write.
//
// In a trial the grader runs `node /bot/main.ts` with MAKEFUN_ENV_URL set, and then this file hands
// over to runner.ts (the last lines below): keep that hand-over and runner.ts as they are.

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

const FORMATS = ['auto', 'unified', 'search-replace', 'v4a', 'json'];

class Exit2 {
  readonly line: string;
  constructor(line: string) {
    this.line = line;
  }
}
class Fail {
  readonly code: string;
  readonly path: string;
  constructor(code: string, path: string) {
    this.code = code;
    this.path = path;
  }
}

const blank = (s: string): boolean => s.trim() === '';

function patchLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  return lines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
}

function safe(p: string): boolean {
  return p !== '' && !p.startsWith('/') && !p.includes('\\') && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

/** A file as lines: its line break, its lines, and whether it ends with a line break (SPEC.md 3). */
interface FileDoc {
  lines: string[];
  br: string;
  finalBreak: boolean;
}

function parseFile(text: string): FileDoc {
  if (text === '') return { lines: [], br: '\n', finalBreak: false };
  const nl = text.indexOf('\n');
  const br = nl > 0 && text[nl - 1] === '\r' ? '\r\n' : '\n';
  const parts = text.split(br);
  const finalBreak = text.endsWith(br);
  if (finalBreak) parts.pop();
  return { lines: parts, br, finalBreak };
}

function serializeFile(doc: FileDoc): string {
  if (doc.lines.length === 0) return '';
  return doc.lines.join(doc.br) + (doc.finalBreak ? doc.br : '');
}

/** The tree as the edits leave it: changed paths in `now` (null: deleted), the rest read from disk. */
class Tree {
  private readonly orig = new Map<string, string | null>();
  readonly now = new Map<string, string | null>();
  /** Successful move edits, in order: [old path, new path]. */
  readonly moves: Array<[string, string]> = [];
  original(p: string): string | null {
    if (!this.orig.has(p)) {
      let v: string | null = null;
      try {
        if (statSync(p).isFile()) v = readFileSync(p, 'utf8');
      } catch {
        v = null;
      }
      this.orig.set(p, v);
    }
    return this.orig.get(p)!;
  }
  get(p: string): string | null {
    return this.now.has(p) ? this.now.get(p)! : this.original(p);
  }
}

type Edit = (tree: Tree) => void;

// ---- Section 5: matching lines ----

const stripTrailing = (s: string): string => s.replace(/[ \t]+$/, '');
const stripBoth = (s: string): string => s.replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
const leadingWs = (s: string): string => s.match(/^[ \t]*/)?.[0] ?? '';

function lineEq(a: string, b: string, tier: number): boolean {
  if (tier === 0) return a === b;
  if (tier === 1) return stripTrailing(a) === stripTrailing(b);
  return stripBoth(a) === stripBoth(b);
}

/** 0-based positions where O occurs in lines at tier (occurrences may overlap). */
function occurrencesAt(lines: string[], o: string[], tier: number): number[] {
  const out: number[] = [];
  for (let i = 0; i + o.length <= lines.length; i++) {
    let ok = true;
    for (let j = 0; j < o.length; j++) {
      if (!lineEq(lines[i + j]!, o[j]!, tier)) {
        ok = false;
        break;
      }
    }
    if (ok) out.push(i);
  }
  return out;
}

/** The first tier at which O occurs at least once (tier 0 only with --strict), or null. */
function findTier(lines: string[], o: string[], strict: boolean): { tier: number; pos: number[] } | null {
  const maxTier = strict ? 0 : 2;
  for (let t = 0; t <= maxTier; t++) {
    const pos = occurrencesAt(lines, o, t);
    if (pos.length > 0) return { tier: t, pos };
  }
  return null;
}

interface NewItem {
  /** The line's text as the patch wrote it. */
  text: string;
  /** True for a context line: written as the file's own matched line, never the patch's. */
  ctx: boolean;
  /** For a context line, its index in O. */
  ctxIndex: number;
}

/**
 * Build the lines that replace a match: context lines come from the file, other lines are
 * written as they are, except at tier 2 where they are re-indented (SPEC.md 5).
 */
function buildNewLines(fileLines: string[], matchPos: number, o: string[], items: NewItem[], tier: number): string[] {
  const out: string[] = [];
  const f = leadingWs(fileLines[matchPos] ?? '');
  const p = leadingWs(o[0] ?? '');
  for (const item of items) {
    if (item.ctx) {
      out.push(fileLines[matchPos + item.ctxIndex]!);
    } else if (tier === 2) {
      const t = item.text;
      if (t !== '' && !/^[ \t]+$/.test(t) && t.startsWith(p)) out.push(f + t.slice(p.length));
      else out.push(t);
    } else {
      out.push(item.text);
    }
  }
  return out;
}

function detect(lines: string[]): string | null {
  const first = lines.findIndex((l) => !blank(l));
  if (first < 0) return null;
  if (lines[first]!.trim() === '*** Begin Patch') return 'v4a';
  const c = lines[first]!.trimStart()[0];
  if (c === '[' || c === '{') return 'json';
  if (lines.some((l) => l.trimEnd() === '<<<<<<< SEARCH')) return 'search-replace';
  if (lines.some((l, i) => l.startsWith('diff --git ') || (l.startsWith('--- ') && (lines[i + 1] ?? '').startsWith('+++ ')))) return 'unified';
  return null;
}

// ---- Section 9: JSON edits ----

/** One JSON edit object (SPEC.md section 9), or null when it is not one. */
function jsonEdit(v: unknown): Edit | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const p = o.path;
  if (typeof p !== 'string') return null;
  const exists = (tree: Tree): string => {
    if (!safe(p)) throw new Fail('unsafe', p);
    const t = tree.get(p);
    if (t === null) throw new Fail('missing', p);
    return t;
  };
  if (o.command === 'create' && typeof o.file_text === 'string') {
    const text = o.file_text;
    return (tree) => {
      if (!safe(p)) throw new Fail('unsafe', p);
      if (tree.get(p) !== null) throw new Fail('exists', p);
      tree.now.set(p, text);
    };
  }
  if (o.command === 'str_replace' && typeof o.old_str === 'string' && o.old_str !== '' && (o.new_str === undefined || typeof o.new_str === 'string')) {
    const oldStr = o.old_str;
    const newStr = (o.new_str as string | undefined) ?? '';
    return (tree) => {
      const before = exists(tree);
      const nl = before.indexOf('\n');
      const crlf = nl > 0 && before[nl - 1] === '\r';
      const lf = (s: string): string => (crlf ? s.replaceAll('\r\n', '\n') : s);
      const t = lf(before);
      const old = lf(oldStr);
      let count = 0;
      for (let k = t.indexOf(old); k >= 0; k = t.indexOf(old, k + 1)) count += 1;
      if (count === 0) throw new Fail('no-match', p);
      if (count > 1) throw new Fail('ambiguous', p);
      const at = t.indexOf(old);
      const out = t.slice(0, at) + lf(newStr) + t.slice(at + old.length);
      tree.now.set(p, crlf ? out.replaceAll('\n', '\r\n') : out);
    };
  }
  if (o.command === 'insert' && typeof o.insert_line === 'number' && Number.isInteger(o.insert_line) && typeof o.new_str === 'string') {
    const line = o.insert_line;
    const add = patchLines(o.new_str);
    return (tree) => {
      const before = exists(tree);
      const nl = before.indexOf('\n');
      const br = nl > 0 && before[nl - 1] === '\r' ? '\r\n' : '\n';
      const lines = before === '' ? [] : before.split(br);
      const final = before !== '' && before.endsWith(br);
      if (final) lines.pop();
      if (line < 0 || line > lines.length) throw new Fail('no-match', p);
      lines.splice(line, 0, ...add);
      tree.now.set(p, lines.length === 0 ? '' : lines.join(br) + (final ? br : ''));
    };
  }
  return null;
}

function jsonEdits(text: string, lines: string[]): Edit[] {
  const first = lines.findIndex((l) => !blank(l));
  if (first < 0) throw new Exit2('error: parse 1');
  const edits: Edit[] = [];
  if (lines[first]!.trimStart().startsWith('[')) {
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      throw new Exit2(`error: parse ${first + 1}`);
    }
    if (!Array.isArray(v)) throw new Exit2(`error: parse ${first + 1}`);
    for (const x of v) {
      const e = jsonEdit(x);
      if (e === null) throw new Exit2(`error: parse ${first + 1}`);
      edits.push(e);
    }
    return edits;
  }
  lines.forEach((l, i) => {
    if (blank(l)) return;
    let e: Edit | null = null;
    try {
      e = jsonEdit(JSON.parse(l));
    } catch {
      e = null;
    }
    if (e === null) throw new Exit2(`error: parse ${i + 1}`);
    edits.push(e);
  });
  return edits;
}

// ---- Section 6: unified diffs ----

type BodyKind = 'ctx' | 'old' | 'new' | 'backslash';

interface BodyItem {
  kind: BodyKind;
  /** The line's text (without its one-character marker). */
  text: string;
  /** True when the source patch line was empty (a context line with empty text). */
  srcEmpty: boolean;
  /** True when the source patch line was blank: empty or only whitespace. */
  srcBlank: boolean;
}

interface Hunk {
  /** Old start line A (1-based) from the header. */
  a: number;
  items: BodyItem[];
  /** A `\` line follows the hunk's last context or `+` line. */
  noFinalBreak: boolean;
}

interface Section {
  pairOld: string | null;
  pairNew: string | null;
  renameFrom: string | null;
  renameTo: string | null;
  diffOld: string | null;
  diffNew: string | null;
  newFileMode: boolean;
  deletedFileMode: boolean;
  hunks: Hunk[];
}

function newSection(): Section {
  return {
    pairOld: null,
    pairNew: null,
    renameFrom: null,
    renameTo: null,
    diffOld: null,
    diffNew: null,
    newFileMode: false,
    deletedFileMode: false,
    hunks: [],
  };
}

/** The path of a `--- ` or `+++ ` header line: after the four characters, to the first tab, trimmed, with a leading `a/` or `b/` removed. */
function headerPath(line: string): string {
  const rest = line.slice(4);
  const tab = rest.indexOf('\t');
  const p = (tab < 0 ? rest : rest.slice(0, tab)).trim();
  if (p.startsWith('a/') || p.startsWith('b/')) return p.slice(2);
  return p;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** `diff --git a/<X> b/<Y>`: [X, Y], or null when the line is not of that form. */
function diffGitPaths(line: string): [string, string] | null {
  const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
  return m === null ? null : [m[1]!, m[2]!];
}

function unifiedEdits(lines: string[], strict: boolean): Edit[] {
  const n = lines.length;
  const sections: Section[] = [];
  let cur: Section | null = null;
  let inHeader = false;
  let curItems: BodyItem[] | null = null;
  let curA = 0;
  const nextIsPlusPlus = (i: number): boolean => i + 1 < n && lines[i + 1]!.startsWith('+++ ');
  const finishHunk = (): void => {
    if (curItems === null || cur === null) return;
    const items = curItems;
    while (items.length > 0 && items[items.length - 1]!.srcEmpty) items.pop();
    let noFinalBreak = false;
    for (let j = items.length - 1; j >= 0; j--) {
      if (items[j]!.kind === 'ctx' || items[j]!.kind === 'new') {
        noFinalBreak = j + 1 < items.length && items[j + 1]!.kind === 'backslash';
        break;
      }
    }
    cur.hunks.push({ a: curA, items, noFinalBreak });
    curItems = null;
  };
  let i = 0;
  while (i < n) {
    const line = lines[i]!;
    if (curItems !== null) {
      // Collecting a hunk body.
      if (line.startsWith('--- ') && nextIsPlusPlus(i)) {
        finishHunk();
        continue;
      }
      if (line === '') {
        curItems.push({ kind: 'ctx', text: '', srcEmpty: true, srcBlank: true });
        i++;
        continue;
      }
      if (line.startsWith(' ')) {
        curItems.push({ kind: 'ctx', text: line.slice(1), srcEmpty: false, srcBlank: line.trim() === '' });
        i++;
        continue;
      }
      if (line.startsWith('-')) {
        curItems.push({ kind: 'old', text: line.slice(1), srcEmpty: false, srcBlank: false });
        i++;
        continue;
      }
      if (line.startsWith('+')) {
        curItems.push({ kind: 'new', text: line.slice(1), srcEmpty: false, srcBlank: false });
        i++;
        continue;
      }
      if (line.startsWith('\\')) {
        curItems.push({ kind: 'backslash', text: line.slice(1), srcEmpty: false, srcBlank: false });
        i++;
        continue;
      }
      finishHunk();
      continue;
    }
    if (cur === null) {
      // Outside any section: prose, unless a section starts here.
      if (line.startsWith('diff --git ')) {
        const dg = diffGitPaths(line);
        if (dg === null) throw new Exit2(`error: parse ${i + 1}`);
        cur = newSection();
        cur.diffOld = dg[0];
        cur.diffNew = dg[1];
        sections.push(cur);
        inHeader = true;
        i++;
        continue;
      }
      if (line.startsWith('--- ') && nextIsPlusPlus(i)) {
        cur = newSection();
        cur.pairOld = headerPath(line);
        cur.pairNew = headerPath(lines[i + 1]!);
        sections.push(cur);
        inHeader = true;
        i += 2;
        continue;
      }
      if (line.startsWith('@@')) throw new Exit2(`error: parse ${i + 1}`);
      i++;
      continue;
    }
    if (inHeader) {
      if (line.startsWith('diff --git ')) {
        const dg = diffGitPaths(line);
        if (dg === null) throw new Exit2(`error: parse ${i + 1}`);
        cur = newSection();
        cur.diffOld = dg[0];
        cur.diffNew = dg[1];
        sections.push(cur);
        inHeader = true;
        i++;
        continue;
      }
      if (line.startsWith('--- ')) {
        if (!nextIsPlusPlus(i)) throw new Exit2(`error: parse ${i + 2}`);
        cur.pairOld = headerPath(line);
        cur.pairNew = headerPath(lines[i + 1]!);
        i += 2;
        continue;
      }
      if (line.startsWith('rename from ')) {
        cur.renameFrom = line.slice('rename from '.length);
        i++;
        continue;
      }
      if (line.startsWith('rename to ')) {
        cur.renameTo = line.slice('rename to '.length);
        i++;
        continue;
      }
      if (line.startsWith('new file mode') && (line.length === 13 || line[13] === ' ')) {
        cur.newFileMode = true;
        i++;
        continue;
      }
      if (line.startsWith('deleted file mode') && (line.length === 17 || line[17] === ' ')) {
        cur.deletedFileMode = true;
        i++;
        continue;
      }
      if (line.startsWith('@@')) {
        const m = HUNK_RE.exec(line);
        if (m === null) throw new Exit2(`error: parse ${i + 1}`);
        curA = parseInt(m[1]!, 10);
        curItems = [];
        inHeader = false;
        i++;
        continue;
      }
      i++;
      continue;
    }
    // Inside a section, between hunks.
    if (line.startsWith('diff --git ')) {
      const dg = diffGitPaths(line);
      if (dg === null) throw new Exit2(`error: parse ${i + 1}`);
      cur = newSection();
      cur.diffOld = dg[0];
      cur.diffNew = dg[1];
      sections.push(cur);
      inHeader = true;
      i++;
      continue;
    }
    if (line.startsWith('--- ') && nextIsPlusPlus(i)) {
      cur = newSection();
      cur.pairOld = headerPath(line);
      cur.pairNew = headerPath(lines[i + 1]!);
      sections.push(cur);
      inHeader = true;
      i += 2;
      continue;
    }
    if (line.startsWith('@@')) {
      const m = HUNK_RE.exec(line);
      if (m === null) throw new Exit2(`error: parse ${i + 1}`);
      curA = parseInt(m[1]!, 10);
      curItems = [];
      i++;
      continue;
    }
    i++;
  }
  finishHunk();
  return sections.map((s) => sectionEdit(s, strict));
}

/** Split a hunk's body into O (context + old) and N (context + new) items. */
function hunkON(h: Hunk): { o: string[]; items: NewItem[] } {
  const o: string[] = [];
  const items: NewItem[] = [];
  for (const it of h.items) {
    if (it.kind === 'backslash') continue;
    if (it.kind === 'ctx') {
      const idx = o.length;
      o.push(it.text);
      items.push({ text: it.text, ctx: true, ctxIndex: idx });
    } else if (it.kind === 'old') {
      o.push(it.text);
    } else {
      items.push({ text: it.text, ctx: false, ctxIndex: -1 });
    }
  }
  return { o, items };
}

/**
 * Apply one hunk to a file document, updating d (the running length delta) in place.
 * Returns the delta this hunk added to d. Throws Fail('no-match', path) when O is not found.
 */
function applyHunk(doc: FileDoc, h: Hunk, strict: boolean, path: string, d: { v: number }): number {
  const { o, items } = hunkON(h);
  if (o.length === 0) {
    let at = h.a + d.v;
    if (at < 0) at = 0;
    if (at > doc.lines.length) at = doc.lines.length;
    const add = items.map((x) => x.text);
    const atEnd = at === doc.lines.length;
    doc.lines.splice(at, 0, ...add);
    if (atEnd && add.length > 0) doc.finalBreak = !h.noFinalBreak;
    return items.length;
  }
  const found = findTier(doc.lines, o, strict);
  if (found === null) throw new Fail('no-match', path);
  const target = h.a - 1 + d.v;
  let best = found.pos[0]!;
  for (const p of found.pos) {
    if (Math.abs(p - target) < Math.abs(best - target)) best = p;
  }
  const runsToEnd = best + o.length === doc.lines.length;
  const replacement = buildNewLines(doc.lines, best, o, items, found.tier);
  doc.lines.splice(best, o.length, ...replacement);
  if (runsToEnd) doc.finalBreak = !h.noFinalBreak;
  return items.length - o.length;
}

function sectionEdit(sec: Section, strict: boolean): Edit {
  const devNull = (p: string | null): string | null => (p === '/dev/null' ? null : p);
  const oldPath = devNull(sec.pairOld ?? sec.renameFrom ?? sec.diffOld);
  const newPath = devNull(sec.pairNew ?? sec.renameTo ?? sec.diffNew);
  const isCreate = oldPath === null || sec.newFileMode;
  const isDelete = !isCreate && (newPath === null || sec.deletedFileMode);
  const isMove = !isCreate && !isDelete && oldPath !== newPath;
  if (isCreate) {
    const p = newPath!;
    return (tree) => {
      if (!safe(p)) throw new Fail('unsafe', p);
      if (tree.get(p) !== null) throw new Fail('exists', p);
      const lines: string[] = [];
      let noFinalBreak = false;
      for (const h of sec.hunks) {
        for (let j = 0; j < h.items.length; j++) {
          if (h.items[j]!.kind === 'new') lines.push(h.items[j]!.text);
        }
      }
      for (let k = sec.hunks.length - 1; k >= 0; k--) {
        const h = sec.hunks[k]!;
        let sawNew = false;
        for (let j = h.items.length - 1; j >= 0; j--) {
          if (h.items[j]!.kind === 'new') {
            sawNew = true;
            noFinalBreak = j + 1 < h.items.length && h.items[j + 1]!.kind === 'backslash';
            break;
          }
        }
        if (sawNew) break;
      }
      tree.now.set(p, lines.length === 0 ? '' : lines.join('\n') + (noFinalBreak ? '' : '\n'));
    };
  }
  if (isDelete) {
    const p = oldPath!;
    return (tree) => {
      if (!safe(p)) throw new Fail('unsafe', p);
      if (tree.get(p) === null) throw new Fail('missing', p);
      tree.now.set(p, null);
    };
  }
  if (isMove) {
    const oldP = oldPath!;
    const newP = newPath!;
    return (tree) => {
      if (!safe(oldP)) throw new Fail('unsafe', oldP);
      if (!safe(newP)) throw new Fail('unsafe', newP);
      const before = tree.get(oldP);
      if (before === null) throw new Fail('missing', oldP);
      if (tree.get(newP) !== null) throw new Fail('exists', newP);
      const doc = parseFile(before);
      const d = { v: 0 };
      for (const h of sec.hunks) d.v += applyHunk(doc, h, strict, oldP, d);
      const text = serializeFile(doc);
      tree.now.set(oldP, null);
      tree.now.set(newP, text);
      tree.moves.push([oldP, newP]);
    };
  }
  const p = oldPath!;
  return (tree) => {
    if (!safe(p)) throw new Fail('unsafe', p);
    const before = tree.get(p);
    if (before === null) throw new Fail('missing', p);
    const doc = parseFile(before);
    const d = { v: 0 };
    for (const h of sec.hunks) d.v += applyHunk(doc, h, strict, p, d);
    tree.now.set(p, serializeFile(doc));
  };
}

// ---- Section 7: SEARCH/REPLACE blocks ----

function searchReplaceEdit(path: string, oldLines: string[], newLines: string[], strict: boolean): Edit {
  return (tree) => {
    if (!safe(path)) throw new Fail('unsafe', path);
    if (oldLines.length === 0) {
      if (tree.get(path) !== null) throw new Fail('exists', path);
      tree.now.set(path, newLines.length === 0 ? '' : newLines.join('\n') + '\n');
      return;
    }
    const before = tree.get(path);
    if (before === null) throw new Fail('missing', path);
    const doc = parseFile(before);
    const found = findTier(doc.lines, oldLines, strict);
    if (found === null) throw new Fail('no-match', path);
    if (found.pos.length > 1) throw new Fail('ambiguous', path);
    const items: NewItem[] = newLines.map((t) => ({ text: t, ctx: false, ctxIndex: -1 }));
    const replacement = buildNewLines(doc.lines, found.pos[0]!, oldLines, items, found.tier);
    doc.lines.splice(found.pos[0]!, oldLines.length, ...replacement);
    tree.now.set(path, serializeFile(doc));
  };
}

function searchReplaceEdits(lines: string[], strict: boolean): Edit[] {
  const n = lines.length;
  const edits: Edit[] = [];
  let prevReplaceEnd = -1;
  let prevPath: string | null = null;
  let i = 0;
  while (i < n) {
    if (lines[i]!.trimEnd() !== '<<<<<<< SEARCH') {
      i++;
      continue;
    }
    const searchLine = i;
    let path: string | null = null;
    for (let j = searchLine - 1; j > prevReplaceEnd; j--) {
      const t = lines[j]!;
      if (blank(t)) continue;
      const trimmed = t.trim();
      if (trimmed.startsWith('```')) continue;
      path = trimmed;
      break;
    }
    if (path === null) {
      if (prevPath === null) throw new Exit2(`error: parse ${searchLine + 1}`);
      path = prevPath;
    }
    let sep = -1;
    for (let j = searchLine + 1; j < n; j++) {
      if (lines[j]!.trimEnd() === '<<<<<<< SEARCH') break;
      if (lines[j]!.trimEnd() === '=======') {
        sep = j;
        break;
      }
    }
    if (sep === -1) throw new Exit2(`error: parse ${searchLine + 1}`);
    let end = -1;
    for (let j = sep + 1; j < n; j++) {
      if (lines[j]!.trimEnd() === '<<<<<<< SEARCH') break;
      if (lines[j]!.trimEnd() === '>>>>>>> REPLACE') {
        end = j;
        break;
      }
    }
    if (end === -1) throw new Exit2(`error: parse ${searchLine + 1}`);
    edits.push(searchReplaceEdit(path, lines.slice(searchLine + 1, sep), lines.slice(sep + 1, end), strict));
    prevPath = path;
    prevReplaceEnd = end;
    i = end + 1;
  }
  return edits;
}

// ---- Section 8: V4A patches ----

interface VChunk {
  /** Null: no anchor. */
  anchor: string | null;
  items: BodyItem[];
  /** True when the chunk ends at a `*** End of File` line. */
  eof: boolean;
}

interface VSection {
  kind: 'add' | 'delete' | 'update';
  path: string;
  /** Update only: null when there is no `*** Move to:` line. */
  moveTo: string | null;
  /** Add only: the file's lines. */
  addLines: string[];
  /** Update only: the chunks, in order. */
  chunks: VChunk[];
  /** The 1-based line of the section's header (for the no-chunk parse error). */
  headerLine: number;
}

function v4aEdits(lines: string[], strict: boolean): Edit[] {
  const n = lines.length;
  const first = lines.findIndex((l) => !blank(l));
  if (first < 0) throw new Exit2('error: parse 1');
  if (lines[first]!.trim() !== '*** Begin Patch') throw new Exit2(`error: parse ${first + 1}`);
  let last = -1;
  for (let k = n - 1; k >= 0; k--) {
    if (!blank(lines[k]!)) {
      last = k;
      break;
    }
  }
  if (last < 0 || lines[last]!.trim() !== '*** End Patch') throw new Exit2(`error: parse ${n + 1}`);
  const edits: Edit[] = [];
  let i = first + 1;
  const isSectionStart = (l: string): boolean =>
    l.startsWith('*** Add File: ') || l.startsWith('*** Delete File: ') || l.startsWith('*** Update File: ');
  while (i < last) {
    if (blank(lines[i]!)) {
      i++;
      continue;
    }
    const line = lines[i]!;
    if (line.startsWith('*** Add File: ')) {
      const path = line.slice('*** Add File: '.length).trim();
      i++;
      const raw: Array<{ text: string; lineNo: number; kind: 'plus' | 'empty' | 'other' }> = [];
      while (i < last) {
        const l = lines[i]!;
        if (isSectionStart(l) || l.trim() === '*** End Patch') break;
        if (l.startsWith('+')) raw.push({ text: l.slice(1), lineNo: i + 1, kind: 'plus' });
        else if (l === '') raw.push({ text: '', lineNo: i + 1, kind: 'empty' });
        else raw.push({ text: l, lineNo: i + 1, kind: 'other' });
        i++;
      }
      // Blank lines at the end of the section are not part of it; any other line is a fault.
      while (raw.length > 0 && (raw[raw.length - 1]!.kind === 'empty' || blank(raw[raw.length - 1]!.text))) raw.pop();
      for (const r of raw) {
        if (r.kind === 'other') throw new Exit2(`error: parse ${r.lineNo}`);
      }
      const addLines = raw.map((x) => x.text);
      edits.push(((p, ls) => (tree: Tree) => {
        if (!safe(p)) throw new Fail('unsafe', p);
        if (tree.get(p) !== null) throw new Fail('exists', p);
        tree.now.set(p, ls.length === 0 ? '' : ls.join('\n') + '\n');
      })(path, addLines));
      continue;
    }
    if (line.startsWith('*** Delete File: ')) {
      const path = line.slice('*** Delete File: '.length).trim();
      i++;
      while (i < last) {
        const l = lines[i]!;
        if (isSectionStart(l) || l.trim() === '*** End Patch') break;
        if (blank(l)) {
          i++;
          continue;
        }
        throw new Exit2(`error: parse ${i + 1}`);
      }
      edits.push(((p) => (tree: Tree) => {
        if (!safe(p)) throw new Fail('unsafe', p);
        if (tree.get(p) === null) throw new Fail('missing', p);
        tree.now.set(p, null);
      })(path));
      continue;
    }
    if (line.startsWith('*** Update File: ')) {
      const path = line.slice('*** Update File: '.length).trim();
      const headerLine = i + 1;
      i++;
      let moveTo: string | null = null;
      const chunks: VChunk[] = [];
      let curItems: BodyItem[] | null = null;
      let curAnchor: string | null = null;
      let curEof = false;
      let seenChunk = false;
      const finishChunk = (endedBySection: boolean): void => {
        if (curItems === null) return;
        const items = curItems;
        if (endedBySection) {
          while (items.length > 0 && items[items.length - 1]!.srcBlank) items.pop();
        }
        chunks.push({ anchor: curAnchor, items, eof: curEof });
        curItems = null;
        curAnchor = null;
        curEof = false;
      };
      // The first line may be `*** Move to: <path>`.
      while (i < last && blank(lines[i]!)) i++;
      if (i < last && lines[i]!.startsWith('*** Move to: ')) {
        moveTo = lines[i]!.slice('*** Move to: '.length).trim();
        i++;
      }
      let closed = false;
      while (i < last && !closed) {
        const l = lines[i]!;
        if (isSectionStart(l) || l.trim() === '*** End Patch') {
          finishChunk(true);
          closed = true;
          break;
        }
        if (l.startsWith('@@')) {
          finishChunk(false);
          curAnchor = l.slice(2).trim();
          curItems = [];
          curEof = false;
          seenChunk = true;
          i++;
          continue;
        }
        if (l === '*** End of File') {
          if (curItems === null) throw new Exit2(`error: parse ${i + 1}`);
          curEof = true;
          finishChunk(false);
          // Blank lines after `*** End of File` are ignored; a body line here cannot start a chunk.
          i++;
          while (i < last && blank(lines[i]!)) i++;
          continue;
        }
        if (curItems === null) {
          if (!seenChunk && (l.startsWith(' ') || l.startsWith('-') || l.startsWith('+') || l === '')) {
            curAnchor = null;
            curItems = [];
            curEof = false;
            seenChunk = true;
          } else {
            throw new Exit2(`error: parse ${i + 1}`);
          }
        }
        if (l === '') {
          curItems.push({ kind: 'ctx', text: '', srcEmpty: true, srcBlank: true });
          i++;
          continue;
        }
        if (l.startsWith(' ')) {
          curItems.push({ kind: 'ctx', text: l.slice(1), srcEmpty: false, srcBlank: l.trim() === '' });
          i++;
          continue;
        }
        if (l.startsWith('-')) {
          curItems.push({ kind: 'old', text: l.slice(1), srcEmpty: false, srcBlank: false });
          i++;
          continue;
        }
        if (l.startsWith('+')) {
          curItems.push({ kind: 'new', text: l.slice(1), srcEmpty: false, srcBlank: false });
          i++;
          continue;
        }
        throw new Exit2(`error: parse ${i + 1}`);
      }
      if (!closed) finishChunk(true);
      if (chunks.length === 0 && moveTo === null) throw new Exit2(`error: parse ${headerLine}`);
      edits.push(vUpdateEdit(path, moveTo, chunks, strict));
      continue;
    }
    throw new Exit2(`error: parse ${i + 1}`);
  }
  return edits;
}

/** Apply one V4A chunk to a file document; cursor is kept in the box. Throws Fail('no-match'). */
function vApplyChunk(doc: FileDoc, chunk: VChunk, strict: boolean, path: string, cursor: { v: number }): void {
  if (chunk.anchor !== null) {
    const anchor = chunk.anchor;
    let foundAt: number | null = null;
    const maxTier = strict ? 0 : 2;
    for (let t = 0; t <= maxTier && foundAt === null; t++) {
      for (let j = cursor.v; j < doc.lines.length; j++) {
        if (lineEq(doc.lines[j]!, anchor, t)) {
          foundAt = j;
          break;
        }
      }
    }
    if (foundAt === null) throw new Fail('no-match', path);
    cursor.v = foundAt + 1;
  }
  const o: string[] = [];
  const items: NewItem[] = [];
  for (const it of chunk.items) {
    if (it.kind === 'backslash') continue;
    if (it.kind === 'ctx') {
      const idx = o.length;
      o.push(it.text);
      items.push({ text: it.text, ctx: true, ctxIndex: idx });
    } else if (it.kind === 'old') {
      o.push(it.text);
    } else {
      items.push({ text: it.text, ctx: false, ctxIndex: -1 });
    }
  }
  if (o.length === 0) {
    const at = chunk.eof ? doc.lines.length : cursor.v;
    const add = items.map((x) => x.text);
    doc.lines.splice(at, 0, ...add);
    cursor.v = at + add.length;
    return;
  }
  let found: { tier: number; pos: number } | null = null;
  const maxTier = strict ? 0 : 2;
  for (let t = 0; t <= maxTier && found === null; t++) {
    const occ = occurrencesAt(doc.lines, o, t).filter((p) => p >= cursor.v && (!chunk.eof || p + o.length === doc.lines.length));
    if (occ.length > 0) found = { tier: t, pos: occ[0]! };
  }
  if (found === null) throw new Fail('no-match', path);
  const replacement = buildNewLines(doc.lines, found.pos, o, items, found.tier);
  doc.lines.splice(found.pos, o.length, ...replacement);
  cursor.v = found.pos + replacement.length;
}

function vUpdateEdit(path: string, moveTo: string | null, chunks: VChunk[], strict: boolean): Edit {
  return (tree) => {
    if (!safe(path)) throw new Fail('unsafe', path);
    if (moveTo !== null && !safe(moveTo)) throw new Fail('unsafe', moveTo);
    const before = tree.get(path);
    if (before === null) throw new Fail('missing', path);
    if (moveTo !== null && tree.get(moveTo) !== null) throw new Fail('exists', moveTo);
    const doc = parseFile(before);
    const cursor = { v: 0 };
    for (const chunk of chunks) vApplyChunk(doc, chunk, strict, path, cursor);
    const text = serializeFile(doc);
    if (moveTo !== null) {
      tree.now.set(path, null);
      tree.now.set(moveTo, text);
      tree.moves.push([path, moveTo]);
    } else {
      tree.now.set(path, text);
    }
  };
}

// ---- Section 1, 2 and 10: invocation, output, order and atomicity ----

const byteOrder = (a: string, b: string): number => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

function run(args: string[]): { code: number; out: string[] } {
  let format: string | null = null;
  let check = false;
  let strict = false;
  const pos: string[] = [];
  let ended = false;
  for (const a of args) {
    if (!ended && a === '--') ended = true;
    else if (!ended && a.startsWith('-') && a !== '-') {
      if (a.startsWith('--format=') && format === null && FORMATS.includes(a.slice(9))) format = a.slice(9);
      else if (a === '--check' && !check) check = true;
      else if (a === '--strict' && !strict) strict = true;
      else return { code: 2, out: ['error: usage'] };
    } else pos.push(a);
  }
  if (pos.length > 1) return { code: 2, out: ['error: usage'] };
  const file = pos.length === 0 || pos[0] === '-' ? null : pos[0]!;
  let text = '';
  try {
    text = readFileSync(file ?? 0, 'utf8');
  } catch {
    if (file !== null) return { code: 2, out: ['error: no-patch'] };
  }
  const lines = patchLines(text);
  const kind = format === null || format === 'auto' ? detect(lines) : format;
  if (kind === null) return { code: 2, out: ['error: format'] };
  let edits: Edit[];
  try {
    if (kind === 'json') edits = jsonEdits(text, lines);
    else if (kind === 'unified') edits = unifiedEdits(lines, strict);
    else if (kind === 'search-replace') edits = searchReplaceEdits(lines, strict);
    else edits = v4aEdits(lines, strict);
    if (edits.length === 0) throw new Exit2('error: parse 1');
  } catch (e) {
    if (e instanceof Exit2) return { code: 2, out: [e.line] };
    throw e;
  }
  const tree = new Tree();
  const fails: Fail[] = [];
  for (const edit of edits) {
    const before = new Map(tree.now);
    const beforeMoves = [...tree.moves];
    try {
      edit(tree);
    } catch (e) {
      if (!(e instanceof Fail)) throw e;
      tree.now.clear();
      for (const [k, v] of before) tree.now.set(k, v);
      tree.moves.length = 0;
      tree.moves.push(...beforeMoves);
      fails.push(e);
    }
  }
  if (fails.length > 0) return { code: 1, out: [...fails.map((f) => `error: ${f.code} ${f.path}`), `failed: ${fails.length} of ${edits.length} edits`] };
  // Rows: A/D/M per changed path, R for a move that succeeded (old gone, new present), sorted by path (R by new).
  const rows: Array<{ key: string; row: string }> = [];
  const movedOld = new Set<string>();
  const movedNew = new Set<string>();
  for (const [o, n] of tree.moves) {
    if (tree.original(o) !== null && tree.get(o) === null && tree.original(n) === null && tree.get(n) !== null) {
      movedOld.add(o);
      movedNew.add(n);
      rows.push({ key: n, row: `R ${o} -> ${n}` });
    }
  }
  for (const p of [...tree.now.keys()].sort(byteOrder)) {
    const was = tree.original(p);
    const now = tree.now.get(p)!;
    if (was === now) continue;
    if (movedOld.has(p) || movedNew.has(p)) continue;
    rows.push({ key: p, row: `${was === null ? 'A' : now === null ? 'D' : 'M'} ${p}` });
  }
  rows.sort((a, b) => byteOrder(a.key, b.key));
  const out = [...rows.map((r) => r.row), `ok: ${rows.length} ${rows.length === 1 ? 'file' : 'files'}`];
  if (!check) {
    const changed = [...tree.now.keys()].sort(byteOrder);
    for (const p of changed) {
      if (tree.now.get(p) === null) rmSync(p, { force: true });
    }
    for (const p of changed) {
      const now = tree.now.get(p)!;
      if (now === null) continue;
      if (tree.original(p) === now) continue;
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, now);
    }
  }
  return { code: 0, out };
}

const trialEnv = process.env.MAKEFUN_ENV_URL;
if (trialEnv !== undefined && trialEnv !== '') {
  // A trial: the kit's runner reads the checks from the env and runs this file on each one, without this variable.
  const { runTrial } = await import('./runner.ts');
  await runTrial(trialEnv);
} else {
  const r = run(process.argv.slice(2));
  writeSync(1, r.out.map((l) => `${l}\n`).join(''));
  process.exitCode = r.code;
}
