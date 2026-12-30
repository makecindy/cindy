import { describe, expect, it, vi } from 'vitest';
import { createRuntimePluginControl, RUNTIME_PLUGIN_RESULT_CURRENT, RuntimePluginControlError } from '../runtimeControl.js';
import type { GhostControlPointData, GhostRuntimeControlPointResult, GhostRuntimePointData } from '../../../shared/ghost.js';
import type { RuntimePluginPoint, RuntimePluginSettings, RuntimePluginTarget } from '../../../shared/pluginRuntime.js';
import { parseRuntimePluginSettings } from '../../../shared/pluginRuntime.js';
import { MODEL_REQUEST_CONTROL } from '@cindy/maker-core';
import { createModelRequestIdentity } from '@cindy/maker-core/tool-lifecycle';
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
  it.each([['claude-code', { result: { stdout: 'summary' } }, { result: { stdout: 'summary' } }], ['pi', { result: { content: [{ type: 'text', text: 'summary' }] } }, { result: { stdout: 'raw', content: [{ type: 'text', text: 'summary' }] } }]] as const)('applies a %s result rewrite as that engine applies it', async (engine, tool, expected) => {
    const settings: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'plugin', onFailure: 'block' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async () => ({ action: 'tool' as const, ghostId: 'plugin', ghostName: 'plugin', tool }) });
    const answer = await createPluginToolLifecycle({ readSettings: () => settings, control: () => control }).run('task', {
      engine, phase: 'result', toolName: 'Bash', toolCallId: 'call', input: {}, result: { stdout: 'raw' },
    });
    expect(answer).toEqual(expected);
  });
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
    expect(seen).toHaveLength(1);
    expect((seen[0] as { tool?: unknown }).tool).toEqual({ result: 'rewritten' });
    expect(out).toEqual({});
  });
  it('degrades a default-on skip verdict to skip-optimization', async () => {
    const merged: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'opt', onFailure: 'skip-optimization' }] };
    const control = createRuntimePluginControl({
      readSettings: () => merged, readTaskSettings: () => undefined, captureOwner: () => () => true,
      screen: async () => ({ action: 'skip', ghostId: 'opt', ghostName: 'opt', reason: 'nothing to add', failure: false }),
    });
    const run = control.run('did-tool-result', 'task', async () => ({} as GhostControlPointData), async () => undefined);
    await expect(run).rejects.toMatchObject({ action: 'skip-optimization', pluginId: 'opt' });
  });
  it('keeps a skip verdict for a plugin the task selected itself', async () => {
    const picked: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'opt', onFailure: 'skip-optimization' }] };
    const control = createRuntimePluginControl({
      readSettings: () => picked, readTaskSettings: () => picked, captureOwner: () => () => true,
      screen: async () => ({ action: 'skip', ghostId: 'opt', ghostName: 'opt', reason: 'nothing to add', failure: false }),
    });
    const run = control.run('did-tool-result', 'task', async () => ({} as GhostControlPointData), async () => undefined);
    await expect(run).rejects.toMatchObject({ action: 'skip', pluginId: 'opt' });
  });
  it('keeps a block verdict for a plugin the task selected itself', async () => {
    const picked: RuntimePluginSettings = { 'did-tool-result': [{ pluginId: 'opt', onFailure: 'block' }] };
    const control = createRuntimePluginControl({
      readSettings: () => picked, readTaskSettings: () => picked, captureOwner: () => () => true,
      screen: async () => ({ action: 'block', ghostId: 'opt', ghostName: 'opt', reason: 'no', failure: false }),
    });
    const run = control.run('did-tool-result', 'task', async () => ({} as GhostControlPointData), async () => undefined);
    await expect(run).rejects.toMatchObject({ action: 'block', pluginId: 'opt' });
  });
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
    expect('result' in verdict).toBe(false);
    expect('input' in verdict).toBe(false);
  });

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
    f.screen.mockImplementation(async (_point, data, target): Promise<GhostRuntimeControlPointResult> => {
      if (!('route' in data) || data.route.agentKind === 'acp') throw new Error('Built-in route fixture required');
      return { action: 'route', ghostId: target.pluginId, ghostName: target.pluginId,
        reason: '', route: { ...data.route, model: `${data.route.model}-next` } };
    });
    const apply = vi.fn(async (result: GhostRuntimeControlPointResult, data: GhostRuntimePointData) =>
      result.action === 'route' ? { ...data, route: result.route } : data);
    const output = await f.control.run('will-start-turn', 'task', async () => input, apply);
    expect(output?.route.model).toBe('m1-next-next');
    expect(f.screen.mock.calls.map(call => call[2].pluginId)).toEqual(['second', 'first']);
  });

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
    const service = createTaskRuntimePlugins({ diagnose: vi.fn(), control, readSettings: () => settings, readRoute,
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

  it('keeps one request identity across the Pi payload control chain and out of the provider body', async () => {
    const settings = { 'will-model-request': ['a', 'b'].map(pluginId => ({ pluginId, onFailure: 'allow' as const })) };
    const delivered: GhostControlPointData[] = [];
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async (_point, data) => { delivered.push(data); return { action: 'allow' }; } });
    const service = createTaskRuntimePlugins({ diagnose: vi.fn(), control, readSettings: () => settings, readRoute: async () => input.route,
      routeAvailable: async () => true, applyRoute: vi.fn(), changed: vi.fn() });
    const callback = (await service.prepare('task', 'message'))![MODEL_REQUEST_CONTROL]!;
    const requestIdentity = createModelRequestIdentity();
    const request = { model: 'm1', requestId: 'provider-value' };
    const result = await callback({ phase: 'payload', providerId: 'p', model: 'm1', request, requestIdentity });
    expect(delivered).toHaveLength(2);
    for (const payload of delivered) expect(payload).toMatchObject({ phase: 'payload', ...requestIdentity, request });
    expect(result.request).toEqual({ model: 'm1', requestId: 'provider-value' });
  });

  it('shares one request budget across select and payload and resets it for the next request', async () => {
    let clock = 0;
    const settings = { 'will-model-request': [{ pluginId: 'request', onFailure: 'allow' as const }] };
    const timeouts: number[] = [];
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, now: () => clock,
      screen: async (_point, _data, _target, timeoutMs) => { timeouts.push(timeoutMs!); clock += Math.min(600, timeoutMs!); return { action: 'allow' }; } });
    const service = createTaskRuntimePlugins({ diagnose: vi.fn(), control, readSettings: () => settings, readRoute: async () => input.route,
      routeAvailable: async () => true, applyRoute: vi.fn(), changed: vi.fn() });
    const options = await service.prepare('task', 'message');
    const callback = options![MODEL_REQUEST_CONTROL]!;
    await callback({ phase: 'select', providerId: 'p', model: 'm1' });
    await callback({ phase: 'payload', providerId: 'p', model: 'm1', request: { model: 'm1' } });
    await callback({ phase: 'select', providerId: 'p', model: 'm1' });
    expect(timeouts).toEqual([1000, 400, 1000]);
  });

  it('skips the select phase when only a default-on plugin is in play', async () => {
    const merged: RuntimePluginSettings = { 'will-model-request': [{ pluginId: 'opt', onFailure: 'skip-optimization' }] };
    const calls: string[] = [];
    const control = createRuntimePluginControl({ readSettings: () => merged, readTaskSettings: () => ({}),
      captureOwner: () => () => true,
      screen: async point => { calls.push(point); return { action: 'allow' as const }; } });
    const service = createTaskRuntimePlugins({ diagnose: vi.fn(), control, readSettings: () => merged, readRoute: async () => input.route,
      routeAvailable: async () => true, applyRoute: vi.fn(), changed: vi.fn() });
    const callback = (await service.prepare('task', 'message'))![MODEL_REQUEST_CONTROL]!;
    await expect(callback({ phase: 'select', providerId: 'p', model: 'm1' })).resolves.toEqual({});
    await callback({ phase: 'payload', providerId: 'p', model: 'm1', request: { model: 'm1' } });
    expect(calls).toEqual(['will-model-request']);
  });

  it('dispatches companion plugins in Pi payload and preserves an existing selection', async () => {
    let settings: RuntimePluginSettings | undefined;
    const screen = vi.fn<Parameters<typeof createRuntimePluginControl>[0]['screen']>(
      async (_point, _data, target) => ({
        action: 'transform', ghostId: target.pluginId, ghostName: 'Folder',
        request: { model: 'm1', input: 'rewritten' },
      }));
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, screen });
    const service = createTaskRuntimePlugins({
      diagnose: vi.fn(),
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
        diagnose: vi.fn(),
        control: () => f.control, readSettings: () => undefined,
        hasCompanionPayloadPlugins: () => granted, readCompanionPayloadTargets,
      });
      const onRequestIdentity = vi.fn();
      const send = async (sessionId: string, companionEligible: () => boolean = () => true) => {
        const identity = { sessionId, agentKind, providerId: 'p', companionEligible, onRequestIdentity } as const;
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
      expect(f.screen.mock.calls[0]?.[1]).toMatchObject({
        sessionId: 'main', phase: 'payload', request, requestId: expect.any(String), requestStartedAt: expect.any(Number),
      });
      expect(onRequestIdentity).toHaveBeenCalledTimes(1);
      expect(f.screen.mock.calls[0]?.[1]).toMatchObject(onRequestIdentity.mock.calls[0]![0]);

      f.screen.mockImplementationOnce(async () => {
        granted = false;
        return { action: 'transform', ghostId: 'folder', ghostName: 'Folder', request: rewritten };
      });
      expect(await send('main')).toBe(wireBody);
      expect(f.screen).toHaveBeenCalledTimes(2);
      const ids = f.screen.mock.calls.map(([, data]) => 'requestId' in data && data.requestId);
      expect(ids[1]).toEqual(expect.any(String));
      expect(ids[1]).not.toBe(ids[0]);
    },
  );

  it.each(['HTTP', 'WebSocket'] as const)('keeps the original %s request when child eligibility is revoked during transformation', async transport => {
    const settings: RuntimePluginSettings = { 'will-model-request': [{ pluginId: 'folder', onFailure: 'allow' }] };
    const request = { model: 'm1', input: 'original' };
    const raw = Buffer.from(JSON.stringify(request));
    const ctx = { reqId: 1, method: 'POST', url: '/v1/responses', headers: {} };
    const f = fixture(settings);
    let eligible = true;
    f.screen.mockImplementationOnce(async () => {
      eligible = false;
      return { action: 'transform', ghostId: 'folder', ghostName: 'Folder', request: { ...request, input: 'folded' } };
    });
    const policy = createRuntimeModelRequestProxyPolicy({ diagnose: vi.fn(), control: () => f.control, readSettings: () => settings });
    const identity = { sessionId: 'main', agentKind: 'codex' as const, requestEligible: () => eligible };
    if (transport === 'WebSocket') {
      expect(await policy.transformWebSocketModelRequest(raw, request, identity)).toBe(raw);
    } else {
      const decision = await policy.withScopedRuntimeModelRequestPolicy(null, identity, ctx);
      expect((await decision!.transformRequestBody!(raw, ctx)).body).toBe(raw);
    }
    expect(f.screen).toHaveBeenCalledOnce();
  });

  it('accepts an unknown child transform only after checking its declared readback tool and plugin instance', async () => {
    const settings: RuntimePluginSettings = { 'will-model-request': [{ pluginId: 'folder', onFailure: 'allow' }] };
    const request = { model: 'm1', input: 'original' };
    const rewritten = { ...request, input: 'folded' };
    const raw = Buffer.from(JSON.stringify(request));
    const f = fixture(settings);
    const policy = createRuntimeModelRequestProxyPolicy({ diagnose: vi.fn(), control: () => f.control, readSettings: () => settings });
    const check = vi.fn(async (instance: string, tool: string) => instance === 'folder-instance' && tool === 'read_original');
    const identity = { sessionId: 'main', agentKind: 'codex' as const, isReadbackAvailable: check };
    const send = () => policy.transformWebSocketModelRequest(raw, request, identity);
    f.screen.mockResolvedValueOnce({ action: 'transform', ghostId: 'folder-instance', ghostName: 'Folder', request: rewritten });
    expect(await send()).toBe(raw);
    expect(check).not.toHaveBeenCalled();
    f.screen.mockResolvedValueOnce({ action: 'transform', ghostId: 'other-instance', ghostName: 'Folder', request: rewritten, readbackTool: 'read_original' });
    expect(await send()).toBe(raw);
    f.screen.mockResolvedValueOnce({ action: 'transform', ghostId: 'folder-instance', ghostName: 'Folder', request: rewritten, readbackTool: 'read_original' });
    expect(JSON.parse((await send()).toString())).toEqual(rewritten);
    expect(check.mock.calls).toEqual([['other-instance', 'read_original'], ['folder-instance', 'read_original']]);
  });

  it('skips inherited defaults before and during managed ACP request preparation', async () => {
    const settings: RuntimePluginSettings = { 'will-model-request': [{ pluginId: 'default-plugin', onFailure: 'skip-optimization' }] };
    const request = { model: 'm1', input: 'original' };
    const rewritten = { model: 'm1', input: 'folded' };
    let granted = false;
    const screen = vi.fn(async () => ({ action: 'transform' as const, ghostId: 'folder', ghostName: 'Folder', request: rewritten }));
    const control = createRuntimePluginControl({
      readSettings: () => settings, readTaskSettings: () => undefined, captureOwner: () => () => true, screen,
    });
    const companionSettings = {
      hasCompanionPayloadPlugins: () => true,
      readCompanionPayloadTargets: async (id: string) => granted && id === 'main' ? [{
        pluginId: 'folder', onFailure: 'allow' as const,
        payloadScope: { grant: 'grant', isConversationCurrent: async () => true, isGrantCurrent: () => granted },
      }] : [],
    };
    const policy = createRuntimeModelRequestProxyPolicy({
      diagnose: vi.fn(),
      control: () => control, readSettings: () => settings, readTaskSettings: () => undefined,
      ...companionSettings,
    });
    const turns = createTaskRuntimePlugins({
      diagnose: vi.fn(),
      control, readSettings: () => settings, ...companionSettings,
      readRoute: async () => { throw new Error('Task runtime unavailable'); },
      managedAcpRequestSupported: async () => true,
      routeAvailable: vi.fn(), applyRoute: vi.fn(), changed: vi.fn(),
    });
    const send = (sessionId: string) => policy.prepareManagedModelRequest({
      sessionId, harnessId: 'sample:engine', providerId: 'fixture', companionEligible: () => true,
    }, request, new AbortController().signal);
    expect(await send('main')).toEqual({ kind: 'unchanged' });
    granted = true;
    await expect(turns.prepare('main', 'continue')).resolves.toEqual({});
    expect(await send('other')).toEqual({ kind: 'unchanged' });
    expect(screen).not.toHaveBeenCalled();
    const outcome = await send('main');
    expect(outcome).toMatchObject({ kind: 'transformed', request: rewritten });
    expect(screen).toHaveBeenCalledOnce();
    expect(screen).toHaveBeenCalledWith('will-model-request', expect.objectContaining({
      sessionId: 'main', phase: 'payload', route: { agentKind: 'acp', harnessId: 'sample:engine', providerId: 'fixture', model: 'm1' },
    }), expect.objectContaining({ pluginId: 'folder' }), expect.any(Number));
    granted = false;
    if (outcome.kind === 'transformed') expect(await outcome.isCurrent?.()).toBe(false);
  });

  it.each(['allow', 'skip-optimization'] as const)('discards a final managed rewrite after a task selection with %s is revoked', async onFailure => {
    let settings: RuntimePluginSettings | undefined = { 'will-model-request': [{ pluginId: 'task-plugin', onFailure }] };
    const request = { model: 'm1', input: 'original' };
    const rewritten = { model: 'm1', input: 'folded' };
    const onApplied = vi.fn();
    const control = createRuntimePluginControl({
      readSettings: () => settings, readTaskSettings: () => settings, captureOwner: () => () => true, onApplied,
      screen: async (_point, _data, target) => target.pluginId === 'folder'
        ? { action: 'transform', ghostId: 'folder', ghostName: 'Folder', request: rewritten }
        : { action: 'allow' },
    });
    const diagnose = vi.fn();
    const policy = createRuntimeModelRequestProxyPolicy({
      diagnose,
      control: () => control, readSettings: () => settings, readTaskSettings: () => settings,
      hasCompanionPayloadPlugins: () => true,
      readCompanionPayloadTargets: async () => [{
        pluginId: 'folder', onFailure: 'allow',
        payloadScope: { grant: 'grant', isConversationCurrent: async () => true, isGrantCurrent: () => true },
      }],
    });
    const outcome = await policy.prepareManagedModelRequest({
      sessionId: 'task', harnessId: 'sample:engine', providerId: 'fixture', companionEligible: () => true,
    }, request, new AbortController().signal);

    expect(outcome.kind).toBe('transformed');
    if (outcome.kind !== 'transformed') throw new Error('Expected rewritten model request');
    settings = undefined;
    await expect(outcome.isCurrent?.()).resolves.toBe(false);
    expect(onApplied).not.toHaveBeenCalled();
    expect(diagnose.mock.calls).toEqual([['payload', 'selection-changed']]);
  });

  it('reports budget exhaustion when the final managed companion check times out', async () => {
    vi.useFakeTimers();
    try {
      const diagnose = vi.fn();
      const readSettings = () => undefined;
      const control = createRuntimePluginControl({
        readSettings, captureOwner: () => () => true,
        screen: async () => ({
          action: 'transform', ghostId: 'folder', ghostName: 'Folder', request: { model: 'm1', input: 'folded' },
        }),
      });
      const isConversationCurrent = vi.fn<() => Promise<boolean>>()
        .mockResolvedValueOnce(true).mockImplementation(() => new Promise(() => {}));
      const policy = createRuntimeModelRequestProxyPolicy({
        diagnose, control: () => control, readSettings, hasCompanionPayloadPlugins: () => true,
        readCompanionPayloadTargets: async () => [{
          pluginId: 'folder', onFailure: 'allow',
          payloadScope: { grant: 'grant', isConversationCurrent, isGrantCurrent: () => true },
        }],
      });
      const outcome = await policy.prepareManagedModelRequest({
        sessionId: 'task', harnessId: 'sample:engine', providerId: 'fixture', companionEligible: () => true,
      }, { model: 'm1', input: 'original' }, new AbortController().signal);
      if (outcome.kind !== 'transformed') throw new Error('Expected rewritten model request');
      expect(diagnose).not.toHaveBeenCalled();
      const pending = outcome.isCurrent?.();
      await vi.advanceTimersByTimeAsync(1000);
      await expect(pending).resolves.toBe(false);
      expect(diagnose.mock.calls).toEqual([['payload', 'optimization-budget']]);
    } finally {
      vi.useRealTimers();
    }
  });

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
      const diagnose = vi.fn();
      const policy = createRuntimeModelRequestProxyPolicy({
        diagnose,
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
        expect(diagnose).not.toHaveBeenCalled();
      } else {
        expect(result.body).toBe(original);
        expect(diagnose.mock.calls).toEqual([['payload', 'selection-changed']]);
      }
    },
  );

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
    const runner = createModelRequestPayloadRunner({ diagnose: vi.fn(), control: () => control, readSettings: () => settings });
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

  it('skips the legacy harness support probe for a scoped-only non-Pi turn', async () => {
    const requestSupported = vi.fn(async () => { throw new Error('runtime profile no longer available'); });
    const service = createTaskRuntimePlugins({
      diagnose: vi.fn(),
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

  it('routes before send and composes request bodies using the same task policy', async () => {
    const f = fixture({ 'will-start-turn': [{ pluginId: 'router', onFailure: 'block' }],
      'will-model-request': [{ pluginId: 'editor', onFailure: 'allow' }] });
    f.screen.mockImplementation(async (point, data, target) => point === 'will-start-turn'
      ? { action: 'route', ghostId: target.pluginId, ghostName: 'Router', reason: '', route: { ...input.route, model: 'm2' } }
      : { action: 'transform', ghostId: target.pluginId, ghostName: 'Editor', request: { ...('request' in data ? data.request : {}), messages: null } });
    let route = input.route;
    const applyRoute = vi.fn(async (_id, next) => { route = next; });
    const service = createTaskRuntimePlugins({ diagnose: vi.fn(), control: f.control,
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

  it.each(['allow', 'skip', 'block'] as const)('settles a request transport failure using task policy: %s', async onFailure => {
    const settings = { 'will-model-request': [{ pluginId: 'editor', onFailure }] };
    const f = fixture(settings);
    const service = createTaskRuntimePlugins({ diagnose: vi.fn(), control: f.control,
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

  it.each(['recover', 'repeat', 'partial', 'incremental', 'other', 'sibling', 'blocks', 'rebound', 'media'] as const)('guards old Codex tool text before forwarding: %s', async mode => {
    const pluginId = mode === 'other' ? 'other' : '_root__tool-payload-fold';
    const settings: RuntimePluginSettings = { 'will-model-request': [{ pluginId, onFailure: 'skip-optimization' }] };
    const f = fixture(settings);
    const rootDir = mkdtempSync(join(tmpdir(), 'cindy-fold-guard-'));
    try {
      const runner = createModelRequestPayloadRunner({ diagnose: vi.fn(), control: () => f.control, readSettings: () => settings,
        readOwnerId: () => 'owner', rootDir, retention: createToolResultRetention() });
      const input = Array.from({ length: 44 }, (_, i) => ({
        type: 'function_call_output', call_id: 'c' + i, output: mode === 'blocks' ? [{ type: 'input_text', text: 't'.repeat(31990) }, { type: 'input_text', text: 'v'.repeat(10) }]
          : mode === 'media' ? [{ type: 'input_image', image_url: 't'.repeat(32000) }]
          : 't'.repeat(mode === 'sibling' || mode === 'rebound' ? 16000 : 32000),
      }));
      const request = { model: 'm', input, ...(mode === 'incremental' ? { previous_response_id: 'resp_x' } : {}) };
      const args = { sessionId: 's', request, route: { agentKind: 'codex' as const, providerId: 'p', model: 'm' } };
      const fold = (n: number) => ({ action: 'transform' as const, ghostId: pluginId, ghostName: 'Folder',
        request: { ...request, input: input.map((item, i) => i < n ? { ...item, output: '[folded]' } : item) } });
      if (mode === 'sibling' || mode === 'rebound') {
        f.screen.mockResolvedValueOnce(fold(40));
        expect((await runner.runPayload(args)).kind).toBe('transformed');
        if (mode === 'sibling') input[0] = { ...input[0]!, call_id: 'another' };
        f.screen.mockClear();
      }
      if (mode === 'recover') f.screen.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(fold(40));
      if (mode === 'partial') f.screen.mockResolvedValue(fold(10));
      const outcome = await runner.runPayload(args);
      if (mode === 'incremental' || mode === 'other' || mode === 'sibling' || mode === 'media') {
        expect(outcome.kind).toBe('unchanged');
        expect(f.screen).toHaveBeenCalledTimes(1);
      } else {
        expect(outcome.kind).toBe(mode === 'recover' ? 'transformed' : 'block');
        expect(f.screen).toHaveBeenCalledTimes(2);
        expect(f.screen.mock.calls[1]?.[1]).toMatchObject({ optimizationRecovery: true });
        if (outcome.kind === 'transformed') expect(outcome.request).not.toHaveProperty('optimizationRecovery');
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  const folder = '_root__tool-payload-fold';
  const foldSettings: RuntimePluginSettings = { 'will-model-request': [{ pluginId: folder, onFailure: 'skip-optimization' }] };
  it('renews the fold payload budget after five seconds of cumulative work in one turn', async () => {
    let now = 0;
    const waits: number[] = [];
    const control = createRuntimePluginControl({ readSettings: () => foldSettings, captureOwner: () => () => true, now: () => now,
      screen: async (_point, _data, _target, timeoutMs) => {
        waits.push(timeoutMs!);
        now += 600;
        return { action: 'allow' };
      } });
    control.beginTurn('task');
    const runner = createModelRequestPayloadRunner({ diagnose: vi.fn(), control: () => control, readSettings: () => foldSettings, readOwnerId: () => 'owner' });
    for (let i = 0; i < 12; i++) {
      const outcome = await runner.runPayload({ sessionId: 'task', route: input.route, request: { model: 'm1', messages: [] } });
      expect(outcome.kind).toBe('unchanged');
    }
    expect(waits).toEqual(Array(12).fill(1000));
  });

  const foldRoutes = [
    ['cc', 'anthropic'], ['pi', 'anthropic'], ['pi', 'chat'], ['pi', 'gemini'], ['pi', 'responses'], ['codex', 'responses'],
  ] as const;

  function foldWire(format: string, results: string[], cached = false) {
    const model = 'long';
    if (format === 'responses') return { model, input: results.map((output, i) => ({
      type: 'function_call_output', call_id: 'id' + i, output: [{ type: 'input_text', text: output }],
    })) };
    if (format === 'gemini') return { model, contents: results.map(output => ({
      role: 'user', parts: [{ functionResponse: { name: 'exec', response: { output } } }],
    })) };
    if (format === 'chat') return { model, messages: results.map((content, i) => ({
      role: 'tool', tool_call_id: 'id' + i, content,
    })) };
    return { model, messages: results.map((text, i) => ({
      role: 'user', content: [{ type: 'tool_result', tool_use_id: 'id' + i, content: [{ type: 'text', text }],
        ...(cached && i === results.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}) }],
    })) };
  }

  const retained = Array.from({ length: 44 }, (_, i) => ({ token: i.toString(16).padStart(16, '0'), chars: 9000, preview: 'x' }));
  const markers = retained.map(({ token }) => '__cindy_retained__:' + token);
  function foldVerdict(request: Record<string, unknown>) {
    return { action: 'transform' as const, ghostId: folder, ghostName: 'Folder', request };
  }

  it.each(foldRoutes)('recovers and blocks partial history loss before sending %s/%s', async (agentKind, format) => {
    const f = fixture(foldSettings);
    const rootDir = mkdtempSync(join(tmpdir(), 'cindy-fold-parity-'));
    try {
      const runner = createModelRequestPayloadRunner({ diagnose: vi.fn(), control: () => f.control, readSettings: () => foldSettings,
        readOwnerId: () => 'owner', rootDir, retention: createToolResultRetention() });
      const raw = agentKind === 'pi' ? markers : markers.map((_, i) => 'x'.repeat(9000) + i);
      const args = { sessionId: 's', route: { agentKind, providerId: 'p', model: 'long' },
        request: foldWire(format, raw), preRetained: agentKind === 'pi' ? retained : undefined };
      const folded = foldVerdict(foldWire(format, raw.map((v, i) => i < 40 ? '[folded]' : v)));
      f.screen.mockResolvedValueOnce(folded);
      expect((await runner.runPayload(args)).kind).toBe('transformed');
      f.screen.mockClear();
      f.screen.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(folded);
      expect((await runner.runPayload({ ...args, route: { ...args.route, providerId: 'second' } })).kind).toBe('transformed');
      expect(f.screen).toHaveBeenCalledTimes(2);
      expect(f.screen.mock.calls[1]?.[1]).toMatchObject({ optimizationRecovery: true });
      f.screen.mockClear();
      f.screen.mockResolvedValue(foldVerdict(foldWire(format, raw.map((v, i) => i < 4 ? '[folded]' : v))));
      expect((await runner.runPayload(args)).kind).toBe('block');
      expect(f.screen).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it.each(['cc', 'codex', 'ws'] as const)('stops unrecovered history at the %s proxy before forwarding', async mode => {
    const f = fixture(foldSettings);
    const rootDir = mkdtempSync(join(tmpdir(), 'cindy-fold-proxy-'));
    try {
      const policy = createRuntimeModelRequestProxyPolicy({ diagnose: vi.fn(), control: () => f.control, readSettings: () => foldSettings,
        retention: createToolResultRetention(), rootDir, readOwnerId: () => 'owner' });
      const identity = { sessionId: 's', agentKind: mode === 'cc' ? 'cc' as const : 'codex' as const, providerId: 'p' };
      const ctx = { reqId: 1, method: 'POST', url: mode === 'cc' ? '/v1/messages' : '/v1/responses', headers: {} };
      const wire = foldWire(mode === 'cc' ? 'anthropic' : 'responses', Array(44).fill('x'.repeat(32000)));
      const raw = Buffer.from(JSON.stringify(wire));
      const send = vi.fn();
      const forward = async () => {
        if (mode === 'ws') return send(await policy.transformWebSocketModelRequest(raw, wire, identity));
        const wrapped = policy.withRuntimeModelRequestPolicy(null, identity, ctx);
        return send(await wrapped!.transformRequestBody!(raw, ctx));
      };
      await expect(forward()).rejects.toMatchObject({ name: 'ProxyPluginAbortError', kind: 'block' });
      expect(send).not.toHaveBeenCalled();
      expect(f.screen).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it.each(foldRoutes)('keeps new text, recent results and updated calls out of the %s/%s watermark', async (agentKind, format) => {
    const f = fixture(foldSettings);
    const rootDir = mkdtempSync(join(tmpdir(), 'cindy-fold-growth-'));
    try {
      const runner = createModelRequestPayloadRunner({ diagnose: vi.fn(), control: () => f.control, readSettings: () => foldSettings,
        readOwnerId: () => 'owner', rootDir, retention: createToolResultRetention() });
      const send = (values: string[]) => runner.runPayload({ sessionId: 's', route: { agentKind, model: 'long', providerId: 'p' },
        request: { ...foldWire(format, values), instructions: 'i'.repeat(400000) } });
      const raw = markers.map((_, i) => 'x'.repeat(8000) + i);
      f.screen.mockResolvedValueOnce(foldVerdict(foldWire(format, raw.map(() => '[folded]'))));
      expect((await send(raw)).kind).toBe('transformed');
      const changed = raw.map((s, i) => i >= 40 ? 'r'.repeat(310000) : 'y' + s.slice(1));
      expect((await send(changed)).kind).toBe('unchanged');
      expect(f.screen).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it.each(foldRoutes)('catches a stalled first wave of 20 out of 34 old batches on %s/%s', async (agentKind, format) => {
    const f = fixture(foldSettings);
    const rootDir = mkdtempSync(join(tmpdir(), 'cindy-fold-wave-'));
    try {
      const runner = createModelRequestPayloadRunner({ diagnose: vi.fn(), control: () => f.control, readSettings: () => foldSettings,
        readOwnerId: () => 'owner', rootDir, retention: createToolResultRetention() });
      const raw = Array.from({ length: 106 }, (_, i) => String(i) + 'z'.repeat(12400));
      const route = { agentKind, model: 'long', providerId: 'p' };
      f.screen.mockResolvedValue(foldVerdict(foldWire(format, raw.map((text, i) => i < 60 ? '[folded]' : text))));
      const outcome = await runner.runPayload({ sessionId: 's', route, request: foldWire(format, raw) });
      expect(outcome.kind).toBe('block');
      expect(f.screen).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('keeps Pi history protection across turns and allows normal growth behind cache markers', async () => {
    const f = fixture(foldSettings);
    const service = createTaskRuntimePlugins({ diagnose: vi.fn(), control: f.control, readSettings: () => foldSettings,
      readRoute: async () => input.route, routeAvailable: async () => true, applyRoute: vi.fn(), changed: vi.fn() });
    const prepare = async (task: string) => (await service.prepare(task, 'message'))![MODEL_REQUEST_CONTROL]!;
    const cached = foldWire('anthropic', markers, true) as { model: string; messages: Array<Record<string, unknown>> };
    const request = { ...cached, messages: [...cached.messages, { role: 'user', content: [{ type: 'text', text: 'continue' }] }] };
    const payload = { phase: 'payload' as const, providerId: 'p', model: 'long', retained, request };
    const first = await prepare('pi');
    f.screen.mockResolvedValueOnce(foldVerdict(foldWire('anthropic', markers.map(() => '[folded]'), true)));
    await first(payload);
    const normal = await prepare('long');
    const long = { ...payload, retained: retained.map(r => ({ ...r, chars: 34000 })) };
    await expect(normal(long)).resolves.toMatchObject({ request: long.request });
    const next = await prepare('pi');
    f.screen.mockClear();
    await expect(next(payload)).rejects.toMatchObject({ action: 'block', pluginId: folder });
    expect(f.screen).toHaveBeenCalledTimes(2);
  });

  it.each(['cc', 'codex'] as const)('transforms oversized %s proxy requests and rehydrates untouched payloads byte-for-byte', async agentKind => {
    const settings = { 'will-model-request': [{ pluginId: 'folder', onFailure: 'skip-optimization' as const }] };
    const f = fixture(settings);
    const rootDir = mkdtempSync(join(tmpdir(), 'cindy-model-req-test-'));
    const retention = createToolResultRetention();
    try {
      const taskService = createTaskRuntimePlugins({
        diagnose: vi.fn(),
        control: f.control,
        readSettings: () => settings,
        readRoute: async () => ({ agentKind, providerId: 'p', model: 'm1' }),
        routeAvailable: async () => true,
        applyRoute: vi.fn(),
        changed: vi.fn(),
      });
      await expect(taskService.prepare('task-x', 'hello')).resolves.toEqual({});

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
        diagnose: vi.fn(),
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

  it.each(['allow', 'skip-optimization'] as const)('allows an ACP send without request control under optional policy %s', async onFailure => {
    const settings: RuntimePluginSettings = { 'will-model-request': [{ pluginId: 'folder', onFailure }] };
    const f = fixture(settings);
    const managedAcpRequestSupported = vi.fn(async () => false);
    const service = createTaskRuntimePlugins({
      diagnose: vi.fn(),
      control: f.control, readSettings: () => settings,
      readRoute: async () => { throw new Error('Task runtime unavailable'); },
      managedAcpRequestSupported,
      routeAvailable: vi.fn(), applyRoute: vi.fn(), changed: vi.fn(),
    });
    await expect(service.prepare('direct', 'hello')).resolves.toEqual({});
    expect(f.screen).not.toHaveBeenCalled();
    expect(managedAcpRequestSupported).not.toHaveBeenCalled();
  });

  it.each(['skip', 'block'] as const)('requires the managed ACP proxy for policy %s even with a default-on optimizer', async onFailure => {
    const settings: RuntimePluginSettings = { 'will-model-request': [
      { pluginId: 'default-plugin', onFailure: 'skip-optimization' }, { pluginId: 'guard', onFailure },
    ] };
    const f = fixture(settings);
    const managedAcpRequestSupported = vi.fn(async (id: string) => id === 'managed');
    const service = createTaskRuntimePlugins({
      diagnose: vi.fn(),
      control: f.control, readSettings: () => settings,
      readRoute: async () => { throw new Error('Task runtime unavailable'); },
      managedAcpRequestSupported,
      routeAvailable: vi.fn(), applyRoute: vi.fn(), changed: vi.fn(),
    });
    await expect(service.prepare('managed', 'hello')).resolves.toEqual({});
    await expect(service.prepare('standalone', 'hello')).rejects.toMatchObject({
      pluginId: 'guard', action: onFailure, failure: true, reason: 'unsupported-engine',
    });
    expect(f.screen).not.toHaveBeenCalled();
  });

  it.each(['allow', 'skip-optimization', 'skip', 'block'] as const)(
    'applies will-model-request policy when the engine has no runtime route: %s',
    async onFailure => {
      const settings = { 'will-model-request': [{ pluginId: 'folder', onFailure }] };
      const f = fixture(settings);
      const skipped = vi.fn();
      const requestSupported = vi.fn();
      const service = createTaskRuntimePlugins({
        diagnose: vi.fn(),
        control: f.control, readSettings: () => settings, readRoute: async () => null,
        requestSupported, routeAvailable: vi.fn(), applyRoute: vi.fn(), changed: vi.fn(), skipped,
      });
      const result = service.prepare('task-acp', 'hello');
      if (onFailure === 'allow' || onFailure === 'skip-optimization') {
        await expect(result).resolves.toEqual({});
        expect(skipped).toHaveBeenCalledExactlyOnceWith('task-acp', 'folder', 'unsupported-engine');
      } else {
        await expect(result).rejects.toMatchObject({ action: onFailure, failure: true, reason: 'unsupported-engine' });
        expect(skipped).not.toHaveBeenCalled();
      }
      expect(requestSupported).not.toHaveBeenCalled();
      expect(f.screen).not.toHaveBeenCalled();
    },
  );

  it('does not report a runtime route lookup exception as skipped request control', async () => {
    const settings = { 'will-model-request': [{ pluginId: 'folder', onFailure: 'skip-optimization' as const }] };
    const f = fixture(settings);
    const error = new Error('Account changed');
    const skipped = vi.fn();
    const service = createTaskRuntimePlugins({
      diagnose: vi.fn(),
      control: f.control, readSettings: () => settings, readRoute: async () => { throw error; },
      routeAvailable: vi.fn(), applyRoute: vi.fn(), changed: vi.fn(), skipped,
    });
    await expect(service.prepare('task', 'hello')).resolves.toEqual({});
    expect(skipped).not.toHaveBeenCalled();
    expect(f.screen).not.toHaveBeenCalled();
  });

  it.each(['allow', 'skip-optimization', 'skip', 'block'] as const)(
    'enforces will-model-request policy on direct Claude Code subscription routes: %s',
    async onFailure => {
      const settings = { 'will-model-request': [{ pluginId: 'guard', onFailure }] };
      const f = fixture(settings);
      const directService = createTaskRuntimePlugins({
        diagnose: vi.fn(),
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

      const requestSupported = vi.fn(async () => false);
      const implicitService = createTaskRuntimePlugins({
        diagnose: vi.fn(),
        control: f.control,
        readSettings: () => settings,
        readRoute: async () => ({ agentKind: 'cc', providerId: 'xd', model: 'claude-sonnet-4-6' }),
        requestSupported,
        routeAvailable: async () => true,
        applyRoute: vi.fn(),
        changed: vi.fn(),
      });
      const implicitResult = implicitService.prepare('task-cc-implicit', 'hello');
      requestSupported.mockRejectedValueOnce(new Error('Task runtime unavailable'));
      const probeFailure = implicitService.prepare('task-cc-unavailable', 'hello');
      if (onFailure === 'allow' || onFailure === 'skip-optimization') {
        await expect(implicitResult).resolves.toEqual({});
        await expect(probeFailure).resolves.toEqual({});
      } else {
        const expected = { action: onFailure, failure: true, reason: 'unsupported-engine' };
        await expect(implicitResult).rejects.toMatchObject(expected);
        await expect(probeFailure).rejects.toMatchObject(expected);
      }
    },
  );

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
      diagnose: vi.fn(),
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

      await runFor('session-1', [histA, histB, histC]);
      expect(seenTokens[1].slice(0, 2)).toEqual(firstTurnTokens);
      expect(retention.stats.entries).toBe(3);
      expect(retention.read(firstTurnTokens[0], 0, 8, 'owner-1').text).toBe('AAAAAAAA');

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
      diagnose: vi.fn(),
      control,
      readSettings: () => settings,
      readRoute: async () => input.route,
      routeAvailable: async () => true,
      applyRoute: vi.fn(),
      changed: vi.fn(),
    });

    expect(service.prepare('task-none', 'hello')).toBeUndefined();
    expect(warmSession).not.toHaveBeenCalled();

    settings = { 'did-tool-result': [{ pluginId: 'folder', onFailure: 'skip-optimization' }] };
    expect(service.prepare('task-tool', 'hello')).toBeUndefined();
    expect(warmSession).toHaveBeenCalledWith('task-tool');

    warmSession.mockClear();
    settings = { 'will-model-request': [{ pluginId: 'folder', onFailure: 'skip-optimization' }] };
    const pending = service.prepare('task-model', 'hello');
    expect(pending).toBeInstanceOf(Promise);
    expect(warmSession).toHaveBeenCalledWith('task-model');
    return pending;
  });



  it.each(['A', 'B'])('keeps in-flight originals while overlapping requests use %s', async secondChar => {
    const rootDir = mkdtempSync(join(tmpdir(), 'concurrent-retained-'));
    const retention = createToolResultRetention();
    const settings: RuntimePluginSettings = { 'will-model-request': [{ pluginId: 'folder', onFailure: 'allow' }] };
    const tokens: string[] = [];
    const releases: Array<() => void> = [];
    const screen = vi.fn(async (_point, data) => {
      const retained = (data as { retained?: Array<{ token: string }> }).retained;
      if (retained?.length) {
        tokens.push(retained[0].token);
        await new Promise<void>(resolve => { releases.push(resolve); });
      }
      return { action: 'allow' as const };
    });
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true, screen });
    const runner = createModelRequestPayloadRunner({ diagnose: vi.fn(), control: () => control, readSettings: () => settings,
      retention, rootDir, readOwnerId: () => 'owner', tokenSecret: 'concurrency-test' });
    const send = (text: string) => runner.runPayload({ sessionId: 'task', route: { agentKind: 'codex', providerId: 'p', model: 'm' },
      request: { model: 'm', messages: [{ role: 'user', content: text }] } });
    try {
      const first = send('A'.repeat(2_000_000));
      await vi.waitFor(() => expect(releases).toHaveLength(1));
      const second = send(secondChar.repeat(2_000_000));
      await vi.waitFor(() => expect(releases).toHaveLength(2));
      expect(retention.read(tokens[0], 0, 5, 'owner').text).toBe('AAAAA');
      expect(retention.read(tokens[1], 0, 5, 'owner').text).toBe(secondChar.repeat(5));
      releases[1]();
      await second;
      expect(retention.read(tokens[0], 0, 5, 'owner').text).toBe('AAAAA');
      releases[0]();
      await first;
      await send('short');
      expect(retention.stats.entries).toBe(0);
    } finally {
      for (const release of releases) release();
      retention.dropSession('task');
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('retains each session latest model request, prunes departed tokens, and skips over-cap writes before disk', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-latest-req-cap-'));
    const retention = createToolResultRetention({ maxEntries: 2, maxTotalBytes: 3_600_000 });
    const settings: RuntimePluginSettings = {
      'will-model-request': [{ pluginId: 'folder', onFailure: 'skip-optimization' }],
    };
    const seenTokens: string[][] = [];
    const f = fixture(settings);
    f.screen.mockImplementation(async (_point, data) => {
      const payload = data as { request: Record<string, unknown>; retained?: Array<{ token: string }> };
      seenTokens.push((payload.retained ?? []).map((item) => item.token));
      return { action: 'transform', ghostId: 'folder', ghostName: 'Folder', request: { ...payload.request, metadata: { tagged: true } } };
    });
    const policy = createRuntimeModelRequestProxyPolicy({
      diagnose: vi.fn(),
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

      await send('session-a', [m1, m2, m3, m4]);
      expect(retention.stats.entries).toBe(4);
      const [t1, t2, t3, t4] = seenTokens[0];
      expect(retention.read(t1, 0, 8, 'owner-1').text).toBe('11111111');
      expect(retention.read(t4, 0, 8, 'owner-1').text).toBe('44444444');

      const filesBeforeB = new Set(fs.readdirSync(rootDir));
      const outB = await send('session-b', [m1, m2, m3]);
      expect(outB.messages.map((m) => m.content)).toEqual([m1, m2, m3]);
      const filesAfterB = new Set(fs.readdirSync(rootDir));
      expect(filesAfterB.size).toBe(filesBeforeB.size);
      expect(retention.read(seenTokens[1][0], 0, 8, 'owner-1')).toEqual({ text: '', nextOffset: null, chars: 0 });
      expect(retention.read(t1, 0, 8, 'owner-1').text).toBe('11111111');

      const outA2 = await send('session-a', [m3, m4, m5]);
      expect(outA2.messages.map((m) => m.content)).toEqual([m3, m4, m5]);
      expect(retention.read(t1, 0, 8, 'owner-1')).toEqual({ text: '', nextOffset: null, chars: 0 });
      expect(retention.read(t2, 0, 8, 'owner-1')).toEqual({ text: '', nextOffset: null, chars: 0 });
      expect(fs.existsSync(path.join(rootDir, `${t1}.txt`))).toBe(false);
      expect(retention.read(t3, 0, 8, 'owner-1').text).toBe('33333333');
      expect(retention.read(seenTokens[2][2], 0, 8, 'owner-1').text).toBe('55555555');
      expect(retention.stats.entries).toBe(3);

      await send('session-a', ['short']);
      expect(retention.stats.entries).toBe(0);
      expect(fs.readdirSync(rootDir)).toEqual([]);
    } finally {
      retention.dropSession('session-a');
      retention.dropSession('session-b');
      rmSync(rootDir, { recursive: true, force: true });
    }
  });


  it('asks no default-on plugin in the select phase', () => {
    const merged: RuntimePluginSettings = { 'will-model-request': [{ pluginId: 'folder', onFailure: 'skip-optimization' }] };
    const screen = vi.fn(() => new Promise<never>(() => {}));
    const control = createRuntimePluginControl({ readSettings: () => merged, readTaskSettings: () => undefined,
      captureOwner: () => () => true, screen });
    const readData = vi.fn(async (): Promise<GhostControlPointData> => ({} as GhostControlPointData));
    expect(control.run('will-model-request', 'task-model', readData, async () => {},
      undefined, undefined, undefined, { taskSelectionOnly: true })).toBeUndefined();
    expect(readData).not.toHaveBeenCalled();
    expect(screen).not.toHaveBeenCalled();
  });

});
