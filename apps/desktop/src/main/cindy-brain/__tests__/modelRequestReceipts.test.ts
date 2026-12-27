import { describe, expect, it, vi } from 'vitest';
import { createModelRequestIdentity, MODEL_REQUEST_SOURCE, MODEL_REQUEST_USAGE, MODEL_SUBAGENT_USAGE } from '@cindy/maker-core/tool-lifecycle';
import type { GhostPipeEventPush, InstalledGhost } from '../../../shared/ghost.js';
import { captureModelResponse } from '../../maker-host/model-request-usage.js';
import { createGhostSessionTapWith } from '../ghostTaskObserversCore.js';
import { GhostSubscriptionGateway } from '../subscriptionGateway.js';

const sessionId = 'session';
const point = 'will-model-request';
const counts = { inputTokens: 10, outputTokens: 3, cacheReadTokens: 7 };

function fixture(eligible = false) {
  const receipts: { id: string; payload: GhostPipeEventPush }[] = [];
  const publish = vi.fn();
  const pause = new AbortController();
  const state = { selected: true, current: true, running: true, enabled: true, revision: 'v1', fail: false };
  const installed = (id: string) => ({
    enabled: state.enabled, dir: '/plugins/' + id, approval: { state: 'approved', revision: state.revision },
    manifest: { id, name: id, subscribe: { hooks: [point] } },
  } as InstalledGhost);
  let verdict: Record<string, unknown> = {};
  const gateway = new GhostSubscriptionGateway({
    listGhosts: () => { throw new Error('must not broadcast'); },
    findGhostForDelivery: installed,
    usageTargetSelected: sid => state.selected && sid === sessionId,
    isRunning: () => true, isRunningInstall: () => state.running, wake: vi.fn(), now: () => 1,
    ownerScope: { capture: () => 'scope', isCurrent: () => state.current, isStable: () => true },
    hookDeliveryPauseSignal: () => pause.signal,
    sendToGhost(id, payload) {
      if ('hookId' in payload) {
        gateway.handleVerdict(id, { type: 'event-verdict', hookId: payload.hookId, action: 'allow', ...verdict });
      } else {
        if (state.fail && id === 'bad') throw new Error('offline');
        receipts.push({ id, payload });
      }
    },
  });
  const listen = async (identity = createModelRequestIdentity(), pluginId = 'fold', options: {
    observeUsage?: boolean; transform?: boolean; selection?: boolean; blocking?: boolean; remote?: boolean;
  } = {}) => {
    verdict = { observeUsage: options.observeUsage ?? true,
      ...(options.transform && { action: 'transform', request: { model: 'm' } }) };
    const route = { agentKind: 'pi' as const, model: 'm', providerId: 'p',
      ...(options.remote && { agentDeviceId: 'remote' }) };
    await gateway.screenControlPoint(point, {
      sessionId, ...identity, phase: options.selection ? 'select' : 'payload', route, request: { input: 'private' },
    }, { pluginId, onFailure: options.blocking ? 'block' : 'skip-optimization' });
    return identity;
  };
  const tap = createGhostSessionTapWith({
    gateway: () => ({ publish, hasUsageTarget: gateway.hasUsageTarget.bind(gateway),
      deliverModelRequestUsage: gateway.deliverModelRequestUsage.bind(gateway) }),
    isEligible: async () => eligible ? { outcome: 'eligible' } : { outcome: 'ineligible' },
    observeTool: vi.fn(), log: { warn: vi.fn(), debug: vi.fn() },
  }, sessionId);
  return { receipts, gateway, listen, tap, publish, state, pause };
}

function linkedUsage(agent: 'codex' | 'claude-code' | 'pi', identity: ReturnType<typeof createModelRequestIdentity>) {
  const scope = { threadId: 'thread', turnId: 'turn' };
  const link = agent === 'pi' ? { [MODEL_REQUEST_USAGE]: identity }
    : { [MODEL_REQUEST_SOURCE]: agent === 'codex' ? { agent, ...scope } : { agent, messageId: 'msg' } };
  if (agent === 'codex') {
    captureModelResponse(sessionId, identity, scope)!({ type: 'response.completed',
      response: { id: 'response', usage: { input_tokens: 17, output_tokens: 3, input_tokens_details: { cached_tokens: 7 } } } });
  } else if (agent === 'claude-code') {
    captureModelResponse(sessionId, identity)!({ type: 'message_start', message: { id: 'msg' } });
  }
  return { segments: [{ ...counts, ...link }] };
}

describe('request-scoped usage receipts', () => {
  it('sends only a participating optimizer its own projected Pi counts once, before turn end', async () => {
    const { listen, tap, receipts, publish } = fixture(true);
    const identity = await listen();
    await listen(identity, 'old', { observeUsage: false });
    await listen(identity, 'remote', { remote: true });
    await listen(identity, 'router', { selection: true });
    await listen(identity, 'blocking', { blocking: true });
    const other = await listen(undefined, 'other', { transform: true });
    const usage = { segments: [identity, other, createModelRequestIdentity()].map(item => ({
      ...counts, [MODEL_REQUEST_USAGE]: item, privateText: 'secret',
    })) };
    tap.handleEvent({ type: 'status', source: 'pi', data: { isRunning: true } });
    await Promise.resolve();
    tap.handleEvent({ type: 'account_usage', source: 'pi', data: { type: 'pi/request_usage', usage } });
    const expected = (id: string, item: typeof identity) => ({
      id, payload: { type: 'event', name: 'did-model-request-usage', ts: 1, data: { sessionId,
        requests: [{ ...counts, ...item, agentRole: 'main', includedInTurnTotal: true }] } },
    });
    expect(receipts).toEqual([expected('fold', identity), expected('other', other)]);
    tap.handleEvent({ type: 'done', source: 'pi', data: { usage } });
    expect(receipts).toHaveLength(2);
    expect(publish.mock.calls.map(call => call[1])).toEqual(['did-turn-start', 'did-turn-end']);
    tap.dispose();
  });

  it.each(['codex', 'claude-code', 'pi'] as const)('keeps %s request links for filtered sessions and scheduler turns', async agent => {
    for (const kind of ['user', 'scheduler']) {
      const { listen, tap, receipts, publish } = fixture(kind === 'scheduler');
      const turnOrigin = { kind };
      tap.handleEvent({ type: 'status', source: agent, turnOrigin, data: { isRunning: true } });
      await Promise.resolve();
      const identity = await listen();
      tap.handleEvent({ type: 'done', source: agent, turnOrigin, data: { usage: linkedUsage(agent, identity) } });
      tap.dispose();
      expect(receipts).toMatchObject([{ id: 'fold', payload: { data: { sessionId, requests: [{ ...counts, ...identity }] } } }]);
      expect(publish).not.toHaveBeenCalled();
    }
  });

  it.each(['codex', 'claude-code'] as const)('settles %s usage before the other origin starts during error grace', async source => {
    for (const kind of ['user', 'scheduler']) {
      const { listen, tap, receipts, publish } = fixture(true);
      const first = { source, turnOrigin: { kind } };
      const second = { source, turnOrigin: { kind: kind === 'user' ? 'scheduler' : 'user' } };
      tap.handleEvent({ ...first, type: 'status', data: { isRunning: true } });
      await Promise.resolve();
      const failed = await listen();
      tap.handleEvent({ ...first, type: 'error', data: { isTerminal: true, usage: linkedUsage(source, failed) } });
      tap.handleEvent({ ...first, type: 'status', data: { isRunning: false } });
      expect(receipts).toHaveLength(0);
      tap.handleEvent({ ...second, type: 'status', data: { isRunning: true } });
      const next = await listen();
      tap.handleEvent({ ...second, type: 'done', data: { usage: linkedUsage(source, next) } });
      tap.dispose();
      expect(receipts).toMatchObject([failed, next].map(identity => ({
        id: 'fold', payload: { data: { requests: [{ ...identity, ...counts }] } },
      })));
      expect(publish.mock.calls.map(call => call[1])).toEqual(['did-turn-start', 'did-turn-end']);
      expect(publish.mock.calls[1][2]).toMatchObject({
        endReason: kind === 'user' ? 'error' : 'completed',
        usage: { requests: [kind === 'user' ? failed : next] },
      });
    }
  });

  it('matches background Codex children of a scheduled turn when the child has no turn origin', async () => {
    const { listen, tap, receipts, publish } = fixture();
    const turnOrigin = { kind: 'scheduler' };
    tap.handleEvent({ type: 'status', source: 'codex', turnOrigin, data: { isRunning: true } });
    const identity = await listen();
    const scope = { threadId: 'child', turnId: 'child-turn' };
    captureModelResponse(sessionId, identity, scope)!({ type: 'response.completed',
      response: { id: 'response', usage: { input_tokens: 17, output_tokens: 3, input_tokens_details: { cached_tokens: 7 } } } });
    const child = { id: 'usage', ...counts, [MODEL_REQUEST_SOURCE]: { agent: 'codex', ...scope },
      [MODEL_SUBAGENT_USAGE]: { childId: 'child', includedInTurnTotal: false } };
    tap.handleEvent({ type: 'account_usage', source: 'codex', data: {
      type: 'codex/usage_receipt', isSubagent: true, usage: { segments: [child] },
    } });
    await Promise.resolve();
    expect(receipts).toEqual([]);
    tap.handleEvent({ type: 'done', source: 'codex', turnOrigin });
    tap.dispose();
    expect(receipts).toMatchObject([{ payload: { data: { requests: [{ ...identity, agentRole: 'subagent' }] } } }]);
    expect(publish).not.toHaveBeenCalled();
  });

  it('delivers independent child usage without exposing sibling rows or raw child IDs', async () => {
    const { listen, tap, receipts, publish } = fixture();
    const identity = await listen();
    const row = { ...counts, id: 'id', [MODEL_REQUEST_USAGE]: identity,
      [MODEL_SUBAGENT_USAGE]: { childId: 'hidden-child', includedInTurnTotal: false } };
    const data = { type: 'pi/request_usage', usage: { settlementId: 'pi-subagent:x', segments: [row] } };
    tap.handleEvent({ type: 'account_usage', source: 'pi', data });
    tap.handleEvent({ type: 'account_usage', source: 'pi', data });
    await Promise.resolve();
    tap.dispose();
    expect(publish).not.toHaveBeenCalled();
    expect(receipts).toMatchObject([{ payload: { data: { requests: [{ ...identity, agentRole: 'subagent', includedInTurnTotal: false }] } } }]);
    expect(JSON.stringify(receipts)).not.toContain('hidden-child');
  });

  it.each(['selected', 'enabled', 'current', 'running', 'revision', 'drop', 'pause'] as const)(
    'checks %s again on delivery', async key => {
      const { listen, gateway, state, pause, receipts } = fixture();
      const identity = await listen();
      if (key === 'revision') state.revision = 'v2';
      else if (key === 'drop') gateway.dropGhost('fold');
      else if (key === 'pause') pause.abort();
      else state[key] = false;
      gateway.deliverModelRequestUsage(sessionId, [{ ...identity, ...counts }]);
      expect(receipts).toEqual([]);
    });

  it('rejects mismatched, ambiguous or partial usage and isolates a failed recipient', async () => {
    const { listen, gateway, state, receipts } = fixture();
    const row = { ...await listen(undefined, 'bad'), ...counts };
    await listen(row);
    state.fail = true;
    gateway.deliverModelRequestUsage('other', [row]);
    gateway.deliverModelRequestUsage(sessionId, [row, row]);
    for (const fields of [{ requestStartedAt: 0 }, { complete: false }, { inputTokens: -1 }, { requestBoundaryUnknown: true }]) {
      gateway.deliverModelRequestUsage(sessionId, [{ ...row, ...fields }]);
    }
    expect(receipts).toEqual([]);
    gateway.deliverModelRequestUsage(sessionId, [row]);
    expect(receipts.map(r => r.id)).toEqual(['fold']);
  });
});
