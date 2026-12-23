import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearAllPendingInteractionCollapse,
  getCollapsedPendingRequestIds,
  prunePendingInteractionCollapse,
  setPendingInteractionCollapsed,
  setPendingInteractionsCollapsed,
  subscribeCollapsedPendingRequestIds,
  togglePendingInteractionCollapse,
} from '@/session/pendingInteractionCollapseStore';
import type { PendingInteraction } from '@/session/types';

const askCard = (requestId: string) => ({
  request: { kind: 'ask_user_question', requestId, questions: [{ question: '还在等回答' }] },
} as unknown as PendingInteraction);

const AUTHORITATIVE = { authoritative: true } as const;
const NOT_AUTHORITATIVE = { authoritative: false } as const;

afterEach(() => {
  clearAllPendingInteractionCollapse();
});

describe('pendingInteractionCollapseStore', () => {
  it('starts async questions expanded and preserves only explicit collapse', () => {
    const card = askCard('async-visible');
    card.request.delivery = 'async';
    prunePendingInteractionCollapse('session', [card], AUTHORITATIVE);
    expect(getCollapsedPendingRequestIds('session')).toEqual([]);
    togglePendingInteractionCollapse('session', 'async-visible');
    const next = askCard('async-next');
    next.request.delivery = 'async';
    prunePendingInteractionCollapse('session', [card, next], AUTHORITATIVE);
    expect(getCollapsedPendingRequestIds('session')).toEqual(['async-visible']);
    togglePendingInteractionCollapse('session', 'async-visible');
    prunePendingInteractionCollapse('session', [card, next], AUTHORITATIVE);
    expect(getCollapsedPendingRequestIds('session')).toEqual([]);
  });
  it('keeps the collapse intent across page unmount and remount', () => {
    togglePendingInteractionCollapse('session-1', 'ask-1');
    expect(getCollapsedPendingRequestIds('session-1')).toEqual(['ask-1']);

    prunePendingInteractionCollapse('session-1', [askCard('ask-1')], AUTHORITATIVE);
    expect(getCollapsedPendingRequestIds('session-1')).toEqual(['ask-1']);
  });

  it('drops the intent once an authoritative snapshot says the request is gone', () => {
    togglePendingInteractionCollapse('session-1', 'ask-1');

    prunePendingInteractionCollapse('session-1', [], NOT_AUTHORITATIVE);
    expect(getCollapsedPendingRequestIds('session-1')).toEqual(['ask-1']);

    prunePendingInteractionCollapse('session-1', [], AUTHORITATIVE);
    expect(getCollapsedPendingRequestIds('session-1')).toEqual([]);
    expect(getCollapsedPendingRequestIds('session-1')).toBe(getCollapsedPendingRequestIds('session-2'));
  });

  it('isolates sessions so switching tasks never leaks the intent', () => {
    togglePendingInteractionCollapse('session-1', 'ask-1');
    expect(getCollapsedPendingRequestIds('session-2')).toEqual([]);

    togglePendingInteractionCollapse('session-2', 'perm-2');
    expect(getCollapsedPendingRequestIds('session-1')).toEqual(['ask-1']);
    expect(getCollapsedPendingRequestIds('session-2')).toEqual(['perm-2']);

    prunePendingInteractionCollapse('session-1', [], AUTHORITATIVE);
    expect(getCollapsedPendingRequestIds('session-1')).toEqual([]);
    expect(getCollapsedPendingRequestIds('session-2')).toEqual(['perm-2']);
  });

  it('toggles back and notifies subscribers only on real changes', () => {
    let notifications = 0;
    const unsubscribe = subscribeCollapsedPendingRequestIds(() => { notifications += 1; });
    try {
      togglePendingInteractionCollapse('session-1', 'ask-1');
      expect(notifications).toBe(1);
      togglePendingInteractionCollapse('session-1', 'ask-1');
      expect(getCollapsedPendingRequestIds('session-1')).toEqual([]);
      expect(notifications).toBe(2);

      prunePendingInteractionCollapse('session-1', [], AUTHORITATIVE);
      expect(notifications).toBe(2);
      togglePendingInteractionCollapse('session-1', 'ask-1');
      expect(notifications).toBe(3);
      prunePendingInteractionCollapse('session-1', [askCard('ask-1')], AUTHORITATIVE);
      expect(notifications).toBe(3);
    } finally {
      unsubscribe();
    }
  });

  it('sets collapse state idempotently without toggling back on repeated calls', () => {
    let notifications = 0;
    const unsubscribe = subscribeCollapsedPendingRequestIds(() => { notifications += 1; });
    try {
      setPendingInteractionCollapsed('session-1', 'ask-1', true);
      setPendingInteractionCollapsed('session-1', 'ask-1', true);
      expect(getCollapsedPendingRequestIds('session-1')).toEqual(['ask-1']);
      expect(notifications).toBe(1);

      setPendingInteractionCollapsed('session-1', 'ask-1', false);
      setPendingInteractionCollapsed('session-1', 'ask-1', false);
      expect(getCollapsedPendingRequestIds('session-1')).toEqual([]);
      expect(notifications).toBe(2);

      setPendingInteractionsCollapsed('session-1', ['ask-1', 'ask-2'], true);
      expect(getCollapsedPendingRequestIds('session-1')).toEqual(['ask-1', 'ask-2']);
      setPendingInteractionsCollapsed('session-1', ['ask-1', 'ask-2'], false);
      expect(getCollapsedPendingRequestIds('session-1')).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  it('bounds the number of tracked sessions', () => {
    for (let i = 0; i < 40; i++) togglePendingInteractionCollapse(`session-${i}`, `ask-${i}`);
    expect(getCollapsedPendingRequestIds('session-0')).toEqual([]);
    expect(getCollapsedPendingRequestIds('session-39')).toEqual(['ask-39']);
  });

  it('is owned by the store, not by session page component state', () => {
    const sessionScreenSource = readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');

    const tree = ts.createSourceFile('session.tsx', sessionScreenSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let read: ts.Expression | undefined, prune: ts.Expression | undefined;
    function visit(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && node.name.getText(tree) === 'collapsedPendingRequestIds') read = node.initializer;
      if (ts.isCallExpression(node) && node.expression.getText(tree) === 'prunePendingInteractionCollapse') prune = node;
      ts.forEachChild(node, visit);
    }
    visit(tree);
    if (!read || !prune) throw new Error('Missing production collapse store consumers');
    const readPage = new Function('useCollapsedPendingRequestIds', 'sessionId', `return (${read.getText(tree)});`);
    const prunePage = new Function('prunePendingInteractionCollapse', 'sessionId', 'pending', 'pendingInteractionsAuthoritative', `${prune.getText(tree)};`);
    togglePendingInteractionCollapse('session-1', 'ask-1');
    expect(readPage(getCollapsedPendingRequestIds, 'session-1')).toEqual(['ask-1']);
    prunePage(prunePendingInteractionCollapse, 'session-1', [], false);
    expect(readPage(getCollapsedPendingRequestIds, 'session-1')).toEqual(['ask-1']);
    prunePage(prunePendingInteractionCollapse, 'session-1', [], true);
    expect(readPage(getCollapsedPendingRequestIds, 'session-1')).toEqual([]);
  });
});
