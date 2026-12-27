import { afterEach, describe, expect, it } from 'vitest';
import { resolveHistoryToolName } from '@cindy/maker-shared/message-window';
import { isDeferredHistoryPush, deferredToolBoundary } from '../historyViewPush';
import { withToolProcessMedia } from '@cindy/maker-shared/tool-process-media';
import * as subscriptions from '../subscriptions';
afterEach(() => subscriptions.__testing.reset());
describe('per-controller deferred history', () => {
  it('separates collapsed, expanded and legacy peers and refuses late intent after unsubscribe', () => {
    for (const peer of ['closed', 'open', 'old']) subscriptions.subscribe(peer, ['session:s']);
    for (const peer of ['closed', 'open']) subscriptions.prepareHistoryView(peer, 's')!.update(['w']);
    subscriptions.prepareHistoryView('open', 's')!.setExpanded(['w']);
    expect(subscriptions.projectsHistoryDetails('closed', 's')).toBe(true);
    expect(subscriptions.projectsHistoryDetails('open', 's')).toBe(false);
    expect(subscriptions.projectsHistoryDetails('old', 's')).toBe(false);
    subscriptions.unsubscribe('closed', ['session:s']);
    expect(subscriptions.prepareHistoryView('closed', 's')).toBeUndefined();
    expect(subscriptions.hasHistoryView('closed', 's')).toBe(false);
  });
  it.each(['disconnect', 'reopen', 'unsubscribe', 'revoke', 'clear-all'])('invalidates old reads and intents across %s, including re-subscription', (boundary) => {
    for (const peer of ['a', 'b']) subscriptions.subscribe(peer, ['sessions', 'session:s', 'session:other']);
    const old = subscriptions.prepareHistoryView('a', 's')!;
    const other = subscriptions.prepareHistoryView('b', 's')!;
    old.setExpanded(['w']);
    expect(subscriptions.hasHistoryView('a', 's')).toBe(false);
    expect(subscriptions.hasHistoryView('a', 's', true)).toBe(true);
    expect(subscriptions.projectsHistoryDetails('a', 's')).toBe(false);
    old.update(['w']);
    old.setExpanded(['w']);
    if (boundary === 'disconnect') subscriptions.clearController('a');
    if (boundary === 'reopen') subscriptions.clearHistoryViews('a');
    if (boundary === 'unsubscribe') subscriptions.unsubscribe('a', ['session:s']);
    if (boundary === 'revoke') subscriptions.forgetKnownController('a');
    if (boundary === 'clear-all') subscriptions.clearAll();
    subscriptions.subscribe('a', ['session:s']);
    old.update(['w']);
    old.setExpanded(['w']);
    expect(subscriptions.hasHistoryView('a', 's')).toBe(false);
    expect(subscriptions.hasHistoryView('a', 's', true)).toBe(false);
    const current = subscriptions.prepareHistoryView('a', 's')!;
    current.update(['new']);
    old.update(['old']);
    old.setExpanded(['new']);
    expect(subscriptions.projectsHistoryDetails('a', 's')).toBe(true);
    current.setExpanded(['new']);
    expect(subscriptions.projectsHistoryDetails('a', 's')).toBe(false);
    other.update(['b-work']);
    other.setExpanded(['b-work']);
    expect(subscriptions.hasHistoryView('b', 's')).toBe(boundary !== 'clear-all');
    expect(subscriptions.projectsHistoryDetails('b', 's')).toBe(false);
  });
  it('tracks all streaming groups and replaces the accepted page keys', () => {
    subscriptions.subscribe('a', ['session:s']);
    subscriptions.subscribe('b', ['session:s']);
    const view = subscriptions.prepareHistoryView('a', 's')!;
    view.update(['first', 'second']);
    view.setExpanded(['second']);
    expect(subscriptions.projectsHistoryDetails('a', 's')).toBe(false);
    expect(subscriptions.projectsHistoryDetails('b', 's')).toBe(false);
    view.setExpanded(['completed']);
    expect(subscriptions.projectsHistoryDetails('a', 's')).toBe(true);
    view.setExpanded(['second']);
    view.update(['third']);
    expect(subscriptions.projectsHistoryDetails('a', 's')).toBe(true);
    view.setExpanded(['third']);
    expect(subscriptions.projectsHistoryDetails('a', 's')).toBe(false);
    view.setExpanded([]);
    expect(subscriptions.projectsHistoryDetails('a', 's')).toBe(true);
    view.setExpanded(['third']);
    view.update([]);
    expect(subscriptions.projectsHistoryDetails('a', 's')).toBe(true);
  });
  it('defers thinking/tool bodies but retains prose, interactions, errors and artifacts', () => {
    const push = (type: string, data: unknown) => ({ sessionId: 's', event: { type, data } });
    const names = () => 'Read';
    expect(isDeferredHistoryPush('maker:event', push('thinking', { stage: 'delta', text: 'large' }), names)).toBe(true);
    expect(isDeferredHistoryPush('maker:event', push('text', { text: 'answer' }), names)).toBe(false);
    expect(isDeferredHistoryPush('maker:event', push('tool_use', { toolName: 'AskUserQuestion' }), names)).toBe(false);
    expect(isDeferredHistoryPush('maker:event', push('tool_result_full', { toolUseId: 't', fullText: 'error', isError: true }), names)).toBe(false);
    const error = '<tool_use_error>Permission denied</tool_use_error>';
    expect(isDeferredHistoryPush('maker:event', push('tool_result_full', { toolUseId: 't', fullText: error }), names)).toBe(true);
    expect(isDeferredHistoryPush('local-db:messages:created', { sessionId: 's', message: { role: 'tool_result', toolUseId: 't', content: error } }, names)).toBe(true);
    expect(isDeferredHistoryPush('maker:event', push('tool_result_full', { toolUseId: 't', fullText: 'cindy-media://result.png' }), names)).toBe(false);
    const start = push('tool_use', { toolUseId: 't', toolName: 'Read', input: 'x'.repeat(100000) });
    expect(isDeferredHistoryPush('maker:event', start, names)).toBe(true);
    expect(deferredToolBoundary(start)).toEqual(push('tool_use', { toolUseId: 't', toolName: 'Read', input: null }));
    expect(JSON.stringify(start).length).toBeGreaterThan(100000);
  });
});

it('sends generate_image results with images live while screenshots and the step header stay folded', () => {
  const image = withToolProcessMedia('Generated', [{ kind: 'image', url: `cindy-media://blobs/${'a'.repeat(64)}.png` }]);
  const names = (id: string) => id === 'gen' ? 'generate_image' : 'Read';
  const created = (toolUseId: string, content = image) => ({ sessionId: 's', message: { role: 'tool_result', toolUseId, content } });
  const event = (type: string, data: Record<string, unknown>) => ({ sessionId: 's', event: { type, data } });
  expect(isDeferredHistoryPush('local-db:messages:created', created('gen'), names)).toBe(false);
  expect(isDeferredHistoryPush('local-db:messages:created', created('read'), names)).toBe(true);
  expect(isDeferredHistoryPush('local-db:messages:created', created('gen', 'Generated'), names)).toBe(true);
  expect(isDeferredHistoryPush('maker:event', event('tool_result_full', { toolUseId: 'gen', fullText: image }), names)).toBe(false);
  expect(isDeferredHistoryPush('maker:event', event('tool_result_full', { toolUseId: 'read', fullText: image }), names)).toBe(true);
  expect(isDeferredHistoryPush('maker:event', event('tool_use', { toolUseId: 'gen', toolName: 'generate_image' }), names)).toBe(true);
});

it('restores raw pushes only for the disabled view and rejects its late reads/intents', () => {
  for (const peer of ['a', 'b']) {
    subscriptions.subscribe(peer, ['session:s']);
    subscriptions.prepareHistoryView(peer, 's')!.update(['work']);
  }
  const old = subscriptions.prepareHistoryView('a', 's')!;
  old.disable();
  old.update(['work']);
  old.setExpanded(['work']);
  expect(subscriptions.hasHistoryView('a', 's')).toBe(false);
  expect(subscriptions.hasHistoryView('a', 's', true)).toBe(false);
  expect(subscriptions.projectsHistoryDetails('a', 's')).toBe(false);
  expect(subscriptions.projectsHistoryDetails('b', 's')).toBe(true);
  subscriptions.prepareHistoryView('a', 's')!.update(['new']);
  old.disable();
  expect(subscriptions.projectsHistoryDetails('a', 's')).toBe(true);
});

it('keeps strict cindy_orca call_tool uses and resolved results live while deferring malformed payloads', () => {
  const pushEvent = (type: string, data: Record<string, unknown>) => ({ sessionId: 's', event: { type, data } });
  const createdRow = (message: Record<string, unknown>) => ({ sessionId: 's', message });
  const resolvedNames = new Map<string, string>();
  const lookupToolName = (id: string) => resolvedNames.get(id) ?? '';

  for (const toolName of ['mcp:cindy_orca:call_tool', 'mcp__cindy_orca__call_tool']) {
    for (const inner of ['create_worker', 'create_workers', 'send_to_worker']) {
      const id = `${toolName}:${inner}`;
      const input = { name: inner, args: { label: 'w1' } };
      resolvedNames.set(id, resolveHistoryToolName(toolName, input));

      expect(isDeferredHistoryPush('maker:event', pushEvent('tool_use', { toolUseId: id, toolName, input }), lookupToolName)).toBe(false);
      expect(isDeferredHistoryPush('local-db:messages:created', createdRow({ role: 'tool_use', toolUseId: id, content: { toolUseId: id, toolName, input } }), lookupToolName)).toBe(false);
      expect(isDeferredHistoryPush('maker:event', pushEvent('tool_use', { toolUseId: id, toolName, input: { name: inner } }), lookupToolName)).toBe(false);
      expect(isDeferredHistoryPush('local-db:messages:created', createdRow({ role: 'tool_use', toolUseId: id, content: { toolUseId: id, toolName, input: { name: inner } } }), lookupToolName)).toBe(false);

      expect(isDeferredHistoryPush('maker:event', pushEvent('tool_result', { toolUseIds: [id], summary: '{"ok":true}' }), lookupToolName)).toBe(false);
      expect(isDeferredHistoryPush('maker:event', pushEvent('tool_result_full', { toolUseId: id, fullText: '{"ok":true}' }), lookupToolName)).toBe(false);
      expect(isDeferredHistoryPush('local-db:messages:created', createdRow({ role: 'tool_result', toolUseId: id, content: '{"ok":true}' }), lookupToolName)).toBe(false);
    }
  }

  const malformedCases: Array<[string, string, unknown]> = [
    ['bad-missing', 'mcp:cindy_orca:call_tool', undefined],
    ['bad-extra', 'mcp__cindy_orca__call_tool', { name: 'create_worker', args: {}, extra: true }],
    ['bad-args', 'mcp:cindy_orca:call_tool', { name: 'send_to_worker', args: [] }],
    ['bad-inner', 'mcp:cindy_orca:call_tool', { name: 'list_workers', args: {} }],
    ['bad-server', 'mcp__other__call_tool', { name: 'create_worker', args: {} }],
  ];
  for (const [id, toolName, input] of malformedCases) {
    resolvedNames.set(id, resolveHistoryToolName(toolName, input));
    expect(isDeferredHistoryPush('maker:event', pushEvent('tool_use', { toolUseId: id, toolName, input }), lookupToolName)).toBe(true);
    expect(isDeferredHistoryPush('local-db:messages:created', createdRow({ role: 'tool_use', toolUseId: id, content: { toolUseId: id, toolName, input } }), lookupToolName)).toBe(true);
    expect(isDeferredHistoryPush('maker:event', pushEvent('tool_result', { toolUseIds: [id], summary: '{"ok":true}' }), lookupToolName)).toBe(true);
    expect(isDeferredHistoryPush('maker:event', pushEvent('tool_result_full', { toolUseId: id, fullText: '{"ok":true}' }), lookupToolName)).toBe(true);
    expect(isDeferredHistoryPush('local-db:messages:created', createdRow({ role: 'tool_result', toolUseId: id, content: '{"ok":true}' }), lookupToolName)).toBe(true);
  }
});
