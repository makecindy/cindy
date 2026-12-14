import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import { isValidGhostId } from '../../../shared/ghost.js';
import { isPluginInstanceKey } from '../../../shared/pluginIdentity.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

const TRUSTED_SENDER_CHANNELS = [
  'ghosts:install',
  'ghosts:install-github-release',
  'ghosts:update',
  'ghosts:inspect',
  'ghosts:uninstall',
  'ghosts:export',
  'ghosts:set-enabled',
  'ghosts:restore-builtin',
  'ghosts:mark-used',
] as const;

function handlerBlock(source: string, channel: string): string {
  const start = source.indexOf(`ipcMain.handle('${channel}'`);
  expect(start, `handler for ${channel} not found`).toBeGreaterThan(-1);
  const end = source.indexOf('\n  });', start);
  expect(end, `handler block for ${channel} has no terminator`).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('高权限 ghost IPC 的来源闸(源码契约)', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');

  it('keeps task permission retry behind the trusted Host sender gate', () => {
    const block = handlerBlock(source, 'ghosts:request-task-approval');
    expect(block.indexOf('assertTrustedAppRendererEvent(event)')).toBeLessThan(block.indexOf('requestPluginTaskApproval'));
    expect(block).toContain('requireGhostAvailableForActiveSession(id)');
    expect(block).toContain("purpose: 'task-capability'");
  });

  it('uses the specific capability requested by the settings IPC, with tasks only as the legacy default', async () => {
    const load = createGhostProductionCallbacks<{
      requestApproval(event: unknown, id: string, capability?: unknown): Promise<{ granted: boolean }>;
    }>({ callbacks: { requestApproval: ['ipcMain.handle', 'ghosts:request-task-approval'] } });
    const sender = { isDestroyed: () => false };
    const event = { sender };
    const confirm = vi.fn(async () => true);
    const requestPluginTaskApproval = vi.fn(async (
      _id: string, isCurrent: () => boolean, prompt: (facts: unknown) => Promise<boolean>,
      _explicit: boolean, capability: string,
    ) => isCurrent() && await prompt({ capability }));
    const { requestApproval } = load({
      assertTrustedAppRendererEvent: (candidate: unknown) => {
        if (candidate !== event) throw new Error('UNTRUSTED');
      },
      requireGhostAvailableForActiveSession: vi.fn(),
      throwIpcError: (code: string) => { throw new Error(code); },
      requestPluginTaskApproval,
      createWindowGhostInstallConsentPrompt: () => confirm,
      broadcastGhostsChanged: vi.fn(),
      getGhostManager: () => ({ list: () => [] }),
    });
    for (const [input, expected] of [
      ['checks', 'checks'], ['observe', 'observe'], ['companions', 'companions'], [undefined, 'tasks'],
    ] as const) {
      await expect(requestApproval(event, 'example', input)).resolves.toEqual({ granted: true });
      expect(requestPluginTaskApproval).toHaveBeenLastCalledWith('example', expect.any(Function), expect.any(Function), true, expected);
      expect(confirm).toHaveBeenLastCalledWith(expect.objectContaining({ purpose: 'task-capability', facts: { capability: expected } }));
    }
    await expect(requestApproval(event, 'example', 'delegation')).rejects.toThrow('INVALID_PARAMS');
    await expect(requestApproval({ sender }, 'example', 'checks')).rejects.toThrow('UNTRUSTED');
    expect(requestPluginTaskApproval).toHaveBeenCalledTimes(4);
  });

  for (const channel of TRUSTED_SENDER_CHANNELS) {
    it(`${channel} 断言 assertTrustedAppRendererEvent 且不吞 sender`, () => {
      const block = handlerBlock(source, channel);
      expect(block, `${channel} 缺 assertTrustedAppRendererEvent`).toContain(
        'assertTrustedAppRendererEvent(event)',
      );
      expect(
        /ipcMain\.handle\([^,]+,\s*(?:async\s*)?\(\s*_event\b/.test(block),
        `${channel} 用 _event 忽略了来源,无法校验 sender`,
      ).toBe(false);
    });
  }

  it('keeps recommendation snapshots behind the trusted app frame check', () => {
    const start = source.indexOf("ipcMain.on('ghosts:recommendations'");
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start, source.indexOf('\n  });', start));
    expect(block).toMatch(/if \(!isTrustedAppRendererEvent\(event\)\)\s*\{\s*event.returnValue = empty;\s*return;/);
    expect(block.indexOf('isTrustedAppRendererEvent')).toBeLessThan(
      block.indexOf('readGhostRecommendationEntries'),
    );
  });

  it('binds runtime replacement to the live logic sender, never a payload plugin id', () => {
    const block = handlerBlock(source, 'ghost-pipe:send');
    const updateStart = block.indexOf("if (type === 'recommendations-update')");
    expect(updateStart).toBeGreaterThan(-1);
    const beforeUpdate = block.slice(0, updateStart);
    expect(beforeUpdate).toContain('ghostIdForLogicWebContents(event.sender.id)');
    expect(beforeUpdate).toContain('requireGhostAvailableForActiveSession(id)');
    const update = block.slice(updateStart, block.indexOf("if (type === 'tool-result')"));
    expect(update).toContain('!ghost.enabled');
    expect(update).toContain('replaceGhostRecommendations(id,');
    expect(update).not.toMatch(/payload\.(?:id|ghostId)/);
  });
  it('accepts an organization instance key when acknowledging a retirement', () => {
    const block = handlerBlock(source, 'ghosts:acknowledge-retirement');
    expect(block).toContain('isPluginInstanceKey(id)');
    expect(block).not.toContain('isValidGhostId(id)');
    expect(isPluginInstanceKey('_ns__acme__x')).toBe(true);
    expect(isValidGhostId('_ns__acme__x')).toBe(false);
  });

});
