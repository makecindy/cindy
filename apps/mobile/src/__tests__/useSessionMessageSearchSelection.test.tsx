// @vitest-environment jsdom
import React, { act, useMemo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildMobileMessageRenderItems } from '@/session/messageRenderModel';
import { findMobileMessageSearchHits, nextMessageSearchIndex } from '@/session/messageSearch';
import { useSessionMessageSearchSelection } from '@/session/useSessionMessageSearchSelection';
import type { RemoteMessage } from '@/session/types';

const row = (id: string, text: string, second: number, role: RemoteMessage['role'] = 'user'): RemoteMessage => ({
  id, clientId: id, sessionId: 'session', role, content: text, toolUseId: null, agentMeta: null,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
});

const first = row('a', 'match other first', 10);
const second = row('b', 'match other second', 20);
const third = row('c', 'match assistant reply', 30, 'assistant');
const earlier = row('early', 'match earlier', 1);

function Search({ rows, query, scope }: { rows: readonly RemoteMessage[]; query: string; scope: string }) {
  const hits = useMemo(() => findMobileMessageSearchHits(buildMobileMessageRenderItems(rows), query), [query, rows]);
  const { activeSearchHit, activeSearchIndex, setActiveSearchIndex } = useSessionMessageSearchSelection(hits, query, scope);
  return (
    <>
      <span data-position>{activeSearchIndex + 1} / {hits.length}</span>
      <span data-source>{activeSearchHit?.sourceKey}</span>
      <span data-item>{activeSearchHit?.itemKey}</span>
      <button data-next onClick={() => setActiveSearchIndex(i => nextMessageSearchIndex(hits.length, i, 'next'))} />
      <button data-prev onClick={() => setActiveSearchIndex(i => nextMessageSearchIndex(hits.length, i, 'previous'))} />
    </>
  );
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

const view = (rows: readonly RemoteMessage[], query = 'match', scope = 'device-a:session') =>
  act(() => root.render(<Search rows={rows} query={query} scope={scope} />));
const press = (where: 'next' | 'prev') => container.querySelector<HTMLButtonElement>('[data-' + where + ']')!.click();
const target = () => [
  container.querySelector('[data-source]')?.textContent,
  container.querySelector('[data-position]')?.textContent,
];

it('keeps the second hit through a stream addition and updates its ordinal when earlier history loads', () => {
  view([first, second, row('c', 'stream beginning', 30, 'assistant')]);
  act(() => press('next'));
  expect(target()).toEqual(['b', '2 / 2']);
  view([first, second, third]);
  expect(target()).toEqual(['b', '2 / 3']);
  view([earlier, first, second, third]);
  expect(target()).toEqual(['b', '3 / 4']);
});

it('clears a vanished selection including a same-count result replacement and does not revive it later', () => {
  view([first, second, third]);
  act(() => press('next'));
  view([first, row('b', 'edited', 20), third, row('d', 'match new', 40)]);
  expect(target()).toEqual(['a', '1 / 3']);
  view([first, second, third]);
  expect(target()).toEqual(['a', '1 / 3']);
});

it('starts at the first result for another query and resets after empty results', () => {
  view([first, second, third]);
  act(() => press('next'));
  view([first, second, third], 'other');
  expect(target()).toEqual(['a', '1 / 2']);
  act(() => press('next'));
  view([], 'other');
  expect(target()).toEqual(['', '0 / 0']);
  view([first, second], 'other');
  expect(target()).toEqual(['a', '1 / 2']);
});

it('does not carry a selection into another task or device even when source IDs match', () => {
  view([first, second, third]);
  act(() => press('next'));
  view([first, second, third], 'match', 'device-b:session');
  expect(target()).toEqual(['a', '1 / 3']);
});

it('applies batched next taps and keeps previous and next wrapping', () => {
  view([first, second, third]);
  act(() => { press('next'); press('next'); });
  expect(target()).toEqual(['c', '3 / 3']);
  act(() => press('next'));
  expect(target()).toEqual(['a', '1 / 3']);
  act(() => press('prev'));
  expect(target()).toEqual(['c', '3 / 3']);
});

it('keeps the selected work card when a streaming tool result moves its hit to another child', () => {
  const user = row('u', 'match first', 1);
  const ls = { ...row('ls', '', 2, 'tool_use'), toolUseId: 'ls', content: { toolUseId: 'ls', toolName: 'Bash', input: { command: 'ls' } } };
  const grep = { ...row('grep', '', 3, 'tool_use'), toolUseId: 'grep', content: { toolUseId: 'grep', toolName: 'Bash', input: { command: 'rg match' } } };
  const result = { ...row('ls-result', 'found match here', 4, 'tool_result'), toolUseId: 'ls' };
  view([user, ls, grep], 'match');
  act(() => press('next'));
  expect(container.querySelector('[data-item]')?.textContent).toBe('work-ls');
  expect(target()).toEqual(['grep', '2 / 2']);
  view([user, ls, grep, result], 'match');
  expect(container.querySelector('[data-item]')?.textContent).toBe('work-ls');
  expect(target()).toEqual(['ls', '2 / 2']);
});
