import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { reconcileSshDirectory, SshHostOwnershipConflictError } from '../remoteSshReloadCore.js';
import type { HostConfig, HostSnapshot } from '@cindy/maker-remote-ssh';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(resolve(__dirname, '..', 'index.ts'), 'utf8').replace(/\r\n?/g, '\n');

function handlerBody(channel: string, nextChannel: string): string {
  const start = source.indexOf(`ipcMain.handle(REMOTE_SSH_INVOKE.${channel}`);
  const end = source.indexOf(`ipcMain.handle(REMOTE_SSH_INVOKE.${nextChannel}`, start + 1);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

function sharedHostBody(operation: 'add' | 'update' | 'remove'): string {
  const start = source.indexOf(`export async function ${operation}RemoteSshHost(`);
  const end = source.indexOf('\nexport ', start + 1);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}
const addHostBody = () => sharedHostBody('add');

describe('remote SSH managed-host mutation contract', () => {
  it('validates the app renderer before remote Codex discovery can start a daemon', () => {
    const body = handlerBody('LIST_CODEX_MODELS', 'CHECK_CODEX_AUTH');
    const guard = body.indexOf('assertTrustedAppRendererEvent(event);');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(body.indexOf('readSshCodexModelList(args, listSshCodexProviders)'));
  });
  it.each([
    ['LIST', 'RELOAD_CONFIG'],
    ['RELOAD_CONFIG', 'ADD'],
  ])('%s validates the app renderer before reading SSH config', (channel, nextChannel) => {
    const body = handlerBody(channel, nextChannel);
    const guard = body.indexOf('assertTrustedAppRendererEvent(event);');
    const read = Math.min(
      ...[
        body.indexOf('ensureHydrated()'),
        body.indexOf('hydrateRemoteHosts()'),
        body.indexOf('reloadRemoteSshConfig()'),
      ].filter((index) => index >= 0),
    );
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(read);
  });

  it('ADD validates the app renderer before delegating to the shared add flow', () => {
    const body = handlerBody('ADD', 'UPDATE');
    const guard = body.indexOf('captureLocalSshDocument(event, assertTrustedAppRendererEvent)');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(body.indexOf('return addRemoteSshHost(rawHost, () => assertSshDocument(document), () => assertSshOwner(document));'));
  });

  it.each([
    ['UPDATE', 'REMOVE', 'updateRemoteSshHost(rawHost, {}, () => assertSshDocument(document), () => assertSshOwner(document))'],
    ['REMOVE', 'CONNECT', 'removeRemoteSshHost(args, () => assertSshDocument(document), () => assertSshOwner(document))'],
  ])('%s validates the app renderer before delegating', (channel, nextChannel, call) => {
    const body = handlerBody(channel, nextChannel);
    const guard = body.indexOf('captureLocalSshDocument(event, assertTrustedAppRendererEvent)');
    const delegation = body.indexOf(`return ${call};`);
    expect(guard).toBeGreaterThan(-1);
    expect(delegation).toBeGreaterThan(guard);
  });

  it.each([
    ['STAT_REMOTE_PATH', 'MKDIR_P_REMOTE'],
    ['MKDIR_P_REMOTE', 'SET_AUTO_CONNECT'],
    ['LIST_REMOTE_DIR', 'CC_MGR_FORCE_UPGRADE'],
  ])('%s preserves typed IPC errors before wrapping command failures', (channel, nextChannel) => {
    const body = handlerBody(channel, nextChannel);
    expect(body).toContain('if (isIpcError(err)) throw err;');
  });

  it('serializes add, update, and remove with config reloads', () => {
    expect(source).toContain('remoteHostHydrationQueue.run(() => withSshDirectoryWriterLock(work));');
    for (const operation of ['add', 'update', 'remove'] as const) {
      expect(sharedHostBody(operation)).toContain('return runSshDirectoryWrite(async () => {');
    }
  });

  it('does not disconnect existing aliases when an add write or refresh fails', async () => {
    const body = addHostBody();
    const hostWrite = body.indexOf('await addManagedHostWithInclude(');
    const hydrate = body.indexOf('await hydrateRemoteHostsUnqueued(new Set(), true, new Set([cfg.id]));');
    const reloadError = body.indexOf("throwReloadRequired('新主机'");

    expect(hostWrite).toBeGreaterThan(-1);
    expect(hydrate).toBeGreaterThan(hostWrite);
    expect(reloadError).toBeGreaterThan(hydrate);
    expect(body).not.toContain('invalidateHostRuntimeState(');
    expect(body).not.toContain('.disconnect(');
    const invalidate = vi.fn();
    const pool = { list: () => [{ config: { id: 'existing' } } as HostSnapshot], hydrate: vi.fn() };
    await expect(reconcileSshDirectory([], pool, invalidate, () => {}, {
      preserveExistingEndpoints: true, requiredManagedAliases: new Set(), alreadyInvalidated: new Set(),
    })).rejects.toThrow('existing aliases');
    expect(invalidate).not.toHaveBeenCalled();
    expect(pool.hydrate).not.toHaveBeenCalled();
  });

  it('checks ownership before publishing a hydrated pool and rolls back add conflicts', async () => {
    const pool = { list: () => [], hydrate: vi.fn() };
    const invalidate = vi.fn();
    await expect(reconcileSshDirectory([{ id: 'unmanaged', managedByCindy: false } as HostConfig], pool,
      invalidate, () => {}, { requiredManagedAliases: new Set(['unmanaged']), alreadyInvalidated: new Set(), preserveExistingEndpoints: true },
    )).rejects.toBeInstanceOf(SshHostOwnershipConflictError);
    expect(invalidate).not.toHaveBeenCalled();
    expect(pool.hydrate).not.toHaveBeenCalled();
    const body = addHostBody();
    const hydrate = body.indexOf('await hydrateRemoteHostsUnqueued(new Set(), true, new Set([cfg.id]));');
    const rollback = body.indexOf('await addReceipt.rollback();');
    const prefs = body.indexOf('patchSshHostPrefOrThrow(cfg.id');
    expect(rollback).toBeGreaterThan(hydrate);
    expect(rollback).toBeLessThan(prefs);
    expect(body).toContain('instanceof SshHostOwnershipConflictError');
  });

  it('rejects external connection-field edits and writes before invalidating an owned endpoint', () => {
    const body = sharedHostBody('update');
    const diskRead = body.indexOf('const latest = await readLatestSshConfigOrThrow();');
    const readOnlyGuard = body.indexOf('if (!latestHost?.managedByCindy)');
    const write = body.indexOf('await updateManagedHostFields(');
    const invalidate = body.indexOf('await invalidateHostRuntimeState(input.id);');
    const hydrate = body.indexOf('await hydrateRemoteHostsUnqueued(new Set([input.id]));');

    expect(diskRead).toBeGreaterThan(-1);
    expect(readOnlyGuard).toBeGreaterThan(diskRead);
    expect(readOnlyGuard).toBeLessThan(write);
    expect(body).toContain('managedWriteTokenOrThrow(latest)');
    expect(body).toContain('managedSshConfigPath, managedWriteToken!');
    expect(write).toBeLessThan(invalidate);
    expect(invalidate).toBeLessThan(hydrate);
  });

  it('writes a remove before disconnecting the target and never deletes external hosts', () => {
    const body = sharedHostBody('remove');
    const diskRead = body.indexOf('const latest = await readLatestSshConfigOrThrow();');
    const ownershipGuard = body.indexOf('if (!latestHost?.managedByCindy)');
    const write = body.indexOf('await removeManagedHost(');
    const invalidate = body.indexOf('await invalidateHostRuntimeState(id);');
    const hydrate = body.indexOf('await hydrateRemoteHostsUnqueued(new Set([id]));');

    expect(diskRead).toBeGreaterThan(-1);
    expect(ownershipGuard).toBeGreaterThan(diskRead);
    expect(ownershipGuard).toBeLessThan(write);
    expect(body).toContain('const managedWriteToken = managedWriteTokenOrThrow(latest);');
    expect(body).toContain('managedSshConfigPath, managedWriteToken');
    expect(write).toBeLessThan(invalidate);
    expect(invalidate).toBeLessThan(hydrate);
  });

  it('uses managed ownership instead of the legacy manual source marker', () => {
    const mutationSource = ['add', 'update', 'remove'].map(op => sharedHostBody(op as 'add' | 'update' | 'remove')).join('\n');
    expect(mutationSource).not.toContain("source === 'manual'");
    expect(mutationSource).toContain('managedByCindy');
  });
});
