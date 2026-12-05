/**
 * 聊天输入框（Tiptap / ProseMirror）的 Vim 模式引擎与扩展。
 *
 * 设计要点：
 * - 以逻辑行（段落 + 段内 hardBreak）与内联单元（单字符 / 原子 chip 节点）为统一抽象，
 *   确保 w/b/e/$/^/0/d/y/c 等操作不会拆坏 MentionChip 等原子节点，且兼容多行 hardBreak。
 * - 默认处于 insert 模式；按 Esc 切到 normal 模式，再按一次 Esc 交回宿主原有行为
 *   （取消排队编辑 / 停止运行中的任务）。
 * - 插件状态保存在 ProseMirror PluginState 中，同步驱动块状光标 Decoration 与
 *   DOM `data-vim-mode` 属性，零 React 重渲染延迟。
 */
import { Extension, type Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';

import {
  VIM_MODE_DOM_ATTR,
  registerComposerVimPendingClearer,
} from '@/lib/vimModePreference';

export type ComposerVimMode = 'insert' | 'normal';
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
  /** 操作符之前的次数前缀（如 `2d3w` 中的 `2`，或纯运动 `2w` 中的 `2`）。 */
  operatorCountDigits: string;
  /** 操作符之后的次数前缀（如 `2d3w` 中的 `3`），执行时与前置次数相乘。 */
  motionCountDigits: string;
}

interface ComposerVimMeta {
  type: 'set-enabled' | 'set-state' | 'reset-insert';
  enabled?: boolean;
  next?: Partial<ComposerVimPluginState>;
}

interface YankBuffer {
  text: string;
  nodes: ProseMirrorNode[];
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
};

export const composerVimPluginKey = new PluginKey<ComposerVimPluginState>('composerVim');

let sharedYankBuffer: YankBuffer = { text: '', nodes: [], linewise: false };

export function _resetComposerVimYankBufferForTests(): void {
  sharedYankBuffer = { text: '', nodes: [], linewise: false };
}

export function getComposerVimYankBuffer(): { text: string; linewise: boolean } {
  return { text: sharedYankBuffer.text, linewise: sharedYankBuffer.linewise };
}

function writeYankBuffer(text: string, nodes: ProseMirrorNode[], linewise: boolean): void {
  sharedYankBuffer = { text, nodes, linewise };
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText && text.length > 0) {
      void navigator.clipboard.writeText(text).catch(() => {});
    }
  } catch {
    // Clipboard unavailable in restricted/test environments.
  }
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

// ── Logical line & inline unit model ─────────────────────────────────────────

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
      // Inline atom node (MentionChipNode, PastedTextChipNode, ComposerQuoteNode, etc.)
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
  // Fallback to closest line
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

function findFlatIndexForCursor(
  flat: FlatUnitRef[],
  lineIndex: number,
  unitIndex: number,
): number {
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
    // Classic Vim `cw`: when on a word, stop at the end of the current word
    // without eating trailing whitespace.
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

function stepWordEnd(
  flat: FlatUnitRef[],
  startFlatIdx: number,
  bigWord: boolean,
): number {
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

function stepWordBackward(
  flat: FlatUnitRef[],
  startFlatIdx: number,
  bigWord: boolean,
): number {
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

// ── Motion resolution ────────────────────────────────────────────────────────

type MotionKey = 'h' | 'l' | 'j' | 'k' | 'w' | 'W' | 'b' | 'B' | 'e' | 'E' | '0' | '^' | '$' | 'gg' | 'G';

interface MotionResult {
  /** Target cursor pos for pure movement in Normal mode. */
  cursorPos: number;
  /** Range for operator (d/y/c). */
  rangeFrom: number;
  rangeTo: number;
  /** Linewise flag for operators (j/k/gg/G). */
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
      // 单次 `dw` / `yw` 在行尾词上不拉起下一行；带次数（如 `2dw`）允许跨行删到目标词。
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

// ── Linewise & text editing helpers ──────────────────────────────────────────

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
  writeYankBuffer(yanked, yankedNodes, true);

  if (operator === 'y') {
    const nextMeta: ComposerVimMeta = {
      type: 'set-state',
      next: CLEARED_PENDING,
    };
    view.dispatch(state.tr.setMeta(composerVimPluginKey, nextMeta));
    return true;
  }

  if (operator === 'c') {
    // Keep the line structure and clear its contents, then enter Insert mode.
    const tr = closeHistory(state.tr).delete(firstLine.start, lastLine.end);
    tr.setSelection(TextSelection.create(tr.doc, firstLine.start));
    tr.setMeta(composerVimPluginKey, {
      type: 'set-state',
      next: { mode: 'insert', ...CLEARED_PENDING },
    } satisfies ComposerVimMeta);
    view.dispatch(tr.scrollIntoView());
    return true;
  }

  // Delete linewise (`dd`, `dj`, `dk`, `dgg`, `dG`)
  let deleteFrom = firstLine.start;
  let deleteTo = lastLine.end;

  if (firstIdx === 0 && lastIdx === lines.length - 1) {
    // Deleting every line in the doc → empty single paragraph.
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
    // Trailing hardBreak belongs to this line range.
    deleteTo = lastLine.breakAfterPos + 1;
  } else if (firstIdx > 0 && lines[firstIdx - 1].blockIndex === firstLine.blockIndex && lines[firstIdx - 1].breakAfterPos !== null) {
    // Last logical line in a multi-line paragraph: remove preceding hardBreak too.
    deleteFrom = lines[firstIdx - 1].breakAfterPos!;
  } else if (
    firstLine.start === firstLine.blockContentStart &&
    lastLine.end === lastLine.blockContentEnd
  ) {
    // Whole textblock(s) selected and other blocks remain: remove the block node(s).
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
    view.dispatch(
      state.tr.setMeta(composerVimPluginKey, {
        type: 'set-state',
        next: CLEARED_PENDING,
      } satisfies ComposerVimMeta),
    );
    return true;
  }

  const tr = safeTo > safeFrom ? closeHistory(state.tr).delete(safeFrom, safeTo) : state.tr;
  const nextMode: ComposerVimMode = operator === 'c' ? 'insert' : 'normal';
  const clampedPos = clampCursorAfterEdit(tr.doc, safeFrom, nextMode);
  tr.setSelection(TextSelection.create(tr.doc, clampedPos));
  tr.setMeta(composerVimPluginKey, {
    type: 'set-state',
    next: { mode: nextMode, ...CLEARED_PENDING },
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

// ── Main keydown dispatcher for ChatInput ────────────────────────────────────

export interface ComposerVimKeyHandlerOptions {
  editor: Editor | null;
  onTriggerHints?: () => void;
  /** 单行输入框或光标已在首/末行时按 j/k，交给宿主滚动主展示区。 */
  onBoundaryVerticalScroll?: (direction: 'up' | 'down') => void;
}

/**
 * 在 ChatInput `editorProps.handleKeyDown` 中调用（位于 palette / Tab 之后、
 * 原有 Esc 停止任务逻辑之前）。
 *
 * 返回 true 表示按键已被 Vim 模式消费，调用方应停止后续默认逻辑。
 */
export function handleComposerVimKeyDown(
  view: EditorView,
  event: KeyboardEvent,
  options: ComposerVimKeyHandlerOptions,
): boolean {
  const pluginState = composerVimPluginKey.getState(view.state);
  if (!pluginState || !pluginState.enabled) return false;
  if (event.isComposing || event.keyCode === 229) return false;

  // ── Insert mode: only Escape transitions to Normal mode ──
  if (pluginState.mode === 'insert') {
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
            ...CLEARED_PENDING,
          },
        } satisfies ComposerVimMeta);
      view.dispatch(tr.scrollIntoView());
      event.preventDefault();
      return true;
    }
    return false;
  }

  // ── Normal mode ──

  // Escape in Normal mode:
  // 1) If an operator/prefix/count is pending, clear it and consume Escape.
  // 2) Otherwise return false so ChatInput's existing Escape behavior runs
  //    (cancel queue edit / stop running agent task on the 2nd Escape).
  if (event.key === 'Escape') {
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

  // Allow Enter (sending message) and modifier shortcuts (Cmd/Ctrl+C/V/A/K etc.)
  if (event.key === 'Enter' || event.key === 'Tab') return false;

  // Ctrl+r = redo in Normal mode
  if (
    event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === 'r'
  ) {
    event.preventDefault();
    options.editor?.commands.redo();
    normalizeCursorInPlace(view);
    return true;
  }

  if (event.metaKey || event.ctrlKey || event.altKey) return false;

  // Pure modifier keys
  if (['Shift', 'Meta', 'Control', 'Alt', 'CapsLock'].includes(event.key)) return false;

  const key = event.key;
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

  // `f` in Normal mode triggers Vimium quick navigation (also handled by global capture)
  if (key === 'f' && !pendingPrefix) {
    clearPending();
    if (options.onTriggerHints) {
      event.preventDefault();
      options.onTriggerHints();
      return true;
    }
    return false;
  }

  // Numeric count prefix (`1-9`, or `0` after digits already started).
  // 操作符前后的次数分开累计（如 `2d3w` → 2 * 3 = 6），不直接拼成 `23`。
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

  // Pending `g` prefix → `gg`
  if (pendingPrefix === 'g') {
    event.preventDefault();
    if (key === 'g') {
      const motion = resolveMotion(view.state.doc, view.state.selection.head, 'gg', count, pendingOperator);
      if (motion) {
        if (pendingOperator && motion.linewise) {
          applyLinewiseOperator(view, pendingOperator, motion.linewise.firstLine, motion.linewise.lastLine);
        } else if (pendingOperator) {
          applyRangeOperator(view, pendingOperator, motion.rangeFrom, motion.rangeTo);
        } else {
          moveCursorNormal(view, motion.cursorPos);
        }
      }
      return true;
    }
    clearPending();
    return true;
  }

  // Start `g` prefix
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

  // Doubled operator: `dd`, `yy`, `cc`
  if (pendingOperator && key === pendingOperator) {
    event.preventDefault();
    const lines = extractLogicalLines(view.state.doc);
    const { lineIndex } = locateCursor(lines, view.state.selection.head);
    applyLinewiseOperator(view, pendingOperator, lineIndex, lineIndex + count - 1);
    return true;
  }

  // Motions (standalone or completing pending operator)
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
    // 纯 j/k（非操作符组合）在单行或已达首/末行边界时，滚动主窗口展示区。
    if (!pendingOperator && (key === 'j' || key === 'k') && options.onBoundaryVerticalScroll) {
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
    const motion = resolveMotion(view.state.doc, view.state.selection.head, mappedMotion, count, pendingOperator);
    if (!motion) {
      clearPending();
      return true;
    }
    if (pendingOperator) {
      if (motion.linewise) {
        applyLinewiseOperator(view, pendingOperator, motion.linewise.firstLine, motion.linewise.lastLine);
      } else {
        applyRangeOperator(view, pendingOperator, motion.rangeFrom, motion.rangeTo);
      }
    } else {
      moveCursorNormal(view, motion.cursorPos);
    }
    return true;
  }

  // Operators (`d`, `y`, `c`)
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

  // If another key arrives while an operator is pending, cancel operator cleanly
  if (pendingOperator) {
    event.preventDefault();
    clearPending();
    return true;
  }

  // Single-key Normal commands (shorthands, mode entry, edit, undo, paste)
  const lines = extractLogicalLines(view.state.doc);
  const curPos = view.state.selection.head;
  const { lineIndex, unitIndex: rawUnitIdx } = locateCursor(lines, curPos);
  const line = lines[lineIndex];
  const unitIdx = line ? clampNormalUnitIndex(line, rawUnitIdx) : 0;

  switch (key) {
    case 'i': {
      event.preventDefault();
      enterInsertMode(view, curPos);
      return true;
    }
    case 'a': {
      event.preventDefault();
      const targetPos =
        line && line.units.length > 0 ? line.units[unitIdx].to : curPos;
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
        next: { mode: 'insert', ...CLEARED_PENDING },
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
        next: { mode: 'insert', ...CLEARED_PENDING },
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
      // Block unmodified printable characters in Normal mode so stray keys
      // never mutate the composer while navigating.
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
      next: CLEARED_PENDING,
    } satisfies ComposerVimMeta);
  view.dispatch(tr.scrollIntoView());
}

function enterInsertMode(view: EditorView, pos: number): void {
  const tr = view.state.tr
    .setSelection(TextSelection.create(view.state.doc, pos))
    .setMeta(composerVimPluginKey, {
      type: 'set-state',
      next: { mode: 'insert', ...CLEARED_PENDING },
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

function pasteFromYankBuffer(view: EditorView, where: 'before' | 'after'): void {
  const { text, nodes, linewise } = sharedYankBuffer;
  const { state } = view;
  const preservedNodes =
    nodes.length > 0 && nodes.every((node) => node.type.schema === state.schema) ? nodes : null;
  if (!preservedNodes && text.length === 0 && !linewise) return;

  const lines = extractLogicalLines(state.doc);
  if (lines.length === 0) return;
  const { lineIndex, unitIndex: rawUnitIdx } = locateCursor(lines, state.selection.head);
  const line = lines[lineIndex];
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
  const landingPos = clampCursorAfterEdit(tr.doc, Math.max(insertPos, insertPos + insertedSize - 1), 'normal');
  tr.setSelection(TextSelection.create(tr.doc, landingPos));
  tr.setMeta(composerVimPluginKey, {
    type: 'set-state',
    next: CLEARED_PENDING,
  } satisfies ComposerVimMeta);
  view.dispatch(tr.scrollIntoView());
}

// ── Block cursor decoration for Normal mode ──────────────────────────────────

function createEolCursorWidget(): HTMLElement {
  const span = document.createElement('span');
  span.className = 'vim-normal-cursor-eol';
  span.setAttribute('aria-hidden', 'true');
  return span;
}

function buildNormalCursorDecorations(
  state: EditorState,
  pluginState: ComposerVimPluginState,
): DecorationSet {
  if (!pluginState.enabled || pluginState.mode !== 'normal') return DecorationSet.empty;
  if (!state.selection.empty) return DecorationSet.empty;

  const pos = state.selection.head;
  const lines = extractLogicalLines(state.doc);
  if (lines.length === 0) return DecorationSet.empty;
  const { lineIndex, unitIndex } = locateCursor(lines, pos);
  const line = lines[lineIndex];
  if (!line) return DecorationSet.empty;

  const unit = line.units[unitIndex];
  if (!unit) {
    return DecorationSet.create(state.doc, [
      Decoration.widget(pos, createEolCursorWidget, { side: 1 }),
    ]);
  }
  if (unit.kind === 'atom') {
    return DecorationSet.create(state.doc, [
      Decoration.node(unit.from, unit.to, { class: 'vim-normal-cursor-node' }),
    ]);
  }
  return DecorationSet.create(state.doc, [
    Decoration.inline(unit.from, unit.to, { class: 'vim-normal-cursor' }),
  ]);
}

// ── Tiptap Extension ─────────────────────────────────────────────────────────

export interface ComposerVimExtensionOptions {
  enabled: boolean;
  onStateChange?: (snapshot: ComposerVimSnapshot) => void;
}

export const ComposerVimExtension = Extension.create<ComposerVimExtensionOptions>({
  name: 'composerVim',

  addOptions() {
    return {
      enabled: false,
      onStateChange: undefined,
    };
  },

  addProseMirrorPlugins() {
    const initialEnabled = this.options.enabled;
    const onStateChange = this.options.onStateChange;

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
            const meta = tr.getMeta(composerVimPluginKey) as ComposerVimMeta | undefined;
            if (!meta) return prev;
            if (meta.type === 'set-enabled') {
              const nextEnabled = Boolean(meta.enabled);
              if (!nextEnabled) {
                return { ...DEFAULT_PLUGIN_STATE, enabled: false };
              }
              return { ...prev, enabled: true };
            }
            if (meta.type === 'reset-insert') {
              return {
                ...prev,
                mode: 'insert',
                ...CLEARED_PENDING,
              };
            }
            if (meta.type === 'set-state' && meta.next) {
              return { ...prev, ...meta.next };
            }
            return prev;
          },
        },
        props: {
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
              unregisterPendingClearer();
            },
          };
        },
      }),
    ];
  },
});
