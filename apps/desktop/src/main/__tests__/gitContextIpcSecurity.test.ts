import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const ipcSource = readFileSync(new URL('../git-context/ipc.ts', import.meta.url), 'utf8');
const coreSource = readFileSync(new URL('../git-context/gitContextCore.ts', import.meta.url), 'utf8');

describe('git-context remote IPC security contract', () => {
  it('guards local SSH probes before any session lookup or host connection', () => {
    const guard = ipcSource.indexOf('assertTrustedAppRendererEvent(event);');
    const sessionResolution = ipcSource.indexOf('gitContextCore!.getForSession(payload)');

    expect(ipcSource).toContain('if (requestedRemoteHostId !== null && !deviceLinkInvoke)');
    expect(coreSource).toContain('if (deviceLinkInvoke || parsed.requestedRemoteHostId)');
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(sessionResolution).toBeGreaterThan(guard);
  });

  it('keeps device-link invokes on their async-context authorization path', () => {
    expect(ipcSource).toContain('if (requestedRemoteHostId !== null && !deviceLinkInvoke)');
    expect(ipcSource).toContain('const deviceLinkInvoke = isDeviceLinkInvoke();');
  });

  it('keeps find-linked-worktree local-only, sender-guarded, and sessionId-validated', () => {
    const handler = ipcSource.indexOf('GIT_CONTEXT_INVOKE.FIND_LINKED_WORKTREE');
    const deviceNull = ipcSource.indexOf('if (isDeviceLinkInvoke()) return null;', handler);
    const guard = ipcSource.indexOf('assertTrustedAppRendererEvent(event);', handler);
    const requireId = ipcSource.indexOf("requireString(obj?.sessionId, 'sessionId')", handler);
    expect(ipcSource).toContain("FIND_LINKED_WORKTREE: 'git-context:find-linked-worktree'");
    expect(handler).toBeGreaterThanOrEqual(0);
    expect(deviceNull).toBeGreaterThan(handler);
    expect(guard).toBeGreaterThan(deviceNull);
    expect(requireId).toBeGreaterThan(guard);
  });

  it('fails closed when device-link PR refs lookup is unavailable and restricts forceRefresh to trusted local callers', () => {
    const lookup = ipcSource.indexOf('const refs = await listPrRefs(remoteSessionId);');
    const clear = ipcSource.indexOf('return [];', lookup);
    const statusQuery = ipcSource.indexOf(
      'const statuses = await prStatusService!.getStatuses(parsed, {',
    );
    const remoteOption = ipcSource.indexOf('remote: remoteSessionId !== null,', statusQuery);
    const forceRefreshDecl = ipcSource.indexOf('const forceRefresh =');
    const forceRefreshGuard = ipcSource.indexOf('assertTrustedAppRendererEvent(event);', forceRefreshDecl);

    expect(ipcSource).toContain("log.warn('remote PR refs lookup failed (fail closed)'");
    expect(ipcSource).toContain('!remoteSessionId &&');
    expect(lookup).toBeGreaterThanOrEqual(0);
    expect(clear).toBeGreaterThan(lookup);
    expect(statusQuery).toBeGreaterThan(clear);
    expect(remoteOption).toBeGreaterThan(statusQuery);
    expect(forceRefreshDecl).toBeGreaterThanOrEqual(0);
    expect(forceRefreshGuard).toBeGreaterThan(forceRefreshDecl);
  });

  it('isolates remote controller watch/unwatch refcounts and hooks permanent controller release', () => {
    const watchHandler = ipcSource.indexOf('GIT_CONTEXT_INVOKE.WATCH');
    const unwatchHandler = ipcSource.indexOf('GIT_CONTEXT_INVOKE.UNWATCH');
    expect(watchHandler).toBeGreaterThanOrEqual(0);
    expect(unwatchHandler).toBeGreaterThan(watchHandler);
    expect(ipcSource).toContain('onDeviceLinkControllerReleased');
    expect(ipcSource).toContain('gitContextCore?.releaseController(peer)');
    expect(ipcSource).toContain('gitContextCore?.releaseAllControllers()');
    expect(ipcSource.indexOf('watchForController(controllerId, target, consumer, {', watchHandler)).toBeGreaterThan(watchHandler);
    expect(ipcSource.indexOf('unwatchForController(controllerId, target, consumer)', unwatchHandler)).toBeGreaterThan(unwatchHandler);
    expect(ipcSource).not.toContain("?? 'local'");
  });

  it('requires controller context and owner directory scope for device-link git context calls', () => {
    expect(ipcSource).toContain('function requireDeviceLinkControllerId(): string');
    expect(ipcSource).toContain("const target = await requireDeviceOwnedGitDirectory(requireString(workdir, 'workdir'));");
    expect(ipcSource).toContain('authorizeGitDir: createDeviceGitRereadAuthorizer(target)');
    expect(ipcSource).toContain('if (deviceLinkInvoke) requireDeviceLinkControllerId();');
    expect(ipcSource).toContain('authorizeGitDir: (gitDir) => authorizeDeviceGitDir(scope, gitDir)');
  });
});
