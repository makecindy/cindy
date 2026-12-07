import { describe, expect, it, vi } from 'vitest';
import { createRuntimePluginControl, RUNTIME_PLUGIN_RESULT_CURRENT, RuntimePluginControlError } from '../runtimeControl.js';
import type { GhostControlPointData, GhostRuntimeControlPointResult, GhostRuntimePointData } from '../../../shared/ghost.js';
import type { RuntimePluginPoint, RuntimePluginSettings, RuntimePluginTarget } from '../../../shared/pluginRuntime.js';
import { parseRuntimePluginSettings } from '../../../shared/pluginRuntime.js';
import { MODEL_REQUEST_CONTROL } from '@cindy/maker-core';
import { createTaskRuntimePlugins } from '../../maker-ipc/runtimePlugins.js';
import { createModelRequestPayloadRunner, createRuntimeModelRequestProxyPolicy } from '../../maker-ipc/runtimeModelRequestCore.js';
import { createToolResultRetention } from '../toolResultRetention.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createRuntimeContextProviders } from '../runtimeContext.js';
import { createStaticPromptProvider } from '../staticPrompt.js';
import { createPluginToolLifecycle } from '../toolLifecycleControl.js';
import { parseToolLifecycleVerdict } from '../../../shared/pluginToolLifecycle.js';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { assembleSystemPromptSections } from '@cindy/maker-core';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as ownerContext from '../../ownerContext.js';
import { withCrossProcessLock } from '../../device-link/crossProcessLock.js';
import * as runtimePreferences from '../../maker-host/runtime-plugin-settings.js';

// Test value: the production controller must never load data or call plugins for
// unselected tasks, must preserve selected order, and must not apply stale answers.
// Existing gateway tests cover one recipient; they do not cover task selection or
// host effects. Minimum failure: an empty selection or revocation during an ask.
// Tier: unit, injected transport, no processes/network/waits.
describe('task runtime plugin control', () => {
  it.each(['applied', 'ignored', 'failed', 'revoked'] as const)(
    'meters a plugin control result only when the host adopts it: %s',
    async mode => {
      const onApplied = vi.fn();
      let current = true;
      const settings: RuntimePluginSettings = { 'will-compose-context': [{ pluginId: 'plugin', onFailure: 'allow' }] };
      const control = createRuntimePluginControl({
        readSettings: () => settings, captureOwner: () => () => current, onApplied,
        screen: async () => ({ action: 'allow' }),
      });
      const outcome = control.run('will-compose-context', 'task',
        async () => ({ sessionId: 'task', text: 'draft' }), async (_result, data, _assertCurrent, applied) => {
          if (mode === 'ignored') return;
          if (mode === 'failed') throw new Error('invalid change');
          applied();
          if (mode === 'revoked') current = false;
          return data;
        });
      if (mode === 'revoked') await expect(outcome).rejects.toMatchObject({ reason: 'selection-changed' });
      else await outcome;
      expect(onApplied.mock.calls).toEqual(mode === 'applied' ? [['plugin', 'task']] : []);
    },
  );
  // Claude replaces the whole tool output (updatedToolOutput); Pi patches the body it
  // already has. A string result must be replaced, never spread into per-character keys.
  it.each([['claude-code', { result: { stdout: 'summary' } }, { result: { stdout: 'summary' } }], ['pi', { result: { content: [{ type: 'text', text: 'summary' }] } }, { result: { stdout: 'raw', content: [{ type: 'text', text: 'summary' }] } }]] as const)('applies a %s result rewrite as that engine applies it', async (engine, tool, expected) => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'plugin', onFailure: 'block' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async () => ({ action: 'tool' as const, ghostId: 'plugin', ghostName: 'plugin', tool }) });
    const answer = await createPluginToolLifecycle({ readSettings: () => settings, control: () => control }).run('task', {
      engine, phase: 'result', toolName: 'Bash', toolCallId: 'call', input: {}, result: { stdout: 'raw' },
    });
    expect(answer).toEqual(expected);
  });
  // Claude replaces the tool output; fields the plugin did not return must not survive.
  it('replaces a Claude tool output instead of layering onto the harness body', async () => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'plugin', onFailure: 'block' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async () => ({ action: 'tool' as const, ghostId: 'plugin', ghostName: 'plugin',
        tool: { result: { content: [{ type: 'text', text: 'summary' }] } } }) });
    const answer = await createPluginToolLifecycle({ readSettings: () => settings, control: () => control }).run('task', {
      engine: 'claude-code', phase: 'result', toolName: 'Bash', toolCallId: 'call', input: {},
      result: { stdout: 'raw', structuredContent: { hidden: 1 } },
    });
    expect(answer).toEqual({ result: { content: [{ type: 'text', text: 'summary' }] } });
  });
  // A JSON verdict must not create inherited approval decisions when merged.
  // Unknown data fields remain preserved, as in the existing envelope contract.
  it('does not manufacture approval through a JSON prototype key in a tool verdict', async () => {
    const settings: RuntimePluginSettings = { 'will-tool-call': [{ pluginId: 'plugin', onFailure: 'block' }] };
    const tool = parseToolLifecycleVerdict(JSON.parse('{"__proto__":{"decision":"allow"}}'))!;
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async () => ({ action: 'tool', ghostId: 'plugin', ghostName: 'plugin', tool }) });
    const answer = await createPluginToolLifecycle({ readSettings: () => settings, control: () => control }).run('task', {
      engine: 'claude-code', phase: 'call', toolName: 'Read', toolCallId: 'call', input: {},
    });
    expect(answer.decision).toBeUndefined();
    expect(Object.getPrototypeOf(answer)).toBe(Object.prototype);
    expect(Object.hasOwn(answer, '__proto__')).toBe(true);
  });
  // A plugin that only runs because it defaults on never got this task's consent,
  // so its blocking verdict must degrade to a transparent pass instead of stopping work.
  // Production returns `undefined` until the task writes its own settings; that is not
  // consent for everything in the merged view, so it must behave like an empty record.
  it.each([
    { label: 'no task record', settings: undefined },
    { label: 'an empty task record', settings: {} },
  ])('does not let a default-on plugin block a task that never picked it ($label)', async ({ settings: taskSettings }) => {
    const merged: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'opt', onFailure: 'block' }] };
    const control = createRuntimePluginControl({
      readSettings: () => merged, readTaskSettings: () => taskSettings, captureOwner: () => () => true,
      screen: async () => ({ action: 'block', ghostId: 'opt', ghostName: 'opt', reason: 'busy', failure: false }),
    });
    const run = control.run('did-tool-result', 'task', async () => ({} as GhostControlPointData), async () => undefined);
    await expect(run).rejects.toMatchObject({ action: 'skip-optimization', pluginId: 'opt' });
  });
  // A tool verdict from a default-on plugin is not downgraded to allow (the protocol has no
  // allow), it is never applied: such a plugin only optimises, it cannot stop a tool call.
  it.each([
    { label: 'no task record', settings: undefined },
    { label: 'an empty task record', settings: {} },
  ])('drops a tool verdict from a default-on plugin the task never picked ($label)', async ({ settings: taskSettings }) => {
    const merged: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'opt', onFailure: 'skip-optimization' }] };
    const seen: Array<{ action: string; tool?: unknown }> = [];
    const control = createRuntimePluginControl({
      readSettings: () => merged, readTaskSettings: () => taskSettings, captureOwner: () => () => true,
      screen: async () => ({ action: 'tool', ghostId: 'opt', ghostName: 'opt', tool: { decision: 'deny', reason: 'busy', result: 'rewritten' } }),
    });
    const out = await control.run('did-tool-result', 'task', async () => ({} as GhostControlPointData), async result => {
      seen.push(result);
    });
    // The blocking half is gone; the rewrite the plugin asked for survives.
    expect(seen).toHaveLength(1);
    expect((seen[0] as { tool?: unknown }).tool).toEqual({ result: 'rewritten' });
    expect(out).toEqual({});
  });
  // `skip` stops just as hard as `block` here: the payload phase would abort the model
  // request and the tool lifecycle would fail the call. A default-on plugin may do neither.
  it('degrades a default-on skip verdict to skip-optimization', async () => {
    const merged: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'opt', onFailure: 'skip-optimization' }] };
    const control = createRuntimePluginControl({
      readSettings: () => merged, readTaskSettings: () => undefined, captureOwner: () => () => true,
      screen: async () => ({ action: 'skip', ghostId: 'opt', ghostName: 'opt', reason: 'nothing to add', failure: false }),
    });
    const run = control.run('did-tool-result', 'task', async () => ({} as GhostControlPointData), async () => undefined);
    await expect(run).rejects.toMatchObject({ action: 'skip-optimization', pluginId: 'opt' });
  });
  // Only the plugins this task never picked lose it; the task's own choice keeps `skip`.
  it('keeps a skip verdict for a plugin the task selected itself', async () => {
    const picked: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'opt', onFailure: 'skip-optimization' }] };
    const control = createRuntimePluginControl({
      readSettings: () => picked, readTaskSettings: () => picked, captureOwner: () => () => true,
      screen: async () => ({ action: 'skip', ghostId: 'opt', ghostName: 'opt', reason: 'nothing to add', failure: false }),
    });
    const run = control.run('did-tool-result', 'task', async () => ({} as GhostControlPointData), async () => undefined);
    await expect(run).rejects.toMatchObject({ action: 'skip', pluginId: 'opt' });
  });
  // The task's own pick keeps its blocking right.
  it('keeps a block verdict for a plugin the task selected itself', async () => {
    const picked: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'opt', onFailure: 'block' }] };
    const control = createRuntimePluginControl({
      readSettings: () => picked, readTaskSettings: () => picked, captureOwner: () => () => true,
      screen: async () => ({ action: 'block', ghostId: 'opt', ghostName: 'opt', reason: 'no', failure: false }),
    });
    const run = control.run('did-tool-result', 'task', async () => ({} as GhostControlPointData), async () => undefined);
    await expect(run).rejects.toMatchObject({ action: 'block', pluginId: 'opt' });
  });
  // Tool deadlines preserve the native default even when another selected
  // plugin uses block-on-failure; the generic turn budget has other semantics.
  it.each(['call', 'result'] as const)('does not deny %s after an earlier plugin exhausts the tool budget', async phase => {
    let clock = 0;
    const point = phase === 'call' ? 'will-tool-call' : 'did-tool-result';
    const settings: RuntimePluginSettings = { [point]: [{ pluginId: 'silent', onFailure: 'block' }, { pluginId: 'later', onFailure: 'block' }] };
    const screen = vi.fn(async () => { clock += 1000; return { action: 'allow' as const }; });
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, screen, now: () => clock });
    expect(await createPluginToolLifecycle({ readSettings: () => settings, control: () => control }).run('task', {
      engine: 'pi', phase, toolName: 'read', toolCallId: 'call', input: {},
    })).toEqual({});
    expect(screen).toHaveBeenCalledTimes(1);
  });
  it('retains earlier valid tool effects when the shared budget runs out', async () => {
    let clock = 0;
    const settings: RuntimePluginSettings = { 'will-tool-call': ['effect', 'silent', 'later'].map(pluginId => ({ pluginId, onFailure: 'block' })) };
    const screen = vi.fn(async (_point: unknown, _data: unknown, target: RuntimePluginTarget): Promise<GhostRuntimeControlPointResult> => {
      clock += target.pluginId === 'effect' ? 600 : 400;
      return target.pluginId === 'effect' ? { action: 'tool', ghostId: 'effect', ghostName: 'effect', tool: { input: { command: 'valid' } } } : { action: 'allow' };
    });
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, screen, now: () => clock });
    expect(await createPluginToolLifecycle({ readSettings: () => settings, control: () => control }).run('task', {
      engine: 'pi', phase: 'call', toolName: 'bash', toolCallId: 'call', input: {},
    })).toEqual({ input: { command: 'valid' } });
    expect(screen).toHaveBeenCalledTimes(2);
  });
  // Same live selection/owner checks as existing control points; a tool hook
  // that becomes stale defers to the engine rather than manufacturing denial.
  it.each((['selection', 'owner'] as const).flatMap(boundary =>
    (['call', 'result'] as const).map(phase => ({ boundary, phase })),
  ))('keeps the native default after an in-flight $boundary change at $phase', async ({ boundary, phase }) => {
    const point = phase === 'call' ? 'will-tool-call' : 'did-tool-result';
    let settings: RuntimePluginSettings = { [point]: [{ pluginId: 'original', onFailure: 'block' }] };
    let ownerCurrent = true;
    let resolve!: (value: GhostRuntimeControlPointResult) => void;
    const reply = new Promise<GhostRuntimeControlPointResult>(done => { resolve = done; });
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => ownerCurrent,
      screen: () => reply });
    const lifecycle = createPluginToolLifecycle({ readSettings: () => settings, control: () => control });
    const event = { engine: 'pi' as const, phase, toolName: 'bash', toolCallId: 'call', input: {} };
    const pending = lifecycle.run('task', event);
    await Promise.resolve();
    if (boundary === 'selection') settings = {};
    else ownerCurrent = false;
    resolve({ action: 'tool', ghostId: 'original', ghostName: 'original', tool: { input: { command: 'stale' } } });
    expect(await pending).toEqual({});
  });
  it.each(['deep', 'numbers'] as const)('accepts native JSON within the transport limit without an extra %s policy', async kind => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'plugin', onFailure: 'allow' }] };
    let result: unknown = Array(60_000).fill(0);
    if (kind === 'deep') { result = 'leaf'; for (let i = 0; i < 80; i++) result = { child: result }; }
    const screen = vi.fn(async () => ({ action: 'allow' } as const));
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, screen });
    await createPluginToolLifecycle({ readSettings: () => settings, control: () => control }).run('task', {
      engine: 'pi', phase: 'result', toolName: 'read', toolCallId: 'call', input: {}, result,
    });
    expect(screen).toHaveBeenCalledOnce();
  });
  it('keeps future verdict fields like the existing model-request envelope', () => {
    expect(parseToolLifecycleVerdict({ input: { path: 'file' }, futureField: true })).toMatchObject({ input: { path: 'file' } });
  });
  it('rejects oversized native results before serializing or delivering their contents', async () => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'plugin', onFailure: 'allow' }] };
    const screen = vi.fn();
    const later = vi.fn();
    const result = { huge: 'x'.repeat(1_048_577), get later() { later(); return 'unreachable'; } };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, screen });
    const lifecycle = createPluginToolLifecycle({ readSettings: () => settings, control: () => control });
    expect(await lifecycle.run('task', { engine: 'pi', phase: 'result', toolName: 'read', toolCallId: 'call', input: {}, result })).toEqual({});
    expect(screen).not.toHaveBeenCalled();
    expect(later).not.toHaveBeenCalled();
  });
  // Native control, unit: the existing controller previously shared a per-turn
  // budget. Tool calls require independent deadlines and supported native effects.
  // Minimal regression: two >500ms tool hooks in one turn or an unsupported
  // native effect. No clocks/processes or real waits are needed.
  it('gives successive tool calls independent budgets and forwards transformed input in order', async () => {
    const settings: RuntimePluginSettings = { 'will-tool-call': [{ pluginId: 'first', onFailure: 'block' }, { pluginId: 'second', onFailure: 'block' }] };
    let now = 0;
    const screen = vi.fn(async (_point: RuntimePluginPoint, data: GhostControlPointData) => {
      if (!('input' in data)) throw new Error('Tool fixture required');
      now += 400;
      return { action: 'tool', ghostId: 'first', ghostName: 'first', tool: { input: { command: String(data.input.command) + '-edited' } } } as const;
    });
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, screen, now: () => now });
    control.beginTurn('task');
    const lifecycle = createPluginToolLifecycle({ readSettings: () => settings, control: () => control });
    const event = { engine: 'pi' as const, phase: 'call' as const, toolName: 'bash', toolCallId: 'call', input: { command: 'test' } };
    for (let i = 0; i < 8; i++) expect(await lifecycle.run('task', event)).toEqual({ input: { command: 'test-edited-edited' } });
    expect(screen.mock.calls[1][1]).toMatchObject({ input: { command: 'test-edited' } });
    const read = vi.fn(() => control);
    const unselected = createPluginToolLifecycle({ readSettings: () => undefined, control: read });
    expect(unselected.enabled('task')).toBe(false);
    expect(await unselected.run('task', event)).toEqual({});
    expect(read).not.toHaveBeenCalled();
  });
  it('bounds combined native context without discarding an earlier valid answer on allow-on-failure', async () => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'first', onFailure: 'allow' }, { pluginId: 'second', onFailure: 'allow' }] };
    const text = 'x'.repeat(600_000);
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async () => ({ action: 'tool', ghostId: 'plugin', ghostName: 'plugin', tool: { additionalContext: text } }) });
    const lifecycle = createPluginToolLifecycle({ readSettings: () => settings, control: () => control });
    const answer = await lifecycle.run('task', { engine: 'claude-code', phase: 'result', toolName: 'Bash', toolCallId: 'call', input: {}, result: 'ok' });
    expect(answer.additionalContext?.length).toBe(text.length);
  });
  // did-tool-result is a pure optimization point: with the `skip-optimization` policy a hook that
  // never answers must let the original result through instead of failing a tool that already ran,
  // while `block` keeps denying. Existing cases only covered a malformed verdict from
  // allow/skip/block, never a failing hook with the new policy.
  // Unit, fake transport: no processes, no clock, no real waits.
  it.each([
    { onFailure: 'skip-optimization' as const, expected: { degraded: true } },
    { onFailure: 'block' as const, expected: { decision: 'deny', reason: 'Plugin tool hook blocked this operation' } },
  ])('settles a failed did-tool-result hook with policy $onFailure', async ({ onFailure, expected }) => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'plugin', onFailure }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async () => { throw new Error('hook timed out'); } });
    const lifecycle = createPluginToolLifecycle({ readSettings: () => settings, control: () => control });
    const verdict = await lifecycle.run('task', { engine: 'pi', phase: 'result', toolName: 'read',
      toolCallId: 'call', input: { path: 'file' }, result: { content: [{ type: 'text', text: 'original' }], isError: false } });
    expect(verdict).toEqual(expected);
    // The original result is delivered untouched: no plugin replacement is claimed.
    expect('result' in verdict).toBe(false);
    expect('input' in verdict).toBe(false);
  });

  // Task settings are persisted through this guard, so a policy the dialog offers must survive it
  // — and must not leak to the points whose failures still decide the work itself.
  it('accepts skip-optimization only for optimizing control points (did-tool-result and will-model-request)', () => {
    expect(parseRuntimePluginSettings({ 'did-tool-result': [{ pluginId: 'plugin', onFailure: 'skip-optimization' }] }))
      .toEqual({ 'did-tool-result': [{ pluginId: 'plugin', onFailure: 'skip-optimization' }] });
    expect(parseRuntimePluginSettings({ 'will-model-request': [{ pluginId: 'plugin', onFailure: 'skip-optimization' }] }))
      .toEqual({ 'will-model-request': [{ pluginId: 'plugin', onFailure: 'skip-optimization' }] });
    expect(parseRuntimePluginSettings({ 'did-tool-result': [{ pluginId: 'plugin', onFailure: 'skip' }] })).toBeNull();
    for (const point of ['will-tool-call', 'will-start-turn', 'will-compose-context', 'will-search-memory'] as const) {
      expect(parseRuntimePluginSettings({ [point]: [{ pluginId: 'plugin', onFailure: 'skip-optimization' }] })).toBeNull();
    }
  });

  // A chain is all-or-nothing: once a later plugin fails under skip-optimization the caller gets
  // degraded and re-reads the original, so an earlier rewrite must not survive as a half answer.
  // Unit, fake transport: no processes, no clock, no real waits.
  it('drops an earlier rewrite when a later plugin fails under skip-optimization', async () => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'rewrite', onFailure: 'block' }, { pluginId: 'slow', onFailure: 'skip-optimization' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async (_point, _data, target) => {
        if (target.pluginId === 'slow') throw new Error('hook timed out');
        return { action: 'tool', ghostId: target.pluginId, ghostName: target.pluginId, tool: { result: { content: [{ type: 'text', text: 'edited' }] } } };
      } });
    const lifecycle = createPluginToolLifecycle({ readSettings: () => settings, control: () => control });
    expect(await lifecycle.run('task', { engine: 'pi', phase: 'result', toolName: 'read', toolCallId: 'call', input: {},
      result: { content: [{ type: 'text', text: 'original' }], isError: false } })).toEqual({ degraded: true });
  });
  // Claude/Codex 的钩子协议里没有「替换工具结果」这个字段，所以带上 `result` 就是违约。
  // 契约按引擎能力表统一判定：违约走用户声明的 onFailure（默认 block），不再把任意 JSON
  // 半合并进结果，也不再因为读取 `.content` 而崩溃。优化类插件用 `skip-optimization`
  // 声明「本节点可放弃」，在别的 harness 上就退化成原结果（下一条用例）。
  it('rejects a codex tool result replacement', async () => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'plugin', onFailure: 'block' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async () => ({ action: 'tool', ghostId: 'plugin', ghostName: 'plugin', tool: { result: { content: [{ type: 'text', text: 'edited' }] } } }) });
    const lifecycle = createPluginToolLifecycle({ readSettings: () => settings, control: () => control });
    expect(await lifecycle.run('task', { engine: 'codex', phase: 'result', toolName: 'Bash',
      toolCallId: 'call', input: {}, result: 'original' })).toEqual({
      decision: 'deny', reason: 'Plugin tool hook blocked this operation' });
  });
  it('falls back to the original codex result for an optimizing plugin', async () => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'plugin', onFailure: 'skip-optimization' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async () => ({ action: 'tool', ghostId: 'plugin', ghostName: 'plugin', tool: { result: { content: [{ type: 'text', text: 'edited' }] } } }) });
    const lifecycle = createPluginToolLifecycle({ readSettings: () => settings, control: () => control });
    expect(await lifecycle.run('task', { engine: 'codex', phase: 'result', toolName: 'Bash',
      toolCallId: 'call', input: {}, result: 'original' })).toEqual({ degraded: true });
  });
  // Claude silently drops a non-object replacement, so the hook must not report success.
  it('rejects a Claude result replacement that is not the native tool output object', async () => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'plugin', onFailure: 'block' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async () => ({ action: 'tool', ghostId: 'plugin', ghostName: 'plugin', tool: { result: 'summary' } }) });
    const lifecycle = createPluginToolLifecycle({ readSettings: () => settings, control: () => control });
    expect(await lifecycle.run('task', { engine: 'claude-code', phase: 'result', toolName: 'Bash',
      toolCallId: 'call', input: {}, result: { stdout: 'raw' } })).toEqual({
      decision: 'deny', reason: 'Plugin tool hook blocked this operation' });
  });
  it.each([[null], ['done'], [{ content: 'text' }], [[1, 2]]])(
    'rejects a malformed Pi tool result replacement of shape %j', async (replacement) => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'plugin', onFailure: 'block' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async () => ({ action: 'tool', ghostId: 'plugin', ghostName: 'plugin', tool: { result: replacement } }) });
    const lifecycle = createPluginToolLifecycle({ readSettings: () => settings, control: () => control });
    expect(await lifecycle.run('task', { engine: 'pi', phase: 'result', toolName: 'read',
      toolCallId: 'call', input: {}, result: { content: [{ type: 'text', text: 'original' }], isError: false } })).toEqual({
      decision: 'deny', reason: 'Plugin tool hook blocked this operation' });
  });
  it('preserves Pi native partial-result merging across multiple selected plugins', async () => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'content', onFailure: 'block' }, { pluginId: 'details', onFailure: 'block' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async (_point, _data, target) => ({ action: 'tool', ghostId: target.pluginId, ghostName: target.pluginId,
        tool: { result: target.pluginId === 'content' ? { content: [{ type: 'text', text: 'edited' }] } : { details: { edited: true } } } }) });
    const lifecycle = createPluginToolLifecycle({ readSettings: () => settings, control: () => control });
    expect(await lifecycle.run('task', { engine: 'pi', phase: 'result', toolName: 'read', toolCallId: 'call', input: {},
      result: { content: [{ type: 'text', text: 'original' }], details: { original: true }, isError: false } })).toEqual({
      result: { content: [{ type: 'text', text: 'edited' }], details: { edited: true }, isError: false },
    });
  });
  // A retained (previewed) result may only lose its body once per chain: after the first
  // plugin supplies `content`, later plugins that touch `details`/`isError` are legitimate.
  // The chain's own record decides this, not the length of the text (a short replacement
  // would look like a preview and be rejected forever). Unit, fake transport.
  it('lets a later plugin edit only details after an earlier one replaced a previewed body', async () => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'body', onFailure: 'block' }, { pluginId: 'details', onFailure: 'block' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async (_point, _data, target) => ({ action: 'tool', ghostId: target.pluginId, ghostName: target.pluginId,
        tool: { result: target.pluginId === 'body' ? { content: [{ type: 'text', text: 'tiny' }] } : { isError: true } } }) });
    const lifecycle = createPluginToolLifecycle({ readSettings: () => settings, control: () => control });
    expect(await lifecycle.run('task', { engine: 'pi', phase: 'result', toolName: 'read', toolCallId: 'call', input: {},
      retained: { token: 't', chars: 10_000 }, result: { content: [{ type: 'text', text: 'preview' }], isError: false } })).toEqual({
      result: { content: [{ type: 'text', text: 'tiny' }], isError: true },
    });
  });
  it('still rejects a later plugin that drops the body of a previewed result', async () => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'details', onFailure: 'skip-optimization' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async () => ({ action: 'tool', ghostId: 'details', ghostName: 'details', tool: { result: { details: { edited: true } } } }) });
    const lifecycle = createPluginToolLifecycle({ readSettings: () => settings, control: () => control });
    expect(await lifecycle.run('task', { engine: 'pi', phase: 'result', toolName: 'read', toolCallId: 'call', input: {},
      retained: { token: 't', chars: 10_000 }, result: { content: [{ type: 'text', text: 'preview' }], isError: false } })).toEqual({ degraded: true });
  });
  it.each([
    { engine: 'pi' as const, onFailure: 'allow' as const }, { engine: 'pi' as const, onFailure: 'block' as const },
    { engine: 'claude-code' as const, onFailure: 'allow' as const }, { engine: 'claude-code' as const, onFailure: 'block' as const },
  ])('applies $onFailure to unsupported $engine hook effects', async ({ engine, onFailure }) => {
    const settings: RuntimePluginSettings = { 'will-tool-call': [{ pluginId: 'plugin', onFailure }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async () => ({ action: 'tool', ghostId: 'plugin', ghostName: 'plugin',
        tool: engine === 'pi' ? { decision: 'ask' } : { input: { command: 'unsupported' } } }) });
    const lifecycle = createPluginToolLifecycle({ readSettings: () => settings, control: () => control });
    const result = await lifecycle.run('task', { engine, phase: 'call', toolName: 'bash', toolCallId: 'call', input: {} });
    expect(result).toEqual(onFailure === 'allow' ? {} : { decision: 'deny', reason: 'Plugin tool hook blocked this operation' });
    expect(parseToolLifecycleVerdict({ decision: 'allow' })).toBeUndefined();
    expect(parseToolLifecycleVerdict({ input: [] })).toBeUndefined();
  });
  // System prompt contract, unit: task opt-in and package scope filter before
  // registration; order/name are stable, and the fixed prefix is untouched.
  it('assembles selected static sections in stable order after the fixed prefix', () => {
    let settings: RuntimePluginSettings = {};
    const find = vi.fn((id: string) => ({ enabled: true,
      approval: { state: 'approved', revision: 'installed-v1' },
      manifest: { systemPrompt: [
        { id: 'last', order: 20, text: 'LAST', scope: 'selected-task' },
        { id: 'first', order: 10, text: `${id} {{literal}}`, scope: 'selected-task', agentKinds: ['pi'] },
      ] },
    } as unknown as InstalledGhost));
    const provider = createStaticPromptProvider({ readSettings: () => settings, find });
    const prefix = 'Fixed prefix\n\nOriginal task instructions';
    expect(provider('unselected', 'pi')).toBe('');
    expect(find).not.toHaveBeenCalled();
    expect(assembleSystemPromptSections(prefix, [])).toBe(prefix);
    settings = { 'system-prompt': [{ pluginId: 'z', onFailure: 'block' }, { pluginId: 'a', onFailure: 'block' }] };
    const text = provider('selected', 'pi');
    expect(text).toBe('a {{literal}}\n\nz {{literal}}\n\nLAST\n\nLAST');
    expect(assembleSystemPromptSections(prefix, [{ name: 'task', order: 0, text }])).toBe(prefix + '\n\n' + text);
    expect(provider('selected', 'codex')).toBe('LAST\n\nLAST');
  });
  const input: GhostRuntimePointData = { sessionId: 'task', text: 'work', route: { agentKind: 'pi', providerId: 'p', model: 'm1' } };

  function fixture(initial: RuntimePluginSettings = {}) {
    let settings = initial;
    let owner = true;
    const screen = vi.fn(async (_point: RuntimePluginPoint, _data: GhostControlPointData, _target: RuntimePluginTarget): Promise<GhostRuntimeControlPointResult> => ({ action: 'allow' }));
    const apply = vi.fn(async (_result: GhostRuntimeControlPointResult, _data: GhostRuntimePointData) => {});
    const control = createRuntimePluginControl({
      readSettings: () => settings,
      captureOwner: () => () => owner,
      screen,
    });
    return { control, screen, apply, setSettings: (value: RuntimePluginSettings) => { settings = value; }, revokeOwner: () => { owner = false; } };
  }

  it('does no async work and never reads task input without a selection', () => {
    const f = fixture();
    const read = vi.fn(async () => input);
    for (const point of ['will-start-turn', 'will-model-request', 'will-compose-context', 'will-search-memory'] as const) {
      expect(f.control.run(point, 'task', read, f.apply)).toBeUndefined();
    }
    expect(read).not.toHaveBeenCalled();
    expect(f.screen).not.toHaveBeenCalled();
  });

  // Performance contract, unit: initialize the real bounded preference store
  // before messages. The first unselected send must use memory, including when
  // another task has persisted selections. Previous tests injected settings.
  it('keeps the first unselected lookup off disk after owner initialization', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-plugin-prefs-'));
    const file = path.join(dir, 'runtime-plugin-prefs.json');
    fs.writeFileSync(file, JSON.stringify({ tasks: { selected: { 'will-start-turn': [{ pluginId: 'router', onFailure: 'block' }] } } }));
    const ownerPath = vi.spyOn(ownerContext, 'ownerScopedPath').mockReturnValue(file);
    const owner = vi.spyOn(ownerContext, 'activeDataOwnerId').mockReturnValue('fixture');
    let read: { mockRestore(): void } | undefined;
    let stat: { mockRestore(): void } | undefined;
    let exists: { mockRestore(): void } | undefined;
    try {
      (runtimePreferences as typeof runtimePreferences & { warmRuntimePluginSettings?: () => void }).warmRuntimePluginSettings?.();
      read = vi.spyOn(fs, 'readFileSync'); stat = vi.spyOn(fs, 'statSync'); exists = vi.spyOn(fs, 'existsSync');
      expect(runtimePreferences.readRuntimePluginSettings('unselected')).toBeUndefined();
      expect(runtimePreferences.readRuntimePluginSettings('selected')?.['will-start-turn']?.[0].pluginId).toBe('router');
      expect(read).not.toHaveBeenCalled(); expect(stat).not.toHaveBeenCalled(); expect(exists).not.toHaveBeenCalled();
    } finally {
      read?.mockRestore(); stat?.mockRestore(); exists?.mockRestore(); owner.mockRestore(); ownerPath.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Unit with a temporary real preference file. The lookup test does not exercise the
  // desktop writer: a write accepted behind another holder must only become visible after
  // release, and a revoked Host request must leave the previous bytes and the lock intact.
  it.each([false, true])('preserves task settings at the write lock (revoke while waiting: %s)', async revoke => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-plugin-write-'));
    const file = path.join(dir, 'runtime-plugin-prefs.json');
    const ownerPath = vi.spyOn(ownerContext, 'ownerScopedPath').mockReturnValue(file);
    const old: RuntimePluginSettings = { 'will-start-turn': [{ pluginId: 'first', onFailure: 'allow' }] };
    const next: RuntimePluginSettings = { 'will-start-turn': [{ pluginId: 'second', onFailure: 'block' }] };
    try {
      await runtimePreferences.writeRuntimePluginSettings('task', old);
      const bytes = fs.readFileSync(file);
      const denied = new Error('profile is in use');
      let held = false;
      const check = vi.fn(() => { if (held) throw denied; });
      let write!: Promise<void>;
      await withCrossProcessLock(file + '.lock', { label: 'test-holder', waitMs: 1000 }, async lock => {
        expect(lock.held).toBe(true);
        write = revoke
          ? runtimePreferences.writeRuntimePluginSettings('task', next, check)
          : runtimePreferences.writeRuntimePluginSettings('task', next);
        held = true;
        expect(check).not.toHaveBeenCalled();
        expect(fs.readFileSync(file)).toEqual(bytes);
      });
      if (revoke) {
        await expect(write).rejects.toBe(denied);
        expect(check).toHaveBeenCalledTimes(1);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(runtimePreferences.readRuntimePluginSettings('task')).toEqual(old);
        await runtimePreferences.writeRuntimePluginSettings('task', next);
      } else {
        await write;
      }
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).tasks.task).toEqual(next);
      expect(runtimePreferences.readRuntimePluginSettings('task')).toEqual(next);
    } finally {
      ownerPath.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('composes only selected providers in task order', async () => {
    const f = fixture({ 'will-start-turn': [{ pluginId: 'second', onFailure: 'block' }, { pluginId: 'first', onFailure: 'block' }] });
    f.screen.mockImplementation(async (_point, data, target) => {
      if (!('route' in data)) throw new Error('Route fixture required');
      return { action: 'route', ghostId: target.pluginId, ghostName: target.pluginId,
        reason: '', route: { ...data.route, model: `${data.route.model}-next` } };
    });
    const apply = vi.fn(async (result: GhostRuntimeControlPointResult, data: GhostRuntimePointData) =>
      result.action === 'route' ? { ...data, route: result.route } : data);
    const output = await f.control.run('will-start-turn', 'task', async () => input, apply);
    expect(output?.route.model).toBe('m1-next-next');
    expect(f.screen.mock.calls.map(call => call[2].pluginId)).toEqual(['second', 'first']);
  });

  // New runtime latency contract, unit/fake clock: only transport wait consumes
  // the 5s turn budget, and exhaustion must retain each selected failure policy.
  it.each(['allow', 'skip', 'block'] as const)('bounds cumulative plugin wait and honors exhausted policy: %s', async onFailure => {
    let clock = 0;
    const settings = { 'will-start-turn': [{ pluginId: 'router', onFailure }] };
    const screen = vi.fn(async (_point: string, _data: unknown, _target: RuntimePluginTarget, timeoutMs?: number) => { clock += timeoutMs ?? 0; return { action: 'allow' as const }; });
    const control = createRuntimePluginControl({ readSettings: () => settings,
      captureOwner: () => () => true, screen, now: () => clock });
    control.beginTurn('task');
    const read = async () => { clock += 10_000; return input; };
    const apply = async () => { clock += 10_000; };
    for (let i = 0; i < 5; i++) await control.run('will-start-turn', 'task', read, apply);
    expect(screen.mock.calls.map(call => call[3])).toEqual([1000, 1000, 1000, 1000, 1000]);
    const pending = control.run('will-start-turn', 'task', read, apply);
    if (onFailure === 'allow') await expect(pending).resolves.toEqual(input);
    else await expect(pending).rejects.toMatchObject({ action: onFailure, failure: true });
    expect(screen).toHaveBeenCalledTimes(5);
  });

  // Shared memory_search has no App turn boundary. Unit/fake clock: exhausting
  // the App budget must not suppress later searches or renew the App budget.
  it('keeps memory searches independent after the same task exhausts its App budget', async () => {
    let clock = 0;
    const settings: RuntimePluginSettings = {
      'will-start-turn': Array.from({ length: 5 }, (_, i) => ({ pluginId: `router-${i}`, onFailure: 'block' })),
      'will-search-memory': [{ pluginId: 'memory', onFailure: 'allow' }],
    };
    const screen = vi.fn(async (point: string, _data: unknown, _target: RuntimePluginTarget, timeoutMs?: number): Promise<GhostRuntimeControlPointResult> => {
      clock += timeoutMs ?? 0;
      return point === 'will-search-memory'
        ? { action: 'memories', ghostId: 'memory', ghostName: 'Memory', entries: [{ id: 'm', title: 'Fixture', content: 'Reference' }] }
        : { action: 'allow' };
    });
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen, now: () => clock });
    const apply = vi.fn(async () => {});
    await control.run('will-start-turn', 'task', async () => input, apply);
    expect(clock).toBe(5000);
    const providers = createRuntimeContextProviders(control);
    for (let i = 0; i < 2; i++) {
      expect(await providers.search({ sessionId: 'task', query: 'fixture', limit: 10 }))
        .toMatchObject({ hits: [{ id: 'm', content: 'Reference', sourcePlugin: { id: 'memory' } }] });
    }
    expect(screen.mock.calls.filter(call => call[0] === 'will-search-memory').map(call => call[3])).toEqual([1500, 1500]);
    await expect(control.run('will-start-turn', 'task', async () => input, apply)).rejects.toMatchObject({ action: 'block', failure: true });
    expect(screen).toHaveBeenCalledTimes(7);
  });

  it.each(['will-compose-context', 'will-search-memory'] as const)('collects %s concurrently but merges in the selected order', async point => {
    let settings: RuntimePluginSettings = { [point]: [
      { pluginId: 'first', onFailure: 'allow' }, { pluginId: 'second', onFailure: 'allow' },
    ] };
    const answers = new Map<string, (value: GhostRuntimeControlPointResult) => void>();
    const screen = vi.fn((_point: string, _data: unknown, target: RuntimePluginTarget) => new Promise<GhostRuntimeControlPointResult>(resolve => answers.set(target.pluginId, resolve)));
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, screen });
    const providers = createRuntimeContextProviders(control);
    const collect = () => point === 'will-compose-context' ? providers.compose('task', 'reference')
      : providers.search({ sessionId: 'task', query: 'reference', limit: 10 });
    const pending = collect();
    await Promise.resolve(); await Promise.resolve();
    expect(screen).toHaveBeenCalledTimes(2);
    for (const id of ['second', 'first']) answers.get(id)!(point === 'will-compose-context'
      ? { action: 'context', ghostId: id, ghostName: id, blocks: [{ id, text: id }] }
      : { action: 'memories', ghostId: id, ghostName: id, entries: [{ id, title: id, content: id }] });
    const output = await pending;
    const ordered = typeof output === 'string' ? output : output!.hits.map(hit => hit.id).join(',');
    expect(ordered.indexOf('first')).toBeLessThan(ordered.indexOf('second'));
    settings = {};
    expect(collect()).toBeUndefined();
  });

  // A new message must renew the shared budget even when only context is selected.
  // Unit/fake clock: the prior request-routing fixture cannot cover this entry.
  it('renews context-only message budgets without reading input or a model route', async () => {
    let clock = 0;
    const settings = { 'will-compose-context': [{ pluginId: 'context', onFailure: 'allow' as const }] };
    const timeouts: number[] = [];
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, now: () => clock,
      screen: async (_point, _data, _target, timeoutMs) => {
        timeouts.push(timeoutMs!); clock += Math.min(1800, timeoutMs!);
        return { action: 'context', ghostId: 'context', ghostName: 'Context', blocks: [{ id: 'b', text: 'reference' }] };
      } });
    const readRoute = vi.fn(async () => input.route);
    const readContent = vi.fn(() => 'message');
    const service = createTaskRuntimePlugins({ control, readSettings: () => settings, readRoute,
      routeAvailable: async () => true, applyRoute: vi.fn(), changed: vi.fn() });
    const providers = createRuntimeContextProviders(control);
    const message = { get content() { return readContent(); } };
    await service.prepare('task', message);
    for (let i = 0; i < 3; i++) expect(await providers.compose('task', 'reference')).toContain('reference');
    expect(await providers.compose('task', 'reference')).toBe('');
    await service.prepare('task', message);
    expect(await providers.compose('task', 'reference')).toContain('reference');
    expect(timeouts).toEqual([2000, 2000, 1400, 2000]);
    expect(readRoute).not.toHaveBeenCalled();
    expect(readContent).not.toHaveBeenCalled();
  });

  it('caps merged provider memories globally and marks truncated results', async () => {
    const settings = { 'will-search-memory': ['first', 'second', 'third'].map(pluginId => ({ pluginId, onFailure: 'allow' as const })) };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async (_point, _data, target) => ({ action: 'memories', ghostId: target.pluginId, ghostName: target.pluginId,
        entries: [{ id: target.pluginId, title: target.pluginId, content: target.pluginId === 'third' ? 'tail' : 'x'.repeat(20_000) }] }) });
    const result = await createRuntimeContextProviders(control).search({ sessionId: 'task', query: 'memory', limit: 50 });
    expect(result).toMatchObject({ truncated: true });
    expect(result!.hits.map(hit => hit.id)).toEqual(['first', 'second']);
    expect(result!.hits.reduce((sum, hit) => sum + hit.content.length, 0)).toBe(32768);
    expect(result!.hits[1].truncated).toBe(true);
  });

  it('shares one request budget across select and payload and resets it for the next request', async () => {
    let clock = 0;
    const settings = { 'will-model-request': [{ pluginId: 'request', onFailure: 'allow' as const }] };
    const timeouts: number[] = [];
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, now: () => clock,
      screen: async (_point, _data, _target, timeoutMs) => { timeouts.push(timeoutMs!); clock += Math.min(600, timeoutMs!); return { action: 'allow' }; } });
    const service = createTaskRuntimePlugins({ control, readSettings: () => settings, readRoute: async () => input.route,
      routeAvailable: async () => true, applyRoute: vi.fn(), changed: vi.fn() });
    const options = await service.prepare('task', 'message');
    const callback = options![MODEL_REQUEST_CONTROL]!;
    await callback({ phase: 'select', providerId: 'p', model: 'm1' });
    await callback({ phase: 'payload', providerId: 'p', model: 'm1', request: { model: 'm1' } });
    await callback({ phase: 'select', providerId: 'p', model: 'm1' });
    expect(timeouts).toEqual([1000, 400, 1000]);
  });

  // A default-on plugin runs the payload phase only. Pi's select phase must then be a
  // no-op, not a selection race: throwing there made send fail with "Runtime selection
  // changed" before the payload phase could ever fold anything.
  it('skips the select phase when only a default-on plugin is in play', async () => {
    const merged: RuntimePluginSettings = { 'will-model-request': [{ pluginId: 'opt', onFailure: 'skip-optimization' }] };
    const calls: string[] = [];
    const control = createRuntimePluginControl({ readSettings: () => merged, readTaskSettings: () => ({}),
      captureOwner: () => () => true,
      screen: async point => { calls.push(point); return { action: 'allow' as const }; } });
    const service = createTaskRuntimePlugins({ control, readSettings: () => merged, readRoute: async () => input.route,
      routeAvailable: async () => true, applyRoute: vi.fn(), changed: vi.fn() });
    const callback = (await service.prepare('task', 'message'))![MODEL_REQUEST_CONTROL]!;
    await expect(callback({ phase: 'select', providerId: 'p', model: 'm1' })).resolves.toEqual({});
    await callback({ phase: 'payload', providerId: 'p', model: 'm1', request: { model: 'm1' } });
    expect(calls).toEqual(['will-model-request']);
  });

  // Unit boundary: the Pi send option is attached only for an eligible scope,
  // and task selection must take precedence over a second grant for the same plugin.
  it('dispatches companion plugins in Pi payload and preserves an existing selection', async () => {
    let settings: RuntimePluginSettings | undefined;
    const screen = vi.fn<Parameters<typeof createRuntimePluginControl>[0]['screen']>(
      async (_point, _data, target) => ({
        action: 'transform', ghostId: target.pluginId, ghostName: 'Folder',
        request: { model: 'm1', input: 'rewritten' },
      }));
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, screen });
    const service = createTaskRuntimePlugins({
      control, readSettings: () => settings, readRoute: async () => ({ ...input.route, model: 'm1' }),
      hasCompanionPayloadPlugins: () => true,
      readCompanionPayloadTargets: async sessionId => sessionId === 'main' ? [{
        pluginId: 'folder', onFailure: 'allow', payloadScope: { grant: 'grant', isConversationCurrent: async () => true, isGrantCurrent: () => true },
      }] : [],
      routeAvailable: async () => true, applyRoute: vi.fn(), changed: vi.fn(),
    });
    const select = { phase: 'select' as const, providerId: 'p', model: 'm1' };
    const original = { model: 'm1', input: 'marker' };
    const payload = { ...select, phase: 'payload' as const, request: original };
    expect(await service.prepare('other', 'message')).toEqual({});
    const scoped = (await service.prepare('main', 'message'))![MODEL_REQUEST_CONTROL]!;
    expect(await scoped(select)).toEqual({});
    expect(screen).not.toHaveBeenCalled();
    expect(await scoped(payload)).toEqual({ request: { model: 'm1', input: 'rewritten' } });
    expect(original.input).toBe('marker');
    expect(screen).toHaveBeenCalledOnce();

    settings = { 'will-model-request': [{ pluginId: 'folder', onFailure: 'block' }] };
    const existing = (await service.prepare('main', 'message'))![MODEL_REQUEST_CONTROL]!;
    screen.mockClear();
    await existing(payload);
    expect(screen).toHaveBeenCalledOnce();
    expect(screen.mock.calls[0]?.[2]).toEqual({ pluginId: 'folder', onFailure: 'block' });
  });

  // Unit: exercise the production proxy policy with the route's validated identity
  // and the canonical lookup port. No provider connections are required.
  it.each(['Claude Code HTTP', 'Codex HTTP', 'Codex WebSocket'] as const)(
    'limits %s payload delivery to the granted canonical session',
    async route => {
      const agentKind = route === 'Claude Code HTTP' ? 'cc' : 'codex';
      const field = agentKind === 'cc' ? 'messages' : 'input';
      const request = { model: 'm1', [field]: [{ role: 'user', content: 'original' }] };
      const rewritten = { ...request, [field]: [{ role: 'user', content: 'rewritten' }] };
      const websocket = route === 'Codex WebSocket';
      const compressed = route === 'Codex HTTP';
      const raw = Buffer.from(JSON.stringify(request));
      const wireBody = compressed ? gzipSync(raw) : raw;
      const headers: Record<string, string> = compressed ? { 'content-encoding': 'gzip' } : {};
      const ctx = {
        reqId: 1, method: 'POST',
        url: agentKind === 'cc' ? '/v1/messages' : '/v1/responses',
        headers,
      };
      const f = fixture();
      let granted = false;
      const readCompanionPayloadTargets = vi.fn(async (sessionId: string) => sessionId === 'main' ? [{
        pluginId: 'folder', onFailure: 'allow' as const,
        payloadScope: { grant: 'grant', isConversationCurrent: async () => true, isGrantCurrent: () => granted },
      }] : []);
      const policy = createRuntimeModelRequestProxyPolicy({
        control: () => f.control, readSettings: () => undefined,
        hasCompanionPayloadPlugins: () => granted, readCompanionPayloadTargets,
      });
      const send = async (sessionId: string, companionEligible: () => boolean = () => true) => {
        const identity = { sessionId, agentKind, providerId: 'p', companionEligible } as const;
        if (websocket) return policy.transformWebSocketModelRequest(wireBody, request, identity);
        const decision = await policy.withScopedRuntimeModelRequestPolicy(null, identity, ctx);
        expect(decision?.headerDelete).toBeUndefined();
        return decision?.transformRequestBody
          ? (await decision.transformRequestBody(wireBody, ctx)).body : wireBody;
      };
      expect(await send('main')).toBe(wireBody);
      expect(readCompanionPayloadTargets).not.toHaveBeenCalled();
      granted = true;
      expect(await send('independent')).toBe(wireBody);
      expect(await send('main', () => false)).toBe(wireBody);
      expect(await send('main', () => { throw new Error('route identity unavailable'); })).toBe(wireBody);
      expect(f.screen).not.toHaveBeenCalled();
      expect(readCompanionPayloadTargets.mock.calls).toEqual([['independent', undefined]]);

      f.screen.mockResolvedValueOnce({ action: 'transform', ghostId: 'folder', ghostName: 'Folder', request: rewritten });
      const result = await send('main');
      expect(JSON.parse((compressed ? gunzipSync(result) : result).toString())).toEqual(rewritten);
      expect(f.screen).toHaveBeenCalledOnce();
      expect(f.screen.mock.calls[0]?.[1]).toMatchObject({ sessionId: 'main', phase: 'payload', request });

      f.screen.mockImplementationOnce(async () => {
        granted = false;
        return { action: 'transform', ghostId: 'folder', ghostName: 'Folder', request: rewritten };
      });
      expect(await send('main')).toBe(wireBody);
      expect(f.screen).toHaveBeenCalledTimes(2);
    },
  );

  // #15117 (unit): run a gzip body through the proxy, past the controller's
  // final check and into the post-encoding check. The previous regression only
  // exercised one grant and invalidated it before the rewrite was applied.
  // Usage reporting must match the adopted results across that async boundary.
  it.each(['unused grant', 'contributor grant', 'contributor installation'] as const)(
    'keeps only authorized contributors in a compressed request after losing the %s',
    async revoked => {
      const original = gzipSync(JSON.stringify({ model: 'm1', input: 'original' }));
      const rewrite = { model: 'm1', input: 'rewritten' };
      const ctx = { reqId: 1, method: 'POST', url: '/v1/responses', headers: { 'content-encoding': 'gzip' } };
      let checks = 0;
      let otherGranted = true;
      const onApplied = vi.fn();
      const isConversationCurrent = async () => { checks++; return true; };
      const screen = vi.fn<Parameters<typeof createRuntimePluginControl>[0]['screen']>(
        async (_point, _data, target) => {
          if (target.pluginId !== 'folder') return { action: 'allow' };
          if (revoked === 'unused grant') otherGranted = false;
          return {
            action: 'transform', ghostId: 'folder', ghostName: 'Folder', request: rewrite,
            [RUNTIME_PLUGIN_RESULT_CURRENT]: () => revoked !== 'contributor installation' || checks < 2,
          };
        },
      );
      const control = createRuntimePluginControl({ readSettings: () => undefined, captureOwner: () => () => true, screen, onApplied });
      const policy = createRuntimeModelRequestProxyPolicy({
        control: () => control, readSettings: () => undefined, hasCompanionPayloadPlugins: () => true,
        readCompanionPayloadTargets: async () => [
          { pluginId: 'folder', onFailure: 'allow', payloadScope: {
            grant: 'folder', isConversationCurrent, isGrantCurrent: () => revoked !== 'contributor grant' || checks < 2,
          } },
          { pluginId: 'other', onFailure: 'allow', payloadScope: {
            grant: 'other', isConversationCurrent, isGrantCurrent: () => otherGranted,
          } },
        ],
      });
      const decision = await policy.withScopedRuntimeModelRequestPolicy(null, {
        sessionId: 'main', agentKind: 'codex', companionEligible: () => true,
      }, ctx);
      const result = await decision!.transformRequestBody!(original, ctx);
      expect(checks).toBe(2);
      expect(onApplied.mock.calls).toEqual(revoked === 'unused grant' ? [['folder', 'main']] : []);
      if (revoked === 'unused grant') {
        expect(JSON.parse(gunzipSync(result.body).toString())).toEqual(rewrite);
      } else {
        expect(result.body).toBe(original);
      }
    },
  );

  // Unit: only the production payload runner sees the full chain. The request
  // sent after revocation must preserve earlier, independent legacy rewrites.
  it.each([
    { invalidated: 'grant', legacy: false }, { invalidated: 'canonical link', legacy: false },
    { invalidated: 'grant', legacy: true },
  ])('rolls back cumulative companion rewrites after invalidating the $invalidated (legacy=$legacy)', async ({ invalidated, legacy }) => {
    let firstCurrent = true;
    const onApplied = vi.fn();
    const isConversationCurrent = async () => invalidated !== 'canonical link' || firstCurrent;
    const request = { model: 'm1', input: 'original' };
    const settings: RuntimePluginSettings | undefined = legacy
      ? { 'will-model-request': [{ pluginId: 'legacy', onFailure: 'allow' }] } : undefined;
    const screen = vi.fn<Parameters<typeof createRuntimePluginControl>[0]['screen']>(async (_point, data, target) => {
      if (target.pluginId === 'second') {
        expect(data).toMatchObject({ request: { input: 'first rewrite' } });
        firstCurrent = false;
      }
      return { action: 'transform', ghostId: target.pluginId, ghostName: target.pluginId,
        request: { model: 'm1', input: `${target.pluginId} rewrite` } };
    });
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, screen, onApplied });
    const runner = createModelRequestPayloadRunner({ control: () => control, readSettings: () => settings });
    await expect(runner.runPayload({
      sessionId: 'main', route: { agentKind: 'pi', providerId: 'p', model: 'm1' }, request,
      companionPayloadTargets: [
        { pluginId: 'first', onFailure: 'allow', payloadScope: { grant: 'first', isConversationCurrent,
          isGrantCurrent: () => invalidated !== 'grant' || firstCurrent } },
        { pluginId: 'second', onFailure: 'allow', payloadScope: { grant: 'second', isConversationCurrent, isGrantCurrent: () => true } },
      ],
    })).resolves.toEqual(legacy
      ? { kind: 'transformed', request: { model: 'm1', input: 'legacy rewrite' } }
      : { kind: 'unchanged' });
    expect(screen.mock.calls.map(([, , target]) => target.pluginId))
      .toEqual(legacy ? ['legacy', 'first', 'second'] : ['first', 'second']);
    expect(onApplied.mock.calls).toEqual(legacy ? [['legacy', 'main']] : []);
    expect(request.input).toBe('original');
  });

  // Unit: only existing, explicit selections use Claude's runtime support probe.
  it('skips the legacy harness support probe for a scoped-only non-Pi turn', async () => {
    const requestSupported = vi.fn(async () => { throw new Error('runtime profile no longer available'); });
    const service = createTaskRuntimePlugins({
      control: createRuntimePluginControl({
        readSettings: () => undefined, captureOwner: () => () => true, screen: vi.fn(),
      }),
      readSettings: () => undefined, hasCompanionPayloadPlugins: () => true, requestSupported,
      readCompanionPayloadTargets: async () => [{ pluginId: 'folder', onFailure: 'allow',
        payloadScope: { grant: 'grant', isConversationCurrent: async () => true, isGrantCurrent: () => true } }],
      readRoute: async () => ({ agentKind: 'cc', model: 'm', providerId: 'p' }),
      routeAvailable: async () => true, applyRoute: vi.fn(), changed: vi.fn(),
    });
    await expect(service.prepare('main', 'message')).resolves.toEqual({});
    expect(requestSupported).not.toHaveBeenCalled();
  });

  it('caps the aggregate memory count at fifty in selected order', async () => {
    const settings = { 'will-search-memory': ['first', 'second'].map(pluginId => ({ pluginId, onFailure: 'allow' as const })) };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async (_point, _data, target) => ({ action: 'memories', ghostId: target.pluginId, ghostName: target.pluginId,
        entries: Array.from({ length: 31 }, (_, i) => ({ id: `${target.pluginId}-${i}`, title: 'title', content: 'x' })) }) });
    const result = await createRuntimeContextProviders(control).search({ sessionId: 'task', query: 'memory', limit: 50 });
    expect(result?.truncated).toBe(true);
    expect(result?.hits).toHaveLength(50);
    expect(result!.hits[30].id).toBe('first-30');
    expect(result!.hits[49].id).toBe('second-18');
  });

  it.each(['allow', 'skip', 'block'] as const)('uses the task policy when a host effect fails: %s', async onFailure => {
    const f = fixture({ 'will-start-turn': [{ pluginId: 'router', onFailure }] });
    f.screen.mockResolvedValue({ action: 'route', ghostId: 'router', ghostName: 'Router', reason: '', route: input.route });
    f.apply.mockRejectedValue(new Error('unavailable route'));
    const pending = f.control.run('will-start-turn', 'task', async () => input, f.apply);
    if (onFailure === 'allow') await expect(pending).resolves.toEqual(input);
    else await expect(pending).rejects.toMatchObject({ action: onFailure, failure: true });
  });

  it.each(['selection', 'owner'] as const)('discards a late answer after %s changes', async boundary => {
    const f = fixture({ 'will-start-turn': [{ pluginId: 'router', onFailure: 'allow' }] });
    let answer!: (result: GhostRuntimeControlPointResult) => void;
    f.screen.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    const pending = f.control.run('will-start-turn', 'task', async () => input, f.apply);
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    if (boundary === 'owner') f.revokeOwner();
    else f.setSettings({});
    answer({ action: 'route', ghostId: 'router', ghostName: 'Router', reason: '', route: input.route });
    await expect(pending).rejects.toBeInstanceOf(RuntimePluginControlError);
    expect(f.apply).not.toHaveBeenCalled();
  });

  // Unit: exercise the host adapter used by send, including a malformed plugin
  // body and an unavailable route. Transport-only tests cannot observe either.
  it('routes before send and composes request bodies using the same task policy', async () => {
    const f = fixture({ 'will-start-turn': [{ pluginId: 'router', onFailure: 'block' }],
      'will-model-request': [{ pluginId: 'editor', onFailure: 'allow' }] });
    f.screen.mockImplementation(async (point, data, target) => point === 'will-start-turn'
      ? { action: 'route', ghostId: target.pluginId, ghostName: 'Router', reason: '', route: { ...input.route, model: 'm2' } }
      : { action: 'transform', ghostId: target.pluginId, ghostName: 'Editor', request: { ...('request' in data ? data.request : {}), messages: null } });
    let route = input.route;
    const applyRoute = vi.fn(async (_id, next) => { route = next; });
    const service = createTaskRuntimePlugins({ control: f.control,
      readSettings: () => ({ 'will-start-turn': [{ pluginId: 'router', onFailure: 'block' }],
        'will-model-request': [{ pluginId: 'editor', onFailure: 'allow' }] }),
      readRoute: async () => route, routeAvailable: async () => true, applyRoute, changed: vi.fn(),
    });
    const options = await service.prepare('task', 'hello');
    expect(applyRoute).toHaveBeenCalledOnce();
    expect(route.model).toBe('m2');
    const body = { model: 'm2', messages: [{ role: 'user', content: 'hello' }] };
    const output = await options![MODEL_REQUEST_CONTROL]!({ phase: 'payload', providerId: 'p', model: 'm2', request: body });
    expect(output.request).toEqual(body);
  });

  // Review regression, unit: an oversized Pi request cannot reach the plugin.
  // Apply the same task failure policy without a truncated provider body. The
  // existing malformed-response case only covers failures after plugin delivery.
  it.each(['allow', 'skip', 'block'] as const)('settles a request transport failure using task policy: %s', async onFailure => {
    const settings = { 'will-model-request': [{ pluginId: 'editor', onFailure }] };
    const f = fixture(settings);
    const service = createTaskRuntimePlugins({ control: f.control,
      readSettings: () => settings, readRoute: async () => input.route,
      routeAvailable: async () => true, applyRoute: vi.fn(), changed: vi.fn(),
    });
    const options = await service.prepare('task', 'hello');
    const pending = options![MODEL_REQUEST_CONTROL]!({ phase: 'payload', providerId: 'p', model: 'm1',
      failure: 'request-too-large' });
    if (onFailure === 'block') await expect(pending).rejects.toMatchObject({ action: 'block', failure: true });
    else await expect(pending).resolves.toEqual(onFailure === 'skip' ? { skip: true } : { request: undefined });
    expect(f.screen).not.toHaveBeenCalled();
  });

  // Provider origin belongs to the Host, and search input is the query alone.
  // Unit: production provider adapter, selected-only transport, no storage copy.
  it('supplies attributed context and memories only for the selected task', async () => {
    const f = fixture({ 'will-compose-context': [{ pluginId: 'context', onFailure: 'block' }],
      'will-search-memory': [{ pluginId: 'memory', onFailure: 'allow' }] });
    f.screen.mockImplementation(async (point, _data, target) => point === 'will-compose-context'
      ? { action: 'context', ghostId: target.pluginId, ghostName: 'Context', blocks: [{ id: 'b', text: 'reference' }] }
      : { action: 'memories', ghostId: target.pluginId, ghostName: 'Memory', entries: [{ id: 'm', title: 'Title', content: 'memory' }] });
    const providers = createRuntimeContextProviders(f.control);
    expect(await providers.compose('task', 'read only')).toContain('"sourcePlugin":{"id":"context","name":"Context"}');
    expect(await providers.search({ sessionId: 'task', query: 'word', limit: 10 })).toEqual({ hits: [
      { id: 'm', title: 'Title', content: 'memory', sourcePlugin: { id: 'memory', name: 'Memory' } },
    ] });
    expect(f.screen.mock.calls[1][1]).toEqual({ sessionId: 'task', query: 'word', limit: 10 });
    f.setSettings({});
    expect(providers.compose('task', 'private')).toBeUndefined();
    expect(providers.search({ sessionId: 'task', query: 'private', limit: 10 })).toBeUndefined();
    expect(f.screen).toHaveBeenCalledTimes(2);
  });

  // Unit: cross-Harness `will-model-request` proxy policy for Claude Code and Codex.
  // Verifies: (1) local cc/codex pass `prepare()` without `unsupported-engine`;
  // (2) >1 MiB requests compact into `__cindy_retained__:<token>` placeholders backed by Host retention,
  //     folded messages stay folded while untouched messages rehydrate byte-for-byte;
  // (3) `onFailure: 'skip-optimization'` forwards original bytes on plugin failure/timeout.
  it.each(['cc', 'codex'] as const)('transforms oversized %s proxy requests and rehydrates untouched payloads byte-for-byte', async agentKind => {
    const settings = { 'will-model-request': [{ pluginId: 'folder', onFailure: 'skip-optimization' as const }] };
    const f = fixture(settings);
    const rootDir = mkdtempSync(join(tmpdir(), 'cindy-model-req-test-'));
    const retention = createToolResultRetention();
    try {
      // 1. Task send preparation admits local cc/codex without throwing unsupported-engine.
      const taskService = createTaskRuntimePlugins({
        control: f.control,
        readSettings: () => settings,
        readRoute: async () => ({ agentKind, providerId: 'p', model: 'm1' }),
        routeAvailable: async () => true,
        applyRoute: vi.fn(),
        changed: vi.fn(),
      });
      await expect(taskService.prepare('task-x', 'hello')).resolves.toEqual({});

      // 2. Proxy policy compacts >1 MiB body, lets plugin fold old entry and keep recent entry, then rehydrates.
      const oldText = 'O'.repeat(700_000);
      const recentText = 'R'.repeat(700_000);
      f.screen.mockImplementation(async (_point, data) => {
        const req = ('request' in data ? data.request : undefined) as Record<string, unknown>;
        const retained = ('retained' in data ? data.retained : undefined) as Array<{ token: string; chars: number }> | undefined;
        expect(retained).toHaveLength(2);
        expect(retention.read(retained![0].token, 0, 10, 'owner-1').text).toBe('O'.repeat(10));
        if (agentKind === 'cc') {
          const msgs = req.messages as Array<{ role: string; content: string }>;
          return {
            action: 'transform',
            ghostId: 'folder',
            ghostName: 'Folder',
            request: { ...req, messages: [{ role: 'user', content: '[folded]' }, msgs[1]] },
          };
        }
        const items = req.input as Array<{ role: string; content: string }>;
        return {
          action: 'transform',
          ghostId: 'folder',
          ghostName: 'Folder',
          request: { ...req, input: [{ role: 'user', content: '[folded]' }, items[1]] },
        };
      });

      const policy = createRuntimeModelRequestProxyPolicy({
        control: () => f.control,
        readSettings: () => settings,
        retention,
        rootDir,
        readOwnerId: () => 'owner-1',
      });
      const wrapped = policy.withRuntimeModelRequestPolicy(
        null,
        { sessionId: 'task-x', agentKind, providerId: 'p' },
        { reqId: 1, method: 'POST', url: agentKind === 'cc' ? '/v1/messages' : '/v1/responses', headers: {} },
      );
      expect(wrapped?.transformRequestBody).toBeTypeOf('function');

      const originalBody = agentKind === 'cc'
        ? { model: 'claude-sonnet', messages: [{ role: 'user', content: oldText }, { role: 'user', content: recentText }] }
        : { model: 'gpt-5', input: [{ role: 'user', content: oldText }, { role: 'user', content: recentText }] };
      const out = await wrapped!.transformRequestBody!(
        Buffer.from(JSON.stringify(originalBody)),
        { reqId: 1, method: 'POST', url: agentKind === 'cc' ? '/v1/messages' : '/v1/responses', headers: {} },
      );
      const parsedOut = JSON.parse(out.body.toString('utf8')) as Record<string, Array<{ content: string }>>;
      const list = agentKind === 'cc' ? parsedOut.messages : parsedOut.input;
      expect(list[0].content).toBe('[folded]');
      expect(list[1].content).toBe(recentText);

      // 3. `skip-optimization` degrades cleanly and forwards original request untouched on plugin failure.
      f.screen.mockRejectedValueOnce(new Error('plugin timeout'));
      const rawSmall = Buffer.from(JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'keep' }] }));
      const degraded = await wrapped!.transformRequestBody!(
        rawSmall,
        { reqId: 2, method: 'POST', url: '/v1/messages', headers: {} },
      );
      expect(degraded.body.toString('utf8')).toBe(rawSmall.toString('utf8'));
    } finally {
      retention.dropSession('task-x');
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  // Unit, production `createTaskRuntimePlugins` prepare boundary:
  // Local Claude Code subscription sessions (`nativeCliAuth`, explicit `anthropic` or implicit
  // native OAuth reported via `requestSupported`) bypass the loopback proxy, so `will-model-request`
  // must enforce `block`/`skip` with `unsupported-engine` and only admit `allow`/`skip-optimization`.
  it.each(['allow', 'skip-optimization', 'skip', 'block'] as const)(
    'enforces will-model-request policy on direct Claude Code subscription routes: %s',
    async onFailure => {
      const settings = { 'will-model-request': [{ pluginId: 'guard', onFailure }] };
      const f = fixture(settings);
      const directService = createTaskRuntimePlugins({
        control: f.control,
        readSettings: () => settings,
        readRoute: async () => ({ agentKind: 'cc', providerId: 'anthropic', model: 'claude-sonnet-4-6' }),
        routeAvailable: async () => true,
        applyRoute: vi.fn(),
        changed: vi.fn(),
      });
      const directResult = directService.prepare('task-cc-sub', 'hello');
      if (onFailure === 'allow' || onFailure === 'skip-optimization') {
        await expect(directResult).resolves.toEqual({});
      } else {
        await expect(directResult).rejects.toMatchObject({
          action: onFailure,
          failure: true,
          reason: 'unsupported-engine',
        });
      }

      // Implicit direct route reported by async `requestSupported(sessionId, route)` obeys the same rule.
      const implicitService = createTaskRuntimePlugins({
        control: f.control,
        readSettings: () => settings,
        readRoute: async () => ({ agentKind: 'cc', providerId: 'xd', model: 'claude-sonnet-4-6' }),
        requestSupported: async () => false,
        routeAvailable: async () => true,
        applyRoute: vi.fn(),
        changed: vi.fn(),
      });
      const implicitResult = implicitService.prepare('task-cc-implicit', 'hello');
      if (onFailure === 'allow' || onFailure === 'skip-optimization') {
        await expect(implicitResult).resolves.toEqual({});
      } else {
        await expect(implicitResult).rejects.toMatchObject({
          action: onFailure,
          failure: true,
          reason: 'unsupported-engine',
        });
      }
    },
  );

  // Unit, real `createRuntimeModelRequestProxyPolicy` + `createToolResultRetention`:
  // Unchanged oversized strings across consecutive turns must mint the exact same per-session
  // HMAC token and refresh in-place without consuming extra FIFO slots, while a different
  // session with identical text gets an independent token.
  it('mints stable per-session HMAC retention tokens across turns without FIFO churn', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-stable-hmac-'));
    const retention = createToolResultRetention({ maxEntries: 8 });
    const settings: RuntimePluginSettings = {
      'will-model-request': [{ pluginId: 'folder', onFailure: 'skip-optimization' }],
    };
    const seenTokens: string[][] = [];
    const f = fixture(settings);
    f.screen.mockImplementation(async (_point, data) => {
      const retained = (data as { retained?: Array<{ token: string }> }).retained ?? [];
      seenTokens.push(retained.map((item) => item.token));
      return { action: 'allow' };
    });
    const policy = createRuntimeModelRequestProxyPolicy({
      control: () => f.control,
      readSettings: () => settings,
      retention,
      rootDir,
      readOwnerId: () => 'owner-1',
      tokenSecret: 'unit-test-secret-key',
    });
    try {
      const histA = 'A'.repeat(600_000);
      const histB = 'B'.repeat(600_000);
      const histC = 'C'.repeat(600_000);
      const runFor = async (sessionId: string, contents: string[]) => {
        const wrapped = policy.withRuntimeModelRequestPolicy(
          null,
          { sessionId, agentKind: 'cc', providerId: 'p' },
          { reqId: 1, method: 'POST', url: '/v1/messages', headers: {} },
        );
        await wrapped!.transformRequestBody!(
          Buffer.from(JSON.stringify({ model: 'claude-sonnet', messages: contents.map((content) => ({ role: 'user', content })) })),
          { reqId: 1, method: 'POST', url: '/v1/messages', headers: {} },
        );
      };

      await runFor('session-1', [histA, histB]);
      expect(retention.stats.entries).toBe(2);
      const firstTurnTokens = seenTokens[0];
      expect(firstTurnTokens).toHaveLength(2);

      // Turn 2 appends histC while keeping histA & histB unchanged:
      // histA & histB keep identical tokens and reuse existing slots (entries = 3, not 5).
      await runFor('session-1', [histA, histB, histC]);
      expect(seenTokens[1].slice(0, 2)).toEqual(firstTurnTokens);
      expect(retention.stats.entries).toBe(3);
      expect(retention.read(firstTurnTokens[0], 0, 8, 'owner-1').text).toBe('AAAAAAAA');

      // Different session with identical text derives distinct tokens and isolates dropSession.
      await runFor('session-2', [histA, histB]);
      expect(seenTokens[2][0]).not.toBe(firstTurnTokens[0]);
      retention.dropSession('session-1');
      expect(retention.read(firstTurnTokens[0], 0, 8, 'owner-1').text).toBe('');
      expect(retention.read(seenTokens[2][0], 0, 8, 'owner-1').text).toBe('AAAAAAAA');
    } finally {
      retention.dropSession('session-1');
      retention.dropSession('session-2');
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  // Unit, production `createTaskRuntimePlugins` prepare boundary:
  // Pre-warming triggers synchronously on turn prepare for latency-sensitive hooks
  // (`will-model-request`, `did-tool-result`) without adding async overhead for unselected or tool-only tasks.
  it('pre-warms selected model/tool hook plugins on turn prepare without blocking unselected or tool-only turns', () => {
    const warmSession = vi.fn();
    let settings: RuntimePluginSettings | undefined = undefined;
    const control = createRuntimePluginControl({
      readSettings: () => settings,
      captureOwner: () => () => true,
      screen: async () => ({ action: 'allow' }),
      warmSession,
    });
    const service = createTaskRuntimePlugins({
      control,
      readSettings: () => settings,
      readRoute: async () => input.route,
      routeAvailable: async () => true,
      applyRoute: vi.fn(),
      changed: vi.fn(),
    });

    // Unselected task: synchronous undefined, no pre-warm.
    expect(service.prepare('task-none', 'hello')).toBeUndefined();
    expect(warmSession).not.toHaveBeenCalled();

    // Tool-result-only task: fires pre-warm synchronously while still returning undefined (zero await).
    settings = { 'did-tool-result': [{ pluginId: 'folder', onFailure: 'skip-optimization' }] };
    expect(service.prepare('task-tool', 'hello')).toBeUndefined();
    expect(warmSession).toHaveBeenCalledWith('task-tool');

    // Model-request task: fires pre-warm immediately when prepare() starts.
    warmSession.mockClear();
    settings = { 'will-model-request': [{ pluginId: 'folder', onFailure: 'skip-optimization' }] };
    const pending = service.prepare('task-model', 'hello');
    expect(pending).toBeInstanceOf(Promise);
    expect(warmSession).toHaveBeenCalledWith('task-model');
    return pending;
  });



  // Unit, production `createRuntimeModelRequestProxyPolicy` + `createToolResultRetention`:
  // Each session retains only its latest model request's externalized set (exceeding `maxEntries`
  // without FIFO self-eviction, pruning tokens that left the request, isolating concurrent sessions),
  // and skips disk writes before touching disk when the host-wide byte ceiling is reached while
  // still rehydrating untouched placeholders byte-for-byte from the in-request snapshot.
  it('retains each session latest model request, prunes departed tokens, and skips over-cap writes before disk', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-latest-req-cap-'));
    // 4 * 400_000 chars * 2 bytes = 3.2 MB; cap at 3.6 MB so 4 items fit but a 5th oversized item trips the cap.
    const retention = createToolResultRetention({ maxEntries: 2, maxTotalBytes: 3_600_000 });
    const settings: RuntimePluginSettings = {
      'will-model-request': [{ pluginId: 'folder', onFailure: 'skip-optimization' }],
    };
    const seenTokens: string[][] = [];
    const f = fixture(settings);
    f.screen.mockImplementation(async (_point, data) => {
      const payload = data as { request: Record<string, unknown>; retained?: Array<{ token: string }> };
      seenTokens.push((payload.retained ?? []).map((item) => item.token));
      // Return a trivial transform so rehydration runs on every message.
      return { action: 'transform', ghostId: 'folder', ghostName: 'Folder', request: { ...payload.request, metadata: { tagged: true } } };
    });
    const policy = createRuntimeModelRequestProxyPolicy({
      control: () => f.control,
      readSettings: () => settings,
      retention,
      rootDir,
      readOwnerId: () => 'owner-1',
      tokenSecret: 'latest-request-secret',
    });
    const send = async (sessionId: string, contents: string[]) => {
      const wrapped = policy.withRuntimeModelRequestPolicy(
        null,
        { sessionId, agentKind: 'cc', providerId: 'p' },
        { reqId: 1, method: 'POST', url: '/v1/messages', headers: {} },
      );
      const out = await wrapped!.transformRequestBody!(
        Buffer.from(JSON.stringify({ model: 'claude-sonnet', messages: contents.map((content) => ({ role: 'user', content })) })),
        { reqId: 1, method: 'POST', url: '/v1/messages', headers: {} },
      );
      return JSON.parse(out.body.toString('utf8')) as { messages: Array<{ content: string }> };
    };
    try {
      const m1 = '1'.repeat(400_000);
      const m2 = '2'.repeat(400_000);
      const m3 = '3'.repeat(400_000);
      const m4 = '4'.repeat(400_000);
      const m5 = '5'.repeat(400_000);

      // 4 items > maxEntries(2): all 4 retained for session-a without FIFO self-eviction.
      await send('session-a', [m1, m2, m3, m4]);
      expect(retention.stats.entries).toBe(4);
      const [t1, t2, t3, t4] = seenTokens[0];
      expect(retention.read(t1, 0, 8, 'owner-1').text).toBe('11111111');
      expect(retention.read(t4, 0, 8, 'owner-1').text).toBe('44444444');

      // Concurrent session-b hits the 3.6 MB host cap on its second item:
      // over-cap item is skipped BEFORE writing to disk, session-a stays intact,
      // and session-b's response still rehydrates all placeholders byte-for-byte.
      const filesBeforeB = new Set(fs.readdirSync(rootDir));
      const outB = await send('session-b', [m1, m2, m3]);
      expect(outB.messages.map((m) => m.content)).toEqual([m1, m2, m3]);
      const filesAfterB = new Set(fs.readdirSync(rootDir));
      // Zero new files written for session-b since even 1 item (800 KB) exceeds remaining 400 KB budget.
      expect(filesAfterB.size).toBe(filesBeforeB.size);
      expect(retention.read(seenTokens[1][0], 0, 8, 'owner-1')).toEqual({ text: '', nextOffset: null, chars: 0 });
      expect(retention.read(t1, 0, 8, 'owner-1').text).toBe('11111111');

      // Next request on session-a drops m1 and m2 and adds m5:
      // departed tokens t1/t2 are pruned & unlinked BEFORE cap check, so m5 fits cleanly.
      const outA2 = await send('session-a', [m3, m4, m5]);
      expect(outA2.messages.map((m) => m.content)).toEqual([m3, m4, m5]);
      expect(retention.read(t1, 0, 8, 'owner-1')).toEqual({ text: '', nextOffset: null, chars: 0 });
      expect(retention.read(t2, 0, 8, 'owner-1')).toEqual({ text: '', nextOffset: null, chars: 0 });
      expect(fs.existsSync(path.join(rootDir, `${t1}.txt`))).toBe(false);
      expect(retention.read(t3, 0, 8, 'owner-1').text).toBe('33333333');
      expect(retention.read(seenTokens[2][2], 0, 8, 'owner-1').text).toBe('55555555');
      expect(retention.stats.entries).toBe(3);

      // Small request (< 1 MiB) on session-a prunes all previous model-request originals.
      await send('session-a', ['short']);
      expect(retention.stats.entries).toBe(0);
      expect(fs.readdirSync(rootDir)).toEqual([]);
    } finally {
      retention.dropSession('session-a');
      retention.dropSession('session-b');
      rmSync(rootDir, { recursive: true, force: true });
    }
  });


  // Default-on optimizing plugins join only the payload phase: with no task selection the
  // select phase must stay synchronous and ask nobody. Minimum failure: a default plugin
  // listed for will-model-request is asked in the select phase and eats the request budget.
  it('asks no default-on plugin in the select phase', () => {
    const merged: RuntimePluginSettings = { 'will-model-request': [{ pluginId: 'folder', onFailure: 'skip-optimization' }] };
    const screen = vi.fn(() => new Promise<never>(() => {}));
    const control = createRuntimePluginControl({ readSettings: () => merged, readTaskSettings: () => undefined,
      captureOwner: () => () => true, screen });
    const readData = vi.fn(async (): Promise<GhostControlPointData> => ({} as GhostControlPointData));
    // Production passes this scope only for the Pi model-select call (runtimePlugins.ts:120).
    expect(control.run('will-model-request', 'task-model', readData, async () => {},
      undefined, undefined, undefined, { taskSelectionOnly: true })).toBeUndefined();
    expect(readData).not.toHaveBeenCalled();
    expect(screen).not.toHaveBeenCalled();
  });

});
