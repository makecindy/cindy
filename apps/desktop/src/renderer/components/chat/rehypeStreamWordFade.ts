import type { Plugin } from 'unified';
import type { Element, ElementContent, Root } from 'hast';

type FadeSegmentKind = 'text' | 'inline-code';

interface FadeSegment {
  kind: FadeSegmentKind;
  content: string;
}

interface PreviousSegment {
  kind: FadeSegmentKind;
  content: string;
  key: string;
}

export interface WordFadeTimeline {
  startAtByKey: Map<string, number>;
  settled: Set<string>;
  candidateSettled?: Set<string>;
  nextSegmentStartAtMs: number;
  durationByKey: Map<string, number>;
  recentStarts: number[];
  nowFn?: () => number;
}

export interface WordFadeState {
  nextId: number;
  previous: PreviousSegment[];
  keyPrefix: string;
  timeline: WordFadeTimeline;
  sourceStateByKey: Map<string, WordFadeState>;
}

export const WORD_FADE_DURATION_MS = 500;
export const WORD_FADE_MIN_DURATION_MS = 150;
export const WORD_FADE_MAX_ACTIVE = 120;
const WORD_FADE_RATE_WINDOW_MS = 500;
export const WORD_FADE_SEGMENT_DELAY_MS = 16;
export const WORD_FADE_MAX_DELAY_MS = 96;
export const WORD_FADE_MAX_VISIBLE_DELAY_MS = 160;
const WORD_FADE_BACKLOG_STEP_MS = WORD_FADE_SEGMENT_DELAY_MS * 0.25;

function createWordFadeTimeline(): WordFadeTimeline {
  return {
    startAtByKey: new Map(),
    settled: new Set(),
    nextSegmentStartAtMs: 0,
    durationByKey: new Map(),
    recentStarts: [],
  };
}

export function createWordFadeState(
  keyPrefix = '',
  timeline = createWordFadeTimeline(),
): WordFadeState {
  return {
    nextId: 0,
    previous: [],
    keyPrefix,
    timeline,
    sourceStateByKey: new Map(),
  };
}

export function getOrCreateWordFadeSourceState(
  owner: WordFadeState,
  sourceKey: string,
): WordFadeState {
  const cached = owner.sourceStateByKey.get(sourceKey);
  if (cached) return cached;
  const state = createWordFadeState(`s${sourceKey}-`, owner.timeline);
  owner.sourceStateByKey.set(sourceKey, state);
  return state;
}

export function createWordFadeCandidate(committed: WordFadeState): WordFadeState {
  return {
    nextId: committed.nextId,
    previous: committed.previous,
    keyPrefix: committed.keyPrefix,
    timeline: {
      startAtByKey: committed.timeline.startAtByKey,
      settled: committed.timeline.settled,
      candidateSettled: new Set(),
      nextSegmentStartAtMs: committed.timeline.nextSegmentStartAtMs,
      durationByKey: committed.timeline.durationByKey,
      recentStarts: committed.timeline.recentStarts,
      nowFn: committed.timeline.nowFn,
    },
    sourceStateByKey: new Map(),
  };
}

export function createWholeDocumentWordFadeCandidate(
  owner: WordFadeState,
  committed: WordFadeState,
): WordFadeState {
  const candidate = createWordFadeCandidate(committed);
  const previous = [...owner.sourceStateByKey.entries()]
    .sort(([left], [right]) => Number(left) - Number(right))
    .flatMap(([, sourceState]) => sourceState.previous);
  if (previous.length > 0) candidate.previous = previous;
  return candidate;
}

export function retainOnlyWordFadeSourceState(
  owner: WordFadeState,
  sourceKey: string,
): void {
  for (const key of owner.sourceStateByKey.keys()) {
    if (key !== sourceKey) owner.sourceStateByKey.delete(key);
  }
}

export function commitWordFadeCandidate(committed: WordFadeState, candidate: WordFadeState): void {
  committed.nextId = candidate.nextId;
  committed.previous = candidate.previous;
  const added = candidate.timeline.candidateSettled;
  if (added) {
    for (const key of added) {
      committed.timeline.settled.add(key);
      committed.timeline.startAtByKey.delete(key);
      committed.timeline.durationByKey.delete(key);
    }
    added.clear();
  } else if (candidate.timeline.settled !== committed.timeline.settled) {
    for (const key of candidate.timeline.settled) {
      committed.timeline.settled.add(key);
      committed.timeline.startAtByKey.delete(key);
      committed.timeline.durationByKey.delete(key);
    }
  }
}

const WORD_FADE_STATE_CACHE_MAX = 64;
const wordFadeStateCache = new Map<string, WordFadeState>();

export function getOrCreateWordFadeState(cacheKey?: string): WordFadeState {
  if (!cacheKey) return createWordFadeState();
  const cached = wordFadeStateCache.get(cacheKey);
  if (cached) {
    wordFadeStateCache.delete(cacheKey);
    wordFadeStateCache.set(cacheKey, cached);
    return cached;
  }

  const state = createWordFadeState();
  wordFadeStateCache.set(cacheKey, state);
  if (wordFadeStateCache.size > WORD_FADE_STATE_CACHE_MAX) {
    const oldest = wordFadeStateCache.keys().next().value;
    if (oldest !== undefined) wordFadeStateCache.delete(oldest);
  }
  return state;
}

export function releaseWordFadeState(cacheKey?: string): void {
  if (cacheKey) wordFadeStateCache.delete(cacheKey);
}

export function _resetWordFadeStateCacheForTests(): void {
  wordFadeStateCache.clear();
}

function hasSettled(timeline: WordFadeTimeline, key: string): boolean {
  return timeline.settled.has(key) || (timeline.candidateSettled?.has(key) ?? false);
}

function addSettled(timeline: WordFadeTimeline, key: string): void {
  if (timeline.candidateSettled) {
    timeline.candidateSettled.add(key);
  } else {
    timeline.settled.add(key);
    timeline.startAtByKey.delete(key);
    timeline.durationByKey.delete(key);
  }
}

export function markWordFadeSettled(state: WordFadeState, key: string): void {
  addSettled(state.timeline, key);
}

export function isWordFadeSettled(state: WordFadeState, key: string): boolean {
  return hasSettled(state.timeline, key);
}

function shouldDegradeWordFadeForHighThroughput(
  timeline: WordFadeTimeline,
  nowMs: number,
): boolean {
  const recent = timeline.recentStarts;
  if (recent.length < WORD_FADE_MAX_ACTIVE) return false;
  let activeCount = 0;
  let recentWindowCount = 0;
  const windowFloor = nowMs - WORD_FADE_RATE_WINDOW_MS;
  for (let i = recent.length - 1; i >= 0; i--) {
    const startAt = recent[i]!;
    if (startAt < windowFloor) break;
    recentWindowCount += 1;
    if (nowMs - startAt < WORD_FADE_MIN_DURATION_MS) {
      activeCount += 1;
    }
  }
  return activeCount >= WORD_FADE_MAX_ACTIVE || recentWindowCount >= WORD_FADE_MAX_ACTIVE * 2;
}

function nextWordFadeStep(delayMs: number): number {
  return delayMs < WORD_FADE_MAX_DELAY_MS
    ? WORD_FADE_SEGMENT_DELAY_MS
    : Math.max(1, WORD_FADE_BACKLOG_STEP_MS);
}

function adaptiveWordFadeDuration(timeline: WordFadeTimeline, startAt: number): number {
  const recent = timeline.recentStarts;
  let drop = 0;
  while (drop < recent.length && recent[drop] < startAt - WORD_FADE_RATE_WINDOW_MS) drop++;
  if (drop > 0) recent.splice(0, drop);
  recent.push(startAt);
  const segmentsPerMs = recent.length / WORD_FADE_RATE_WINDOW_MS;
  return Math.round(
    Math.min(WORD_FADE_DURATION_MS, Math.max(WORD_FADE_MIN_DURATION_MS, WORD_FADE_MAX_ACTIVE / segmentsPerMs)),
  );
}

export function scheduleWordFadeSegment(
  state: WordFadeState,
  key: string,
  element: HTMLElement,
): number {
  const { timeline } = state;
  const nowMs = (timeline.nowFn ?? (() => performance.now()))();
  let startAt = timeline.startAtByKey.get(key);
  let durationMs = timeline.durationByKey.get(key);
  if (startAt === undefined) {
    const queuedStartAt = Math.max(timeline.nextSegmentStartAtMs, nowMs);
    startAt = Math.min(queuedStartAt, nowMs + WORD_FADE_MAX_VISIBLE_DELAY_MS);
    const delayMs = Math.max(Math.round(startAt - nowMs), 0);
    timeline.startAtByKey.set(key, startAt);
    timeline.nextSegmentStartAtMs = startAt + nextWordFadeStep(delayMs);
    durationMs = adaptiveWordFadeDuration(timeline, startAt);
    timeline.durationByKey.set(key, durationMs);
  }
  const remainingDelayMs = Math.round(startAt - nowMs);
  element.style.setProperty('--wf-delay', `${remainingDelayMs}ms`);
  element.style.setProperty('--wf-duration', `${durationMs ?? WORD_FADE_DURATION_MS}ms`);
  return remainingDelayMs;
}

const SKIP_TAGS = new Set(['pre', 'script', 'style', 'textarea']);

function isKatexSubtree(node: Element): boolean {
  const cls = node.properties?.className;
  return Array.isArray(cls) && cls.some((c) => typeof c === 'string' && c.startsWith('katex'));
}

const segmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'word' })
    : null;

const splitCache = new Map<string, { words: string[]; bytes: number }>();
const SPLIT_CACHE_MAX = 500;
const SPLIT_CACHE_MAX_BYTES = 2 * 1024 * 1024;
let splitCacheBytes = 0;

function splitWordsUncached(text: string): string[] {
  const out: string[] = [];
  if (segmenter) {
    for (const seg of segmenter.segment(text)) {
      const s = seg.segment;
      if (!s.trim() && out.length > 0) out[out.length - 1] += s;
      else out.push(s);
    }
    return out;
  }
  for (const s of text.split(/(\s+)/)) {
    if (!s) continue;
    if (!s.trim() && out.length > 0) out[out.length - 1] += s;
    else out.push(s);
  }
  return out;
}

export function splitWords(text: string): string[] {
  const hit = splitCache.get(text);
  if (hit) {
    splitCache.delete(text);
    splitCache.set(text, hit);
    return hit.words;
  }
  const words = splitWordsUncached(text);
  const bytes = text.length * 2 + words.reduce((sum, word) => sum + word.length * 2 + 8, 0);
  if (bytes > SPLIT_CACHE_MAX_BYTES) return words;
  splitCache.set(text, { words, bytes });
  splitCacheBytes += bytes;
  while (splitCache.size > SPLIT_CACHE_MAX || splitCacheBytes > SPLIT_CACHE_MAX_BYTES) {
    const oldest = splitCache.keys().next().value;
    if (oldest === undefined) break;
    splitCacheBytes -= splitCache.get(oldest)!.bytes;
    splitCache.delete(oldest);
  }
  return words;
}

interface TextSlot {
  kind: 'text';
  parent: Root | Element;
  index: number;
  words: string[];
  segmentStart: number;
}

interface InlineCodeSlot {
  kind: 'inline-code';
  parent: Root | Element;
  index: number;
  node: Element;
  segmentStart: number;
}

type FadeSlot = TextSlot | InlineCodeSlot;

interface MarkerEntry {
  node: Element;
  segmentStart: number;
  segmentEnd: number;
}

interface Collected {
  slots: FadeSlot[];
  segments: FadeSegment[];
  markers: MarkerEntry[];
}

function elementText(node: Element): string {
  let out = '';
  for (const child of node.children) {
    if (child.type === 'text') out += child.value;
    else if (child.type === 'element') out += elementText(child);
  }
  return out;
}

function collect(node: Root | Element, out: Collected): void {
  const children = node.children;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.type === 'element') {
      if (SKIP_TAGS.has(child.tagName) || isKatexSubtree(child)) continue;
      if (child.tagName === 'code') {
        const segmentStart = out.segments.length;
        out.slots.push({ kind: 'inline-code', parent: node, index: i, node: child, segmentStart });
        out.segments.push({ kind: 'inline-code', content: elementText(child) });
        continue;
      }
      if (child.tagName === 'li') {
        const entry: MarkerEntry = {
          node: child,
          segmentStart: out.segments.length,
          segmentEnd: 0,
        };
        out.markers.push(entry);
        collect(child, out);
        entry.segmentEnd = out.segments.length;
        continue;
      }
      collect(child, out);
      continue;
    }
    if (child.type !== 'text') continue;
    const words = splitWords(child.value);
    if (words.length === 0 || (words.length === 1 && !words[0].trim())) continue;
    out.slots.push({
      kind: 'text',
      parent: node,
      index: i,
      words,
      segmentStart: out.segments.length,
    });
    for (const w of words) if (w.trim()) out.segments.push({ kind: 'text', content: w });
  }
}

function segmentLookupKey(segment: FadeSegment): string {
  return `${segment.kind}\u0000${segment.content}`;
}

function assignKeys(segments: FadeSegment[], state: WordFadeState): string[] {
  const unmatched = new Set<number>(state.previous.keys());
  const byContent = new Map<string, number[]>();
  for (let i = state.previous.length - 1; i >= 0; i--) {
    const lookupKey = segmentLookupKey(state.previous[i]);
    const arr = byContent.get(lookupKey);
    if (arr) arr.push(i);
    else byContent.set(lookupKey, [i]);
  }
  const keys = segments.map((segment, i) => {
    const prev = state.previous[i];
    if (
      prev &&
      unmatched.has(i) &&
      prev.kind === segment.kind &&
      (prev.content === segment.content ||
        (segment.kind === 'text' &&
          prev.content.length > 0 &&
          segment.content.startsWith(prev.content)))
    ) {
      unmatched.delete(i);
      return prev.key;
    }
    const candidates = byContent.get(segmentLookupKey(segment));
    let idx = candidates?.pop();
    while (idx !== undefined && !unmatched.has(idx)) idx = candidates?.pop();
    if (idx !== undefined) {
      unmatched.delete(idx);
      return state.previous[idx].key;
    }
    return `wf-${state.keyPrefix}${state.nextId++}`;
  });
  state.previous = keys.map((key, i) => ({ ...segments[i], key }));
  return keys;
}

function estimateWordFadeDelay(segmentIndex: number): number {
  const rawDelay = segmentIndex * WORD_FADE_SEGMENT_DELAY_MS;
  if (rawDelay <= WORD_FADE_MAX_DELAY_MS) return rawDelay;
  return Math.min(
    WORD_FADE_MAX_VISIBLE_DELAY_MS,
    WORD_FADE_MAX_DELAY_MS +
      (segmentIndex - Math.floor(WORD_FADE_MAX_DELAY_MS / WORD_FADE_SEGMENT_DELAY_MS)) *
        WORD_FADE_BACKLOG_STEP_MS,
  );
}

function renderDelay(
  key: string,
  state: WordFadeState,
  nowMs: number,
  segmentIndex: number,
): number {
  const startAt = state.timeline.startAtByKey.get(key);
  return startAt === undefined
    ? estimateWordFadeDelay(segmentIndex)
    : Math.round(startAt - nowMs);
}

function makeFadeNode(
  children: ElementContent[],
  key: string,
  state: WordFadeState,
  nowMs: number,
  segmentIndex: number,
): ElementContent {
  const settled = hasSettled(state.timeline, key);
  return {
    type: 'element',
    tagName: 'span',
    properties: {
      ...(settled ? {} : { className: ['stream-word'] }),
      style: `--wf-delay:${renderDelay(key, state, nowMs, segmentIndex)}ms`,
      dataWfKey: key,
    },
    children,
  };
}

function appendPlainText(nodes: ElementContent[], value: string): void {
  if (!value) return;
  const last = nodes[nodes.length - 1];
  if (last?.type === 'text') last.value += value;
  else nodes.push({ type: 'text', value });
}

function makeSlotNodes(
  slot: FadeSlot,
  keys: string[],
  state: WordFadeState,
  nowMs: number,
): ElementContent[] {
  if (slot.kind === 'inline-code') {
    const key = keys[slot.segmentStart];
    return [makeFadeNode([slot.node], key, state, nowMs, slot.segmentStart)];
  }
  const nodes: ElementContent[] = [];
  let segmentIndex = slot.segmentStart;
  for (const word of slot.words) {
    if (!word.trim()) {
      appendPlainText(nodes, word);
      continue;
    }
    const key = keys[segmentIndex++];
    nodes.push(
      makeFadeNode(
        [{ type: 'text', value: word }],
        key,
        state,
        nowMs,
        segmentIndex - 1,
      ),
    );
  }
  return nodes;
}

function applyMarkerFade(
  entry: MarkerEntry,
  keys: string[],
  state: WordFadeState,
  nowMs: number,
): void {
  const hasSegment = entry.segmentEnd > entry.segmentStart;
  const key = hasSegment ? keys[entry.segmentStart] : undefined;
  if (key && hasSettled(state.timeline, key)) return;
  const delay = key ? renderDelay(key, state, nowMs, entry.segmentStart) : 0;
  entry.node.properties = {
    ...entry.node.properties,
    dataStreamMarker: true,
    ...(key ? { dataWfKey: key } : {}),
    style: `--wf-delay:${delay}ms`,
  };
}

export const rehypeStreamWordFade: Plugin<[WordFadeState], Root> = (state) => {
  return (tree) => {
    const collected: Collected = { slots: [], segments: [], markers: [] };
    collect(tree, collected);
    const { slots, segments, markers } = collected;
    if (segments.length === 0 && markers.length === 0) return;
    const keys = assignKeys(segments, state);
    const nowMs = (state.timeline.nowFn ?? (() => performance.now()))();
    const degradeNewSegments = shouldDegradeWordFadeForHighThroughput(state.timeline, nowMs);
    for (const key of keys) {
      if (hasSettled(state.timeline, key)) continue;
      const startAt = state.timeline.startAtByKey.get(key);
      if (startAt !== undefined) {
        const segDuration = state.timeline.durationByKey.get(key) ?? WORD_FADE_DURATION_MS;
        if (nowMs - startAt >= segDuration) {
          addSettled(state.timeline, key);
        }
      } else if (degradeNewSegments) {
        addSettled(state.timeline, key);
      }
    }
    const nodesBySlot = slots.map((slot) => makeSlotNodes(slot, keys, state, nowMs));
    for (let s = slots.length - 1; s >= 0; s--) {
      const nodes = nodesBySlot[s];
      const slot = slots[s];
      slot.parent.children.splice(slot.index, 1, ...nodes);
    }
    for (const m of markers) applyMarkerFade(m, keys, state, nowMs);
  };
};
