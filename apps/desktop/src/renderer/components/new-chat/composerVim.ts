import { Extension, type Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import type { Node as ProseMirrorNode, Schema } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';

import { createLogger } from '@/lib/logger';
import { isComposerVimImeKeyEvent, resolveComposerVimImeKey } from '@/lib/vimImeKeys';
import { VIM_MODE_DOM_ATTR, registerComposerVimPendingClearer } from '@/lib/vimModePreference';

export type ComposerVimMode = 'insert' | 'normal' | 'visual';
export type ComposerVimOperator = 'd' | 'y' | 'c';

export interface ComposerVimSnapshot {
  enabled: boolean;
  mode: ComposerVimMode;
  pendingKeys: string;
}

interface ComposerVimPluginState {
  enabled: boolean;
  mode: ComposerVimMode;
  pendingOperator: ComposerVimOperator | null;
  pendingPrefix: 'g' | null;
  operatorCountDigits: string;
  motionCountDigits: string;
  visualAnchor: number | null;
}

interface ComposerVimMeta {
  type: 'set-enabled' | 'set-state' | 'reset-insert';
  enabled?: boolean;
  next?: Partial<ComposerVimPluginState>;
}

interface LinewiseListContent {
  items: ProseMirrorNode[];
  listType: string;
  listAttrs: Record<string, unknown>;
}

interface YankBuffer {
  text: string;
  nodes: ProseMirrorNode[];
  list: LinewiseListContent | null;
  linewise: boolean;
}

const CLEARED_PENDING: Pick<
  ComposerVimPluginState,
  'pendingOperator' | 'pendingPrefix' | 'operatorCountDigits' | 'motionCountDigits'
> = {
  pendingOperator: null,
  pendingPrefix: null,
  operatorCountDigits: '',
  motionCountDigits: '',
};

const DEFAULT_PLUGIN_STATE: ComposerVimPluginState = {
  enabled: false,
  mode: 'insert',
  ...CLEARED_PENDING,
  visualAnchor: null,
};

export const composerVimPluginKey = new PluginKey<ComposerVimPluginState>('composerVim');

let sharedYankBuffer: YankBuffer = { text: '', nodes: [], list: null, linewise: false };

export function _resetComposerVimYankBufferForTests(): void {
  sharedYankBuffer = { text: '', nodes: [], list: null, linewise: false };
}

const log = createLogger('composer-vim');

const PASTE_FALLBACK_LOG_THROTTLE_MS = 60_000;
const pasteFallbackLoggedAt = new Map<string, number>();

export function _resetComposerVimPasteFallbackLogForTests(): void {
  pasteFallbackLoggedAt.clear();
}

function reportComposerVimPasteFallback(
  stage: 'wrap-list' | 'clone-nodes',
  code: 'SCHEMA_CLONE_FAILED' | 'LIST_PASTE_TARGET_UNAVAILABLE',
): void {
  const now = Date.now();
  const lastLoggedAt = pasteFallbackLoggedAt.get(code);
  if (lastLoggedAt !== undefined && now - lastLoggedAt < PASTE_FALLBACK_LOG_THROTTLE_MS) return;
  pasteFallbackLoggedAt.set(code, now);
  log.warn('composer vim paste fallback', { operation: 'composer-vim-paste', stage, code });
}

export function getComposerVimYankBuffer(): { text: string; linewise: boolean } {
  return { text: sharedYankBuffer.text, linewise: sharedYankBuffer.linewise };
}

function writeYankBuffer(
  text: string,
  nodes: ProseMirrorNode[],
  linewise: boolean,
  list: LinewiseListContent | null = null,
): void {
  sharedYankBuffer = { text, nodes, list, linewise };
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText && text.length > 0) {
      void navigator.clipboard.writeText(text).catch(() => {});
    }
  } catch {}
}

function hasPendingVimInput(state: ComposerVimPluginState): boolean {
  return Boolean(
    state.pendingOperator ||
    state.pendingPrefix ||
    state.operatorCountDigits ||
    state.motionCountDigits,
  );
}

function formatPendingKeys(state: ComposerVimPluginState): string {
  return `${state.operatorCountDigits}${state.pendingOperator ?? ''}${state.motionCountDigits}${state.pendingPrefix ?? ''}`;
}

function parseCountDigits(digits: string): number {
  const parsed = Number.parseInt(digits, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function resolveEffectiveCount(state: ComposerVimPluginState): number {
  const opCount = parseCountDigits(state.operatorCountDigits);
  const motionCount = parseCountDigits(state.motionCountDigits);
  return Math.min(999, opCount * motionCount);
}

export function getComposerVimSnapshot(state: EditorState): ComposerVimSnapshot {
  const pluginState = composerVimPluginKey.getState(state) ?? DEFAULT_PLUGIN_STATE;
  return {
    enabled: pluginState.enabled,
    mode: pluginState.enabled ? pluginState.mode : 'insert',
    pendingKeys: pluginState.enabled ? formatPendingKeys(pluginState) : '',
  };
}

export function setComposerVimEnabled(view: EditorView | null | undefined, enabled: boolean): void {
  if (!view || view.isDestroyed) return;
  const current = composerVimPluginKey.getState(view.state);
  if (current && current.enabled === enabled && (enabled || current.mode === 'insert')) return;
  const meta: ComposerVimMeta = { type: 'set-enabled', enabled };
  view.dispatch(view.state.tr.setMeta(composerVimPluginKey, meta));
}

export function resetComposerVimToInsert(view: EditorView | null | undefined): void {
  if (!view || view.isDestroyed) return;
  const current = composerVimPluginKey.getState(view.state);
  if (!current || (current.mode === 'insert' && !hasPendingVimInput(current))) {
    return;
  }
  const meta: ComposerVimMeta = { type: 'reset-insert' };
  view.dispatch(view.state.tr.setMeta(composerVimPluginKey, meta));
}

type UnitKind = 'space' | 'word' | 'cjk' | 'punct' | 'atom';

interface LineUnit {
  from: number;
  to: number;
  kind: UnitKind;
  text: string;
}

interface LogicalLine {
  index: number;
  blockIndex: number;
  blockPos: number;
  blockEndPos: number;
  blockContentStart: number;
  blockContentEnd: number;
  start: number;
  end: number;
  breakAfterPos: number | null;
  units: LineUnit[];
}

interface FlatUnitRef {
  lineIndex: number;
  unitIndex: number;
  unit: LineUnit;
}

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const ASCII_WORD_RE = /[A-Za-z0-9_]/;
const SPACE_RE = /\s/;

function classifyChar(ch: string): Exclude<UnitKind, 'atom'> {
  if (SPACE_RE.test(ch)) return 'space';
  if (ASCII_WORD_RE.test(ch)) return 'word';
  if (CJK_RE.test(ch)) return 'cjk';
  return 'punct';
}

function extractLogicalLines(doc: ProseMirrorNode): LogicalLine[] {
  const lines: LogicalLine[] = [];
  let blockIndex = 0;

  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const blockPos = pos;
    const blockEndPos = pos + node.nodeSize;
    const contentStart = pos + 1;
    const contentEnd = blockEndPos - 1;

    let currentStart = contentStart;
    let currentUnits: LineUnit[] = [];

    node.forEach((child, offset) => {
      const childPos = contentStart + offset;
      if (child.type.name === 'hardBreak') {
        lines.push({
          index: lines.length,
          blockIndex,
          blockPos,
          blockEndPos,
          blockContentStart: contentStart,
          blockContentEnd: contentEnd,
          start: currentStart,
          end: childPos,
          breakAfterPos: childPos,
          units: currentUnits,
        });
        currentStart = childPos + child.nodeSize;
        currentUnits = [];
        return;
      }
      if (child.isText && child.text) {
        let idx = 0;
        const text = child.text;
        while (idx < text.length) {
          const codePoint = text.codePointAt(idx)!;
          const charLen = codePoint > 0xffff ? 2 : 1;
          const ch = text.slice(idx, idx + charLen);
          currentUnits.push({
            from: childPos + idx,
            to: childPos + idx + charLen,
            kind: classifyChar(ch),
            text: ch,
          });
          idx += charLen;
        }
        return;
      }
      currentUnits.push({
        from: childPos,
        to: childPos + child.nodeSize,
        kind: 'atom',
        text: child.textContent || ' ',
      });
    });

    lines.push({
      index: lines.length,
      blockIndex,
      blockPos,
      blockEndPos,
      blockContentStart: contentStart,
      blockContentEnd: contentEnd,
      start: currentStart,
      end: contentEnd,
      breakAfterPos: null,
      units: currentUnits,
    });

    blockIndex += 1;
    return false;
  });

  return lines;
}

function locateCursor(lines: LogicalLine[], pos: number): { lineIndex: number; unitIndex: number } {
  if (lines.length === 0) return { lineIndex: 0, unitIndex: 0 };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (pos >= line.start && pos <= line.end) {
      for (let u = 0; u < line.units.length; u++) {
        if (pos >= line.units[u].from && pos < line.units[u].to) {
          return { lineIndex: i, unitIndex: u };
        }
      }
      return { lineIndex: i, unitIndex: line.units.length };
    }
  }
  if (pos < lines[0].start) return { lineIndex: 0, unitIndex: 0 };
  const last = lines.length - 1;
  return { lineIndex: last, unitIndex: lines[last].units.length };
}

function clampNormalUnitIndex(line: LogicalLine, unitIndex: number): number {
  if (line.units.length === 0) return 0;
  return Math.max(0, Math.min(unitIndex, line.units.length - 1));
}

function lineNormalPos(line: LogicalLine, unitIndex: number): number {
  if (line.units.length === 0) return line.start;
  return line.units[clampNormalUnitIndex(line, unitIndex)].from;
}

function firstNonBlankUnitIndex(line: LogicalLine): number {
  for (let i = 0; i < line.units.length; i++) {
    if (line.units[i].kind !== 'space') return i;
  }
  return 0;
}

function flattenUnits(lines: LogicalLine[]): FlatUnitRef[] {
  const flat: FlatUnitRef[] = [];
  for (const line of lines) {
    for (let u = 0; u < line.units.length; u++) {
      flat.push({ lineIndex: line.index, unitIndex: u, unit: line.units[u] });
    }
  }
  return flat;
}

function wordGroup(kind: UnitKind, bigWord: boolean): string {
  if (kind === 'space') return 'space';
  if (bigWord) return 'nonspace';
  return kind;
}

function findFlatIndexForCursor(flat: FlatUnitRef[], lineIndex: number, unitIndex: number): number {
  for (let i = 0; i < flat.length; i++) {
    const ref = flat[i];
    if (ref.lineIndex === lineIndex && ref.unitIndex === unitIndex) return i;
    if (ref.lineIndex > lineIndex || (ref.lineIndex === lineIndex && ref.unitIndex > unitIndex)) {
      return i;
    }
  }
  return flat.length;
}

function stepWordForward(
  flat: FlatUnitRef[],
  startFlatIdx: number,
  bigWord: boolean,
  forChangeWord: boolean,
): { targetFlatIdx: number; toEndOfCurrentWord: boolean } {
  if (flat.length === 0) return { targetFlatIdx: 0, toEndOfCurrentWord: false };
  if (startFlatIdx >= flat.length) return { targetFlatIdx: flat.length, toEndOfCurrentWord: false };

  let i = startFlatIdx;
  const startRef = flat[i];
  const startGroup = wordGroup(startRef.unit.kind, bigWord);

  if (forChangeWord && startGroup !== 'space') {
    while (
      i + 1 < flat.length &&
      flat[i + 1].lineIndex === startRef.lineIndex &&
      wordGroup(flat[i + 1].unit.kind, bigWord) === startGroup &&
      startRef.unit.kind !== 'atom'
    ) {
      i += 1;
    }
    return { targetFlatIdx: i, toEndOfCurrentWord: true };
  }

  if (startGroup !== 'space') {
    if (startRef.unit.kind === 'atom') {
      i += 1;
    } else {
      const startLine = startRef.lineIndex;
      while (
        i < flat.length &&
        flat[i].lineIndex === startLine &&
        wordGroup(flat[i].unit.kind, bigWord) === startGroup
      ) {
        i += 1;
      }
    }
  }

  while (i < flat.length && wordGroup(flat[i].unit.kind, bigWord) === 'space') {
    i += 1;
  }

  return { targetFlatIdx: i, toEndOfCurrentWord: false };
}

function stepWordEnd(flat: FlatUnitRef[], startFlatIdx: number, bigWord: boolean): number {
  if (flat.length === 0) return 0;
  let i = Math.min(startFlatIdx + 1, flat.length - 1);
  if (startFlatIdx >= flat.length - 1) return flat.length - 1;

  while (i < flat.length && wordGroup(flat[i].unit.kind, bigWord) === 'space') {
    i += 1;
  }
  if (i >= flat.length) return flat.length - 1;

  const group = wordGroup(flat[i].unit.kind, bigWord);
  if (flat[i].unit.kind === 'atom') return i;
  const line = flat[i].lineIndex;
  while (
    i + 1 < flat.length &&
    flat[i + 1].lineIndex === line &&
    wordGroup(flat[i + 1].unit.kind, bigWord) === group &&
    flat[i + 1].unit.kind !== 'atom'
  ) {
    i += 1;
  }
  return i;
}

function stepWordBackward(flat: FlatUnitRef[], startFlatIdx: number, bigWord: boolean): number {
  if (flat.length === 0) return 0;
  let i = Math.min(startFlatIdx, flat.length) - 1;
  if (i < 0) return 0;

  while (i > 0 && wordGroup(flat[i].unit.kind, bigWord) === 'space') {
    i -= 1;
  }
  const group = wordGroup(flat[i].unit.kind, bigWord);
  if (group === 'space' || flat[i].unit.kind === 'atom') return i;
  const line = flat[i].lineIndex;
  while (
    i - 1 >= 0 &&
    flat[i - 1].lineIndex === line &&
    wordGroup(flat[i - 1].unit.kind, bigWord) === group &&
    flat[i - 1].unit.kind !== 'atom'
  ) {
    i -= 1;
  }
  return i;
}

type MotionKey =
  'h' | 'l' | 'j' | 'k' | 'w' | 'W' | 'b' | 'B' | 'e' | 'E' | '0' | '^' | '$' | 'gg' | 'G';

interface MotionResult {
  cursorPos: number;
  rangeFrom: number;
  rangeTo: number;
  linewise?: { firstLine: number; lastLine: number };
}

function resolveMotion(
  doc: ProseMirrorNode,
  curPos: number,
  motion: MotionKey,
  count: number,
  operator: ComposerVimOperator | null,
): MotionResult | null {
  const lines = extractLogicalLines(doc);
  if (lines.length === 0) return null;
  const { lineIndex, unitIndex: rawUnitIdx } = locateCursor(lines, curPos);
  const line = lines[lineIndex];
  const unitIdx = clampNormalUnitIndex(line, rawUnitIdx);
  const anchorFrom = line.units.length > 0 ? line.units[unitIdx].from : line.start;
  const anchorTo = line.units.length > 0 ? line.units[unitIdx].to : line.start;

  switch (motion) {
    case 'h': {
      const nextIdx = Math.max(0, unitIdx - count);
      const targetPos = lineNormalPos(line, nextIdx);
      return {
        cursorPos: targetPos,
        rangeFrom: targetPos,
        rangeTo: anchorFrom,
      };
    }
    case 'l': {
      if (line.units.length === 0) {
        return { cursorPos: line.start, rangeFrom: line.start, rangeTo: line.start };
      }
      const nextIdx = Math.min(line.units.length - 1, unitIdx + count);
      const opEndIdx = Math.min(line.units.length, unitIdx + count) - 1;
      return {
        cursorPos: line.units[nextIdx].from,
        rangeFrom: anchorFrom,
        rangeTo: opEndIdx >= unitIdx ? line.units[opEndIdx].to : anchorTo,
      };
    }
    case 'j': {
      const targetLineIdx = Math.min(lines.length - 1, lineIndex + count);
      const targetLine = lines[targetLineIdx];
      return {
        cursorPos: lineNormalPos(targetLine, unitIdx),
        rangeFrom: lines[lineIndex].start,
        rangeTo: targetLine.end,
        linewise: { firstLine: lineIndex, lastLine: targetLineIdx },
      };
    }
    case 'k': {
      const targetLineIdx = Math.max(0, lineIndex - count);
      const targetLine = lines[targetLineIdx];
      return {
        cursorPos: lineNormalPos(targetLine, unitIdx),
        rangeFrom: targetLine.start,
        rangeTo: lines[lineIndex].end,
        linewise: { firstLine: targetLineIdx, lastLine: lineIndex },
      };
    }
    case '0': {
      return {
        cursorPos: line.start,
        rangeFrom: line.start,
        rangeTo: anchorFrom,
      };
    }
    case '^': {
      const targetIdx = firstNonBlankUnitIndex(line);
      const targetPos = lineNormalPos(line, targetIdx);
      return {
        cursorPos: targetPos,
        rangeFrom: Math.min(targetPos, anchorFrom),
        rangeTo: Math.max(targetPos, anchorFrom),
      };
    }
    case '$': {
      const lastPos = line.units.length > 0 ? line.units[line.units.length - 1].from : line.start;
      return {
        cursorPos: lastPos,
        rangeFrom: anchorFrom,
        rangeTo: line.end,
      };
    }
    case 'gg': {
      const targetLine = lines[0];
      const pos = lineNormalPos(targetLine, firstNonBlankUnitIndex(targetLine));
      return {
        cursorPos: pos,
        rangeFrom: lines[0].start,
        rangeTo: lines[lineIndex].end,
        linewise: { firstLine: 0, lastLine: lineIndex },
      };
    }
    case 'G': {
      const lastIdx = lines.length - 1;
      const targetLine = lines[lastIdx];
      const pos = lineNormalPos(targetLine, firstNonBlankUnitIndex(targetLine));
      return {
        cursorPos: pos,
        rangeFrom: lines[lineIndex].start,
        rangeTo: targetLine.end,
        linewise: { firstLine: lineIndex, lastLine: lastIdx },
      };
    }
    case 'w':
    case 'W': {
      const bigWord = motion === 'W';
      const flat = flattenUnits(lines);
      if (flat.length === 0) {
        return { cursorPos: line.start, rangeFrom: line.start, rangeTo: line.start };
      }
      let idx = findFlatIndexForCursor(flat, lineIndex, unitIdx);
      let toEndOfCurrentWord = false;
      for (let step = 0; step < count; step++) {
        const isLastStep = step === count - 1;
        const res = stepWordForward(flat, idx, bigWord, operator === 'c' && isLastStep);
        idx = res.targetFlatIdx;
        toEndOfCurrentWord = res.toEndOfCurrentWord;
      }
      if (toEndOfCurrentWord && idx < flat.length) {
        return {
          cursorPos: flat[idx].unit.from,
          rangeFrom: anchorFrom,
          rangeTo: flat[idx].unit.to,
        };
      }
      if (idx >= flat.length) {
        const last = flat[flat.length - 1];
        return {
          cursorPos: last.unit.from,
          rangeFrom: anchorFrom,
          rangeTo: lines[lines.length - 1].end,
        };
      }
      const targetRef = flat[idx];
      if (operator && count === 1 && targetRef.lineIndex > lineIndex && anchorFrom < line.end) {
        return {
          cursorPos: targetRef.unit.from,
          rangeFrom: anchorFrom,
          rangeTo: line.end,
        };
      }
      return {
        cursorPos: targetRef.unit.from,
        rangeFrom: anchorFrom,
        rangeTo: targetRef.unit.from,
      };
    }
    case 'e':
    case 'E': {
      const bigWord = motion === 'E';
      const flat = flattenUnits(lines);
      if (flat.length === 0) {
        return { cursorPos: line.start, rangeFrom: line.start, rangeTo: line.start };
      }
      let idx = findFlatIndexForCursor(flat, lineIndex, unitIdx);
      for (let step = 0; step < count; step++) {
        idx = stepWordEnd(flat, idx, bigWord);
      }
      const target = flat[Math.min(idx, flat.length - 1)];
      return {
        cursorPos: target.unit.from,
        rangeFrom: anchorFrom,
        rangeTo: target.unit.to,
      };
    }
    case 'b':
    case 'B': {
      const bigWord = motion === 'B';
      const flat = flattenUnits(lines);
      if (flat.length === 0) {
        return { cursorPos: line.start, rangeFrom: line.start, rangeTo: line.start };
      }
      let idx = findFlatIndexForCursor(flat, lineIndex, unitIdx);
      for (let step = 0; step < count; step++) {
        idx = stepWordBackward(flat, idx, bigWord);
      }
      const target = flat[Math.max(0, Math.min(idx, flat.length - 1))];
      return {
        cursorPos: target.unit.from,
        rangeFrom: Math.min(target.unit.from, anchorFrom),
        rangeTo: Math.max(target.unit.from, anchorFrom),
      };
    }
  }
}

function extractTextForRange(doc: ProseMirrorNode, from: number, to: number): string {
  return doc.textBetween(from, to, '\n', (node) => {
    if (node.type.name === 'hardBreak') return '\n';
    if (node.textContent) return node.textContent;
    const attrs = node.attrs as Record<string, unknown> | undefined;
    if (typeof attrs?.text === 'string' && attrs.text) return attrs.text;
    if (typeof attrs?.label === 'string' && attrs.label) return attrs.label;
    return '';
  });
}

function extractInlineNodesForRange(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): ProseMirrorNode[] {
  if (to <= from) return [];
  const slice = doc.slice(from, to);
  const nodes: ProseMirrorNode[] = [];
  const hardBreakType = doc.type.schema.nodes.hardBreak;
  let blockCount = 0;

  const collectFragment = (fragment: ProseMirrorNode['content']): void => {
    fragment.forEach((child) => {
      if (child.isInline) {
        nodes.push(child);
        return;
      }
      if (child.isTextblock) {
        if (blockCount > 0 && hardBreakType) {
          nodes.push(hardBreakType.create());
        }
        blockCount += 1;
        child.content.forEach((inlineChild) => {
          nodes.push(inlineChild);
        });
        return;
      }
      if (child.content.size > 0) {
        collectFragment(child.content);
      }
    });
  };

  collectFragment(slice.content);
  return nodes;
}

function buildTextFragmentNodes(state: EditorState, text: string): ProseMirrorNode[] {
  const nodes: ProseMirrorNode[] = [];
  const parts = text.split('\n');
  for (let i = 0; i < parts.length; i++) {
    if (i > 0 && state.schema.nodes.hardBreak) {
      nodes.push(state.schema.nodes.hardBreak.create());
    }
    if (parts[i].length > 0) {
      nodes.push(state.schema.text(parts[i]));
    }
  }
  return nodes;
}

function resolveLinewiseList(
  doc: ProseMirrorNode,
  lines: LogicalLine[],
  firstIdx: number,
  lastIdx: number,
): LinewiseListContent | null {
  let depth = -1;
  let listStart = -1;
  let sourceIndex = 0;
  let from = 0;
  let to = 0;
  let list: ProseMirrorNode | null = null;

  for (let i = firstIdx; i <= lastIdx; i++) {
    const line = lines[i];
    if (line.start !== line.blockContentStart || line.end !== line.blockContentEnd) return null;
    const $block = doc.resolve(line.blockPos);
    if ($block.parent.type.name !== 'listItem' || $block.parent.childCount !== 1) return null;
    if (depth === -1) {
      depth = $block.depth;
      listStart = $block.start(depth - 1);
      list = $block.node(depth - 1);
      sourceIndex = $block.index(depth - 1);
      from = $block.before(depth);
    } else if ($block.depth !== depth || $block.start(depth - 1) !== listStart) {
      return null;
    }
    to = $block.after(depth);
  }

  if (!list) return null;
  const items: ProseMirrorNode[] = [];
  doc.slice(from, to).content.forEach((item) => items.push(item));
  return {
    items,
    listType: list.type.name,
    listAttrs:
      list.type.name === 'orderedList'
        ? { ...list.attrs, start: Number(list.attrs.start) + sourceIndex }
        : list.attrs,
  };
}

function cloneNodeForSchema(node: ProseMirrorNode, schema: Schema): ProseMirrorNode | null {
  if (node.type.schema === schema) return node;
  try {
    const clone = schema.nodeFromJSON(node.toJSON());
    clone.check();
    return clone;
  } catch {
    return null;
  }
}

function cloneNodesForSchema(nodes: ProseMirrorNode[], schema: Schema): ProseMirrorNode[] | null {
  const clones = nodes.map((node) => cloneNodeForSchema(node, schema));
  return clones.every((node): node is ProseMirrorNode => node !== null) ? clones : null;
}

function applyLinewiseOperator(
  view: EditorView,
  operator: ComposerVimOperator,
  firstLineIdx: number,
  lastLineIdx: number,
): boolean {
  const { state } = view;
  const lines = extractLogicalLines(state.doc);
  if (lines.length === 0) return false;
  const firstIdx = Math.max(0, Math.min(firstLineIdx, lines.length - 1));
  const lastIdx = Math.max(firstIdx, Math.min(lastLineIdx, lines.length - 1));
  const firstLine = lines[firstIdx];
  const lastLine = lines[lastIdx];

  const yanked = extractTextForRange(state.doc, firstLine.start, lastLine.end);
  const yankedNodes = extractInlineNodesForRange(state.doc, firstLine.start, lastLine.end);
  const list = resolveLinewiseList(state.doc, lines, firstIdx, lastIdx);
  writeYankBuffer(yanked, yankedNodes, true, list);

  if (operator === 'y') {
    const nextMeta: ComposerVimMeta = {
      type: 'set-state',
      next: { visualAnchor: null, ...CLEARED_PENDING },
    };
    view.dispatch(state.tr.setMeta(composerVimPluginKey, nextMeta));
    return true;
  }

  if (operator === 'c') {
    const tr = closeHistory(state.tr).delete(firstLine.start, lastLine.end);
    tr.setSelection(TextSelection.create(tr.doc, firstLine.start));
    tr.setMeta(composerVimPluginKey, {
      type: 'set-state',
      next: { mode: 'insert', visualAnchor: null, ...CLEARED_PENDING },
    } satisfies ComposerVimMeta);
    view.dispatch(tr.scrollIntoView());
    return true;
  }

  let deleteFrom = firstLine.start;
  let deleteTo = lastLine.end;

  if (firstIdx === 0 && lastIdx === lines.length - 1) {
    const emptyParagraph = state.schema.nodes.paragraph?.create();
    const tr = emptyParagraph
      ? closeHistory(state.tr).replaceWith(0, state.doc.content.size, emptyParagraph)
      : closeHistory(state.tr).delete(firstLine.start, lastLine.end);
    tr.setSelection(TextSelection.create(tr.doc, Math.min(1, tr.doc.content.size)));
    tr.setMeta(composerVimPluginKey, {
      type: 'set-state',
      next: CLEARED_PENDING,
    } satisfies ComposerVimMeta);
    view.dispatch(tr.scrollIntoView());
    return true;
  }

  if (lastLine.breakAfterPos !== null) {
    deleteTo = lastLine.breakAfterPos + 1;
  } else if (
    firstIdx > 0 &&
    lines[firstIdx - 1].blockIndex === firstLine.blockIndex &&
    lines[firstIdx - 1].breakAfterPos !== null
  ) {
    deleteFrom = lines[firstIdx - 1].breakAfterPos!;
  } else if (
    firstLine.start === firstLine.blockContentStart &&
    lastLine.end === lastLine.blockContentEnd
  ) {
    deleteFrom = firstLine.blockPos;
    deleteTo = lastLine.blockEndPos;
  }

  const tr = closeHistory(state.tr).delete(deleteFrom, deleteTo);
  const newLines = extractLogicalLines(tr.doc);
  const targetLine = newLines[Math.min(firstIdx, Math.max(0, newLines.length - 1))];
  const nextPos = targetLine
    ? lineNormalPos(targetLine, firstNonBlankUnitIndex(targetLine))
    : Math.min(1, tr.doc.content.size);
  tr.setSelection(TextSelection.create(tr.doc, nextPos));
  tr.setMeta(composerVimPluginKey, {
    type: 'set-state',
    next: CLEARED_PENDING,
  } satisfies ComposerVimMeta);
  view.dispatch(tr.scrollIntoView());
  return true;
}

function applyRangeOperator(
  view: EditorView,
  operator: ComposerVimOperator,
  from: number,
  to: number,
): boolean {
  const { state } = view;
  const safeFrom = Math.max(0, Math.min(from, to));
  const safeTo = Math.max(safeFrom, Math.max(from, to));

  if (safeTo > safeFrom) {
    const yanked = extractTextForRange(state.doc, safeFrom, safeTo);
    const yankedNodes = extractInlineNodesForRange(state.doc, safeFrom, safeTo);
    writeYankBuffer(yanked, yankedNodes, false);
  }

  if (operator === 'y') {
    const nextPos = clampCursorAfterEdit(state.doc, safeFrom, 'normal');
    view.dispatch(
      state.tr
        .setSelection(TextSelection.create(state.doc, nextPos))
        .setMeta(composerVimPluginKey, {
          type: 'set-state',
          next: { mode: 'normal', visualAnchor: null, ...CLEARED_PENDING },
        } satisfies ComposerVimMeta)
        .scrollIntoView(),
    );
    return true;
  }

  const tr = safeTo > safeFrom ? closeHistory(state.tr).delete(safeFrom, safeTo) : state.tr;
  const nextMode: ComposerVimMode = operator === 'c' ? 'insert' : 'normal';
  const clampedPos = clampCursorAfterEdit(tr.doc, safeFrom, nextMode);
  tr.setSelection(TextSelection.create(tr.doc, clampedPos));
  tr.setMeta(composerVimPluginKey, {
    type: 'set-state',
    next: { mode: nextMode, visualAnchor: null, ...CLEARED_PENDING },
  } satisfies ComposerVimMeta);
  view.dispatch(tr.scrollIntoView());
  return true;
}

function clampCursorAfterEdit(doc: ProseMirrorNode, pos: number, mode: ComposerVimMode): number {
  const lines = extractLogicalLines(doc);
  if (lines.length === 0) return Math.min(pos, doc.content.size);
  const clamped = Math.max(lines[0].start, Math.min(pos, lines[lines.length - 1].end));
  const { lineIndex, unitIndex } = locateCursor(lines, clamped);
  if (mode === 'insert') return clamped;
  return lineNormalPos(lines[lineIndex], unitIndex);
}

export interface ComposerVimKeyHandlerOptions {
  editor: Editor | null;
  onTriggerHints?: () => void;
  onBoundaryVerticalScroll?: (direction: 'up' | 'down') => void;
}

export function handleComposerVimKeyDown(
  view: EditorView,
  event: KeyboardEvent,
  options: ComposerVimKeyHandlerOptions,
): boolean {
  const pluginState = composerVimPluginKey.getState(view.state);
  if (!pluginState || !pluginState.enabled) return false;

  const imeLike = isComposerVimImeKeyEvent(event);
  if (pluginState.mode === 'insert') {
    if (imeLike) return false;
    if (
      event.key === 'Escape' &&
      !event.repeat &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      const lines = extractLogicalLines(view.state.doc);
      const curPos = view.state.selection.head;
      const { lineIndex, unitIndex } = locateCursor(lines, curPos);
      const line = lines[lineIndex];
      let nextPos = curPos;
      if (line && line.units.length > 0 && unitIndex > 0) {
        nextPos = line.units[Math.min(unitIndex - 1, line.units.length - 1)].from;
      } else if (line) {
        nextPos = line.start;
      }
      const tr = view.state.tr
        .setSelection(TextSelection.create(view.state.doc, nextPos))
        .setMeta(composerVimPluginKey, {
          type: 'set-state',
          next: {
            mode: 'normal',
            visualAnchor: null,
            ...CLEARED_PENDING,
          },
        } satisfies ComposerVimMeta);
      view.dispatch(tr.scrollIntoView());
      event.preventDefault();
      return true;
    }
    return false;
  }

  const key = imeLike ? resolveComposerVimImeKey(event) : event.key;
  if (key === null) {
    event.preventDefault();
    return true;
  }

  if (key === 'Escape') {
    if (pluginState.mode === 'visual') {
      event.preventDefault();
      if (hasPendingVimInput(pluginState)) {
        view.dispatch(
          view.state.tr.setMeta(composerVimPluginKey, {
            type: 'set-state',
            next: CLEARED_PENDING,
          } satisfies ComposerVimMeta),
        );
      } else {
        exitVisualMode(view);
      }
      return true;
    }
    if (hasPendingVimInput(pluginState)) {
      view.dispatch(
        view.state.tr.setMeta(composerVimPluginKey, {
          type: 'set-state',
          next: CLEARED_PENDING,
        } satisfies ComposerVimMeta),
      );
      event.preventDefault();
      return true;
    }
    return false;
  }

  if (key === 'Enter' || key === 'Tab') {
    if (key === 'Enter' && pluginState.mode === 'visual') {
      const range = getComposerVimVisualRange(view.state);
      if (range) applyVisualRangeAsSelection(view, range);
    }
    return false;
  }

  if (
    event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    key.toLowerCase() === 'r'
  ) {
    event.preventDefault();
    options.editor?.commands.redo();
    normalizeCursorInPlace(view);
    return true;
  }

  if (event.metaKey || event.ctrlKey || event.altKey) {
    if (pluginState.mode === 'visual' && (key === 'Backspace' || key === 'Delete')) {
      const range = getComposerVimVisualRange(view.state);
      if (range) applyVisualRangeAsSelection(view, range);
    }
    return false;
  }

  if (['Shift', 'Meta', 'Control', 'Alt', 'CapsLock'].includes(key)) return false;
  if (imeLike && key === 'v') {
    event.preventDefault();
    return true;
  }

  const count = resolveEffectiveCount(pluginState);
  const { pendingOperator, pendingPrefix } = pluginState;

  const clearPending = () => {
    if (!hasPendingVimInput(pluginState)) return;
    view.dispatch(
      view.state.tr.setMeta(composerVimPluginKey, {
        type: 'set-state',
        next: CLEARED_PENDING,
      } satisfies ComposerVimMeta),
    );
  };

  if (key === 'f' && !pendingPrefix && pluginState.mode === 'normal') {
    clearPending();
    if (options.onTriggerHints) {
      event.preventDefault();
      options.onTriggerHints();
      return true;
    }
    return false;
  }

  const activeDigits = pendingOperator
    ? pluginState.motionCountDigits
    : pluginState.operatorCountDigits;
  if (/^[1-9]$/.test(key) || (key === '0' && activeDigits.length > 0)) {
    if (!pendingPrefix) {
      const nextDigits = (activeDigits + key).slice(0, 3);
      view.dispatch(
        view.state.tr.setMeta(composerVimPluginKey, {
          type: 'set-state',
          next: pendingOperator
            ? { motionCountDigits: nextDigits }
            : { operatorCountDigits: nextDigits },
        } satisfies ComposerVimMeta),
      );
      event.preventDefault();
      return true;
    }
  }

  if (pendingPrefix === 'g') {
    event.preventDefault();
    if (key === 'g') {
      const motion = resolveMotion(
        view.state.doc,
        view.state.selection.head,
        'gg',
        count,
        pendingOperator,
      );
      if (motion) {
        if (pendingOperator && motion.linewise) {
          applyLinewiseOperator(
            view,
            pendingOperator,
            motion.linewise.firstLine,
            motion.linewise.lastLine,
          );
        } else if (pendingOperator) {
          applyRangeOperator(view, pendingOperator, motion.rangeFrom, motion.rangeTo);
        } else if (pluginState.mode === 'visual') {
          moveCursorVisual(view, motion.cursorPos, pluginState.visualAnchor);
        } else {
          moveCursorNormal(view, motion.cursorPos);
        }
      }
      return true;
    }
    clearPending();
    return true;
  }

  if (key === 'g') {
    view.dispatch(
      view.state.tr.setMeta(composerVimPluginKey, {
        type: 'set-state',
        next: { pendingPrefix: 'g' },
      } satisfies ComposerVimMeta),
    );
    event.preventDefault();
    return true;
  }

  if (pendingOperator && key === pendingOperator) {
    event.preventDefault();
    const lines = extractLogicalLines(view.state.doc);
    const { lineIndex } = locateCursor(lines, view.state.selection.head);
    applyLinewiseOperator(view, pendingOperator, lineIndex, lineIndex + count - 1);
    return true;
  }

  const motionMap: Record<string, MotionKey> = {
    h: 'h',
    ArrowLeft: 'h',
    l: 'l',
    ArrowRight: 'l',
    j: 'j',
    ArrowDown: 'j',
    k: 'k',
    ArrowUp: 'k',
    w: 'w',
    W: 'W',
    b: 'b',
    B: 'B',
    e: 'e',
    E: 'E',
    '0': '0',
    '^': '^',
    $: '$',
    G: 'G',
  };

  const mappedMotion = motionMap[key];
  if (mappedMotion) {
    event.preventDefault();
    if (
      !pendingOperator &&
      pluginState.mode === 'normal' &&
      (key === 'j' || key === 'k') &&
      options.onBoundaryVerticalScroll
    ) {
      const currentLines = extractLogicalLines(view.state.doc);
      const { lineIndex: curLineIdx } = locateCursor(currentLines, view.state.selection.head);
      const atBottomEdge = key === 'j' && curLineIdx >= currentLines.length - 1;
      const atTopEdge = key === 'k' && curLineIdx <= 0;
      if (atBottomEdge || atTopEdge) {
        clearPending();
        options.onBoundaryVerticalScroll(key === 'j' ? 'down' : 'up');
        return true;
      }
    }
    const motion = resolveMotion(
      view.state.doc,
      view.state.selection.head,
      mappedMotion,
      count,
      pendingOperator,
    );
    if (!motion) {
      clearPending();
      return true;
    }
    if (pendingOperator) {
      if (motion.linewise) {
        applyLinewiseOperator(
          view,
          pendingOperator,
          motion.linewise.firstLine,
          motion.linewise.lastLine,
        );
      } else {
        applyRangeOperator(view, pendingOperator, motion.rangeFrom, motion.rangeTo);
      }
    } else if (pluginState.mode === 'visual') {
      moveCursorVisual(view, motion.cursorPos, pluginState.visualAnchor);
    } else {
      moveCursorNormal(view, motion.cursorPos);
    }
    return true;
  }

  if (pluginState.mode === 'visual') {
    event.preventDefault();
    if (key === 'v') {
      exitVisualMode(view);
      return true;
    }
    if (key === 'o') {
      if (pluginState.visualAnchor !== null) {
        moveCursorVisual(view, pluginState.visualAnchor, view.state.selection.head);
      }
      return true;
    }
    if (key === 'd' || key === 'x' || key === 'y' || key === 'c' || key === 's') {
      const range = resolveActiveVisualRange(view.state, pluginState);
      if (!range) {
        exitVisualMode(view);
        return true;
      }
      const operator: ComposerVimOperator =
        key === 'y' ? 'y' : key === 'c' || key === 's' ? 'c' : 'd';
      applyRangeOperator(view, operator, range.from, range.to);
      return true;
    }
    clearPending();
    return true;
  }

  if (!pendingOperator && (key === 'd' || key === 'y' || key === 'c')) {
    view.dispatch(
      view.state.tr.setMeta(composerVimPluginKey, {
        type: 'set-state',
        next: { pendingOperator: key },
      } satisfies ComposerVimMeta),
    );
    event.preventDefault();
    return true;
  }

  if (pendingOperator) {
    event.preventDefault();
    clearPending();
    return true;
  }

  const lines = extractLogicalLines(view.state.doc);
  const curPos = view.state.selection.head;
  const { lineIndex, unitIndex: rawUnitIdx } = locateCursor(lines, curPos);
  const line = lines[lineIndex];
  const unitIdx = line ? clampNormalUnitIndex(line, rawUnitIdx) : 0;

  switch (key) {
    case 'v': {
      event.preventDefault();
      enterVisualMode(view, curPos);
      return true;
    }
    case 'i': {
      event.preventDefault();
      enterInsertMode(view, curPos);
      return true;
    }
    case 'a': {
      event.preventDefault();
      const targetPos = line && line.units.length > 0 ? line.units[unitIdx].to : curPos;
      enterInsertMode(view, targetPos);
      return true;
    }
    case 'I': {
      event.preventDefault();
      const targetPos = line ? lineNormalPos(line, firstNonBlankUnitIndex(line)) : curPos;
      enterInsertMode(view, targetPos);
      return true;
    }
    case 'A': {
      event.preventDefault();
      const targetPos = line ? line.end : curPos;
      enterInsertMode(view, targetPos);
      return true;
    }
    case 'o': {
      event.preventDefault();
      if (!line) return true;
      const hardBreak = view.state.schema.nodes.hardBreak?.create();
      if (!hardBreak) return true;
      const tr = closeHistory(view.state.tr).insert(line.end, hardBreak);
      tr.setSelection(TextSelection.create(tr.doc, line.end + hardBreak.nodeSize));
      tr.setMeta(composerVimPluginKey, {
        type: 'set-state',
        next: { mode: 'insert', visualAnchor: null, ...CLEARED_PENDING },
      } satisfies ComposerVimMeta);
      view.dispatch(tr.scrollIntoView());
      return true;
    }
    case 'O': {
      event.preventDefault();
      if (!line) return true;
      const hardBreak = view.state.schema.nodes.hardBreak?.create();
      if (!hardBreak) return true;
      const tr = closeHistory(view.state.tr).insert(line.start, hardBreak);
      tr.setSelection(TextSelection.create(tr.doc, line.start));
      tr.setMeta(composerVimPluginKey, {
        type: 'set-state',
        next: { mode: 'insert', visualAnchor: null, ...CLEARED_PENDING },
      } satisfies ComposerVimMeta);
      view.dispatch(tr.scrollIntoView());
      return true;
    }
    case 'D': {
      event.preventDefault();
      const motion = resolveMotion(view.state.doc, curPos, '$', 1, 'd');
      if (motion) applyRangeOperator(view, 'd', motion.rangeFrom, motion.rangeTo);
      return true;
    }
    case 'C': {
      event.preventDefault();
      const motion = resolveMotion(view.state.doc, curPos, '$', 1, 'c');
      if (motion) applyRangeOperator(view, 'c', motion.rangeFrom, motion.rangeTo);
      return true;
    }
    case 'Y': {
      event.preventDefault();
      applyLinewiseOperator(view, 'y', lineIndex, lineIndex + count - 1);
      return true;
    }
    case 'S': {
      event.preventDefault();
      applyLinewiseOperator(view, 'c', lineIndex, lineIndex + count - 1);
      return true;
    }
    case 'x':
    case 'Delete': {
      event.preventDefault();
      if (!line || line.units.length === 0) {
        clearPending();
        return true;
      }
      const endUnitIdx = Math.min(line.units.length - 1, unitIdx + count - 1);
      applyRangeOperator(view, 'd', line.units[unitIdx].from, line.units[endUnitIdx].to);
      return true;
    }
    case 'X':
    case 'Backspace': {
      event.preventDefault();
      if (!line || line.units.length === 0 || unitIdx === 0) {
        clearPending();
        return true;
      }
      const startUnitIdx = Math.max(0, unitIdx - count);
      applyRangeOperator(view, 'd', line.units[startUnitIdx].from, line.units[unitIdx].from);
      return true;
    }
    case 's': {
      event.preventDefault();
      if (!line || line.units.length === 0) {
        enterInsertMode(view, curPos);
        return true;
      }
      const endUnitIdx = Math.min(line.units.length - 1, unitIdx + count - 1);
      applyRangeOperator(view, 'c', line.units[unitIdx].from, line.units[endUnitIdx].to);
      return true;
    }
    case 'p':
    case 'P': {
      event.preventDefault();
      pasteFromYankBuffer(view, key === 'p' ? 'after' : 'before');
      return true;
    }
    case 'u': {
      event.preventDefault();
      options.editor?.commands.undo();
      normalizeCursorInPlace(view);
      clearPending();
      return true;
    }
    default: {
      if (key.length === 1) {
        event.preventDefault();
        clearPending();
        return true;
      }
      return false;
    }
  }
}

function moveCursorNormal(view: EditorView, pos: number): void {
  const tr = view.state.tr
    .setSelection(TextSelection.create(view.state.doc, pos))
    .setMeta(composerVimPluginKey, {
      type: 'set-state',
      next: { visualAnchor: null, ...CLEARED_PENDING },
    } satisfies ComposerVimMeta);
  view.dispatch(tr.scrollIntoView());
}

function normalizeVisualPosition(doc: ProseMirrorNode, pos: number): number {
  const lines = extractLogicalLines(doc);
  if (lines.length === 0) return Math.max(0, Math.min(pos, doc.content.size));
  const { lineIndex, unitIndex } = locateCursor(lines, pos);
  const line = lines[lineIndex];
  return line ? lineNormalPos(line, unitIndex) : pos;
}

function resolveVisualRange(
  doc: ProseMirrorNode,
  anchorPos: number | null,
  cursorPos: number,
): { from: number; to: number } | null {
  if (anchorPos === null) return null;
  const lines = extractLogicalLines(doc);
  if (lines.length === 0) return null;
  const anchor = locateCursor(lines, anchorPos);
  const cursor = locateCursor(lines, cursorPos);
  const anchorLine = lines[anchor.lineIndex];
  const cursorLine = lines[cursor.lineIndex];
  if (!anchorLine || !cursorLine) return null;

  const anchorHasUnits = anchorLine.units.length > 0;
  const cursorHasUnits = cursorLine.units.length > 0;
  const anchorUnitIdx = clampNormalUnitIndex(anchorLine, anchor.unitIndex);
  const cursorUnitIdx = clampNormalUnitIndex(cursorLine, cursor.unitIndex);
  const anchorUnit = anchorHasUnits ? anchorLine.units[anchorUnitIdx] : null;
  const cursorUnit = cursorHasUnits ? cursorLine.units[cursorUnitIdx] : null;
  const anchorFrom = anchorUnit ? anchorUnit.from : anchorLine.start;
  const anchorTo = anchorUnit ? anchorUnit.to : anchorLine.start;
  const cursorFrom = cursorUnit ? cursorUnit.from : cursorLine.start;
  const cursorTo = cursorUnit ? cursorUnit.to : cursorLine.start;

  const anchorFirst =
    anchor.lineIndex < cursor.lineIndex ||
    (anchor.lineIndex === cursor.lineIndex && anchorUnitIdx <= cursorUnitIdx);
  return anchorFirst ? { from: anchorFrom, to: cursorTo } : { from: cursorFrom, to: anchorTo };
}

function resolveActiveVisualRange(
  state: EditorState,
  pluginState: ComposerVimPluginState,
): { from: number; to: number } | null {
  const { selection } = state;
  if (!selection.empty) {
    return selection.from < selection.to ? { from: selection.from, to: selection.to } : null;
  }
  const range = resolveVisualRange(state.doc, pluginState.visualAnchor, selection.head);
  return range && range.to > range.from ? range : null;
}

function enterVisualMode(view: EditorView, pos: number): void {
  const anchor = normalizeVisualPosition(view.state.doc, pos);
  const tr = view.state.tr
    .setSelection(TextSelection.create(view.state.doc, anchor))
    .setMeta(composerVimPluginKey, {
      type: 'set-state',
      next: { ...CLEARED_PENDING, mode: 'visual', visualAnchor: anchor },
    } satisfies ComposerVimMeta);
  view.dispatch(tr.scrollIntoView());
}

function moveCursorVisual(view: EditorView, pos: number, anchor: number | null): void {
  const tr = view.state.tr
    .setSelection(TextSelection.create(view.state.doc, pos))
    .setMeta(composerVimPluginKey, {
      type: 'set-state',
      next: { ...CLEARED_PENDING, mode: 'visual', visualAnchor: anchor },
    } satisfies ComposerVimMeta);
  view.dispatch(tr.scrollIntoView());
}

function exitVisualMode(view: EditorView): void {
  view.dispatch(
    view.state.tr.setMeta(composerVimPluginKey, {
      type: 'set-state',
      next: { mode: 'normal', visualAnchor: null, ...CLEARED_PENDING },
    } satisfies ComposerVimMeta),
  );
}

function enterInsertMode(view: EditorView, pos: number): void {
  const tr = view.state.tr
    .setSelection(TextSelection.create(view.state.doc, pos))
    .setMeta(composerVimPluginKey, {
      type: 'set-state',
      next: { mode: 'insert', visualAnchor: null, ...CLEARED_PENDING },
    } satisfies ComposerVimMeta);
  view.dispatch(tr.scrollIntoView());
}

function normalizeCursorInPlace(view: EditorView): void {
  const clamped = clampCursorAfterEdit(view.state.doc, view.state.selection.head, 'normal');
  if (clamped !== view.state.selection.head) {
    view.dispatch(
      view.state.tr.setSelection(TextSelection.create(view.state.doc, clamped)).scrollIntoView(),
    );
  }
}

function firstTextblockPos(doc: ProseMirrorNode, nodePos: number): number {
  let pos = nodePos;
  let node = doc.nodeAt(pos);
  while (node && !node.isTextblock && node.firstChild) {
    pos += 1;
    node = node.firstChild;
  }
  return node?.isTextblock ? pos + 1 : pos;
}

interface ListPasteTarget {
  insertPos: number;
  content: ProseMirrorNode[];
}

function resolveListPasteTarget(
  state: EditorState,
  list: LinewiseListContent,
  where: 'before' | 'after',
  line: LogicalLine,
): ListPasteTarget | null {
  const items = cloneNodesForSchema(list.items, state.schema);
  if (!items) return null;

  const $head = state.doc.resolve(state.selection.head);
  for (let depth = $head.depth; depth > 0; depth -= 1) {
    if ($head.node(depth).type.name !== 'listItem') continue;
    return {
      insertPos: where === 'after' ? $head.after(depth) : $head.before(depth),
      content: items,
    };
  }

  const listType = state.schema.nodes[list.listType];
  if (!listType) return null;
  try {
    return {
      insertPos: where === 'after' ? line.blockEndPos : line.blockPos,
      content: [listType.createChecked(list.listAttrs, items)],
    };
  } catch {
    return null;
  }
}

function pasteLinewiseList(
  view: EditorView,
  list: LinewiseListContent,
  where: 'before' | 'after',
  line: LogicalLine,
): boolean {
  const { state } = view;
  const target = resolveListPasteTarget(state, list, where, line);
  if (!target) return false;

  const tr = closeHistory(state.tr).insert(target.insertPos, target.content);
  const landingPos = clampCursorAfterEdit(
    tr.doc,
    firstTextblockPos(tr.doc, target.insertPos),
    'normal',
  );
  tr.setSelection(TextSelection.create(tr.doc, landingPos));
  tr.setMeta(composerVimPluginKey, {
    type: 'set-state',
    next: CLEARED_PENDING,
  } satisfies ComposerVimMeta);
  view.dispatch(tr.scrollIntoView());
  return true;
}

function pasteFromYankBuffer(view: EditorView, where: 'before' | 'after'): void {
  const { text, nodes, list, linewise } = sharedYankBuffer;
  const { state } = view;

  const lines = extractLogicalLines(state.doc);
  if (lines.length === 0) return;
  const { lineIndex, unitIndex: rawUnitIdx } = locateCursor(lines, state.selection.head);
  const line = lines[lineIndex];

  let listPasteFailed = false;
  if (linewise && list) {
    if (pasteLinewiseList(view, list, where, line)) return;
    listPasteFailed = true;
  }

  const preservedNodes = nodes.length > 0 ? cloneNodesForSchema(nodes, state.schema) : null;
  if (listPasteFailed) {
    reportComposerVimPasteFallback('wrap-list', 'LIST_PASTE_TARGET_UNAVAILABLE');
  } else if (nodes.length > 0 && !preservedNodes) {
    reportComposerVimPasteFallback('clone-nodes', 'SCHEMA_CLONE_FAILED');
  }
  if (!preservedNodes && text.length === 0 && !linewise) return;
  const unitIdx = clampNormalUnitIndex(line, rawUnitIdx);
  const contentNodes = preservedNodes ?? buildTextFragmentNodes(state, text);

  if (linewise) {
    const hardBreak = state.schema.nodes.hardBreak?.create();
    const insertPos = where === 'after' ? line.end : line.start;
    const nodesToInsert =
      where === 'after'
        ? hardBreak
          ? [hardBreak, ...contentNodes]
          : contentNodes
        : hardBreak
          ? [...contentNodes, hardBreak]
          : contentNodes;
    if (nodesToInsert.length === 0) return;
    const tr = closeHistory(state.tr).insert(insertPos, nodesToInsert);
    const targetStart = where === 'after' && hardBreak ? insertPos + hardBreak.nodeSize : insertPos;
    const clamped = clampCursorAfterEdit(tr.doc, targetStart, 'normal');
    tr.setSelection(TextSelection.create(tr.doc, clamped));
    tr.setMeta(composerVimPluginKey, {
      type: 'set-state',
      next: CLEARED_PENDING,
    } satisfies ComposerVimMeta);
    view.dispatch(tr.scrollIntoView());
    return;
  }

  if (contentNodes.length === 0) return;
  const insertPos =
    where === 'after'
      ? line.units.length > 0
        ? line.units[unitIdx].to
        : line.start
      : line.units.length > 0
        ? line.units[unitIdx].from
        : line.start;
  const tr = closeHistory(state.tr).insert(insertPos, contentNodes);
  const insertedSize = contentNodes.reduce((acc, n) => acc + n.nodeSize, 0);
  const landingPos = clampCursorAfterEdit(
    tr.doc,
    Math.max(insertPos, insertPos + insertedSize - 1),
    'normal',
  );
  tr.setSelection(TextSelection.create(tr.doc, landingPos));
  tr.setMeta(composerVimPluginKey, {
    type: 'set-state',
    next: CLEARED_PENDING,
  } satisfies ComposerVimMeta);
  view.dispatch(tr.scrollIntoView());
}

function createEolCursorWidget(): HTMLElement {
  const span = document.createElement('span');
  span.className = 'vim-normal-cursor-eol';
  span.setAttribute('aria-hidden', 'true');
  return span;
}

function buildSingleCursorDecoration(
  state: EditorState,
  lines: LogicalLine[],
  pos: number,
): Decoration | null {
  const { lineIndex, unitIndex } = locateCursor(lines, pos);
  const line = lines[lineIndex];
  if (!line) return null;

  const unit = line.units[unitIndex];
  if (!unit) {
    return Decoration.widget(pos, createEolCursorWidget, { side: 1 });
  }
  if (unit.kind === 'atom') {
    return Decoration.node(unit.from, unit.to, { class: 'vim-normal-cursor-node' });
  }
  return Decoration.inline(unit.from, unit.to, { class: 'vim-normal-cursor' });
}

function buildNormalCursorDecorations(
  state: EditorState,
  pluginState: ComposerVimPluginState,
): DecorationSet {
  if (!pluginState.enabled) return DecorationSet.empty;
  if (pluginState.mode === 'insert') return DecorationSet.empty;

  const lines = extractLogicalLines(state.doc);
  if (lines.length === 0) return DecorationSet.empty;

  if (pluginState.mode === 'visual') {
    const range = resolveActiveVisualRange(state, pluginState);
    if (!range) return DecorationSet.empty;
    const decorations: Decoration[] = [];
    for (const line of lines) {
      for (const unit of line.units) {
        if (unit.from >= range.from && unit.to <= range.to) {
          decorations.push(
            Decoration.inline(unit.from, unit.to, {
              class:
                unit.kind === 'atom'
                  ? 'vim-visual-selection vim-visual-selection-node'
                  : 'vim-visual-selection',
            }),
          );
        }
      }
    }
    if (state.selection.empty) {
      const cursorDecoration = buildSingleCursorDecoration(state, lines, state.selection.head);
      if (cursorDecoration) decorations.push(cursorDecoration);
    }
    return DecorationSet.create(state.doc, decorations);
  }

  if (!state.selection.empty) return DecorationSet.empty;
  const cursorDecoration = buildSingleCursorDecoration(state, lines, state.selection.head);
  return cursorDecoration
    ? DecorationSet.create(state.doc, [cursorDecoration])
    : DecorationSet.empty;
}

export function getComposerVimVisualRange(state: EditorState): { from: number; to: number } | null {
  const pluginState = composerVimPluginKey.getState(state);
  if (!pluginState?.enabled || pluginState.mode !== 'visual') return null;
  return resolveActiveVisualRange(state, pluginState);
}

function handleVisualClipboard(view: EditorView, event: ClipboardEvent, cut: boolean): boolean {
  const pluginState = composerVimPluginKey.getState(view.state);
  if (!pluginState?.enabled || pluginState.mode !== 'visual') return false;
  if (cut && !view.editable) return false;
  const clipboardData = event.clipboardData;
  if (!clipboardData) return false;
  const range = getComposerVimVisualRange(view.state);
  if (!range) return false;

  const { dom, text } = view.serializeForClipboard(view.state.doc.slice(range.from, range.to));
  event.preventDefault();
  clipboardData.clearData();
  clipboardData.setData('text/html', dom.innerHTML);
  clipboardData.setData('text/plain', text);

  if (cut) {
    const tr = closeHistory(view.state.tr).delete(range.from, range.to);
    tr.setSelection(
      TextSelection.create(tr.doc, clampCursorAfterEdit(tr.doc, range.from, 'normal')),
    );
    tr.setMeta(composerVimPluginKey, {
      type: 'set-state',
      next: { mode: 'normal', visualAnchor: null, ...CLEARED_PENDING },
    } satisfies ComposerVimMeta);
    view.dispatch(tr.scrollIntoView());
  }
  return true;
}

function applyVisualRangeAsSelection(view: EditorView, range: { from: number; to: number }): void {
  const tr = view.state.tr.setMeta(composerVimPluginKey, {
    type: 'set-state',
    next: { mode: 'normal', visualAnchor: null, ...CLEARED_PENDING },
  } satisfies ComposerVimMeta);
  if (view.state.selection.empty) {
    tr.setSelection(TextSelection.create(view.state.doc, range.from, range.to));
  }
  view.dispatch(tr);
}

function applyVisualRangeForPaste(view: EditorView, event: ClipboardEvent): boolean {
  if (event.defaultPrevented || view.composing || !view.editable) return false;
  const pluginState = composerVimPluginKey.getState(view.state);
  if (!pluginState?.enabled || pluginState.mode !== 'visual') return false;
  const clipboardData = event.clipboardData;
  if (!clipboardData) return false;
  if (!clipboardData.getData('text/html') && !clipboardData.getData('text/plain')) return false;
  const range = getComposerVimVisualRange(view.state);
  if (!range) return false;

  applyVisualRangeAsSelection(view, range);
  return false;
}

export interface ComposerVimExtensionOptions {
  enabled: boolean;
  onStateChange?: (snapshot: ComposerVimSnapshot) => void;
  getEditor?: () => Editor | null;
  onBoundaryVerticalScroll?: (direction: 'up' | 'down') => void;
  shouldConsumeKey?: (key: string) => boolean;
}

export const ComposerVimExtension = Extension.create<ComposerVimExtensionOptions>({
  name: 'composerVim',

  addOptions() {
    return {
      enabled: false,
      onStateChange: undefined,
      getEditor: undefined,
      onBoundaryVerticalScroll: undefined,
      shouldConsumeKey: undefined,
    };
  },

  addProseMirrorPlugins() {
    const initialEnabled = this.options.enabled;
    const onStateChange = this.options.onStateChange;
    const getEditor = this.options.getEditor;
    const onBoundaryVerticalScroll = this.options.onBoundaryVerticalScroll;
    const shouldConsumeKey = this.options.shouldConsumeKey;
    let consumedImeKey = false;
    const blocksNativeText = (view: EditorView) => {
      const current = composerVimPluginKey.getState(view.state);
      return view.editable && !!current?.enabled && (current.mode !== 'insert' || consumedImeKey);
    };

    return [
      new Plugin<ComposerVimPluginState>({
        key: composerVimPluginKey,
        state: {
          init() {
            return {
              ...DEFAULT_PLUGIN_STATE,
              enabled: initialEnabled,
            };
          },
          apply(tr, prev) {
            const mappedPrev =
              tr.docChanged && prev.visualAnchor !== null
                ? {
                    ...prev,
                    visualAnchor: Math.max(
                      0,
                      Math.min(tr.mapping.map(prev.visualAnchor), tr.doc.content.size),
                    ),
                  }
                : prev;
            const meta = tr.getMeta(composerVimPluginKey) as ComposerVimMeta | undefined;
            if (!meta) return mappedPrev;
            if (meta.type === 'set-enabled') {
              const nextEnabled = Boolean(meta.enabled);
              if (!nextEnabled) {
                return { ...DEFAULT_PLUGIN_STATE, enabled: false };
              }
              return { ...mappedPrev, enabled: true };
            }
            if (meta.type === 'reset-insert') {
              return {
                ...mappedPrev,
                mode: 'insert',
                visualAnchor: null,
                ...CLEARED_PENDING,
              };
            }
            if (meta.type === 'set-state' && meta.next) {
              return { ...mappedPrev, ...meta.next };
            }
            return mappedPrev;
          },
        },
        props: {
          handleTextInput: blocksNativeText,
          attributes(state): Record<string, string> {
            const pluginState = composerVimPluginKey.getState(state);
            if (!pluginState || !pluginState.enabled) return {};
            return {
              [VIM_MODE_DOM_ATTR]: pluginState.mode,
            };
          },
          decorations(state) {
            const pluginState = composerVimPluginKey.getState(state);
            if (!pluginState) return DecorationSet.empty;
            return buildNormalCursorDecorations(state, pluginState);
          },
          handleDOMEvents: {
            copy(view, event) {
              return handleVisualClipboard(view, event, false);
            },
            cut(view, event) {
              return handleVisualClipboard(view, event, true);
            },
            paste(view, event) {
              return applyVisualRangeForPaste(view, event);
            },
          },
        },
        view(editorView) {
          let lastSnapshot = getComposerVimSnapshot(editorView.state);
          const unregisterPendingClearer = registerComposerVimPendingClearer(() => {
            if (editorView.isDestroyed) return;
            const current = composerVimPluginKey.getState(editorView.state);
            if (!current?.enabled || !hasPendingVimInput(current)) return;
            editorView.dispatch(
              editorView.state.tr.setMeta(composerVimPluginKey, {
                type: 'set-state',
                next: CLEARED_PENDING,
              } satisfies ComposerVimMeta),
            );
          });

          const clearImeKey = () => {
            consumedImeKey = false;
          };
          const handleImeKeyDown = (event: KeyboardEvent) => {
            clearImeKey();
            if (event.defaultPrevented) return;
            if (!isComposerVimImeKeyEvent(event)) return;
            if (!editorView.editable) return;
            const current = composerVimPluginKey.getState(editorView.state);
            if (!current?.enabled || current.mode === 'insert') return;
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            const resolvedKey = resolveComposerVimImeKey(event);
            if (!resolvedKey) {
              event.preventDefault();
              event.stopImmediatePropagation();
              return;
            }
            if (shouldConsumeKey?.(resolvedKey)) {
              event.preventDefault();
              event.stopImmediatePropagation();
              return;
            }
            const handled = handleComposerVimKeyDown(editorView, event, {
              editor: getEditor?.() ?? null,
              onBoundaryVerticalScroll,
            });
            if (handled) {
              consumedImeKey = true;
              event.preventDefault();
              event.stopImmediatePropagation();
            }
          };

          const handleVisualTabKeyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.key !== 'Tab') return;
            if (event.metaKey || event.ctrlKey || event.altKey) return;
            const current = composerVimPluginKey.getState(editorView.state);
            if (!current?.enabled || current.mode !== 'visual') return;
            if (shouldConsumeKey?.(event.key)) {
              event.preventDefault();
              event.stopImmediatePropagation();
              return;
            }
            const range = getComposerVimVisualRange(editorView.state);
            if (range) applyVisualRangeAsSelection(editorView, range);
          };

          const blockCommandComposition = (event: CompositionEvent) => {
            if (!blocksNativeText(editorView)) return;
            event.preventDefault();
            event.stopImmediatePropagation();
          };

          const handleCompositionInput = (event: Event) => {
            const inputEvent = event as InputEvent;
            if (!blocksNativeText(editorView)) return;
            if (
              inputEvent.inputType === 'insertText' ||
              inputEvent.inputType === 'insertCompositionText' ||
              inputEvent.inputType === 'insertFromComposition' ||
              inputEvent.inputType === 'deleteCompositionText' ||
              (composerVimPluginKey.getState(editorView.state)?.mode === 'visual' &&
                typeof inputEvent.inputType === 'string' &&
                inputEvent.inputType.startsWith('delete'))
            ) {
              event.preventDefault();
            }
          };

          editorView.dom.addEventListener('keydown', handleImeKeyDown, true);
          editorView.dom.addEventListener('keyup', clearImeKey, true);
          editorView.dom.addEventListener('blur', clearImeKey, true);
          editorView.dom.addEventListener('compositionstart', blockCommandComposition, true);
          editorView.dom.addEventListener('compositionupdate', blockCommandComposition, true);
          editorView.dom.addEventListener('keydown', handleVisualTabKeyDown, true);
          editorView.dom.addEventListener('beforeinput', handleCompositionInput, true);

          return {
            update(view) {
              const pluginState = composerVimPluginKey.getState(view.state);
              if (!pluginState?.enabled && !lastSnapshot.enabled) return;
              const next = getComposerVimSnapshot(view.state);
              if (
                next.enabled !== lastSnapshot.enabled ||
                next.mode !== lastSnapshot.mode ||
                next.pendingKeys !== lastSnapshot.pendingKeys
              ) {
                lastSnapshot = next;
                onStateChange?.(next);
              }
            },
            destroy() {
              editorView.dom.removeEventListener('keydown', handleImeKeyDown, true);
              editorView.dom.removeEventListener('keyup', clearImeKey, true);
              editorView.dom.removeEventListener('blur', clearImeKey, true);
              editorView.dom.removeEventListener('compositionstart', blockCommandComposition, true);
              editorView.dom.removeEventListener('compositionupdate', blockCommandComposition, true);
              editorView.dom.removeEventListener('keydown', handleVisualTabKeyDown, true);
              editorView.dom.removeEventListener('beforeinput', handleCompositionInput, true);
              unregisterPendingClearer();
            },
          };
        },
      }),
    ];
  },
});
