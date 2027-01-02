import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { isSharedTaskPeer, sharedTaskHostPeer } from '@cindy/device-link';

import { describe, expect, it } from 'vitest';

const read = (relativePath: string): string =>
  readFileSync(resolve(__dirname, '..', relativePath), 'utf8').replace(/\r\n/g, '\n');

describe('remote Orca Worker creation context', () => {
  it('uses SSH-filtered candidates for remote-project models and provider selection', () => {
    const draft = read('features/cc-agent/NewMakerDraftRoute.tsx');
    const start = draft.indexOf('const selection = await loadSshSessionModelSelection(');
    const end = draft.indexOf('const newSession = await createSession(', start);
    expect(start).toBeGreaterThan(-1);
    const selection = draft.slice(start, end);
    expect(selection).toContain('providers: localProviders');
    const preferenceStart = draft.indexOf('const sshPreference = workdirBuiltinSshModelPreference(');
    expect(preferenceStart).toBeGreaterThan(-1);
    expect(preferenceStart).toBeLessThan(start);
    const preference = draft.slice(preferenceStart, start);
    expect(preference).toContain('agentKind: capabilityAgentKind');
    expect(preference).toContain('selectableWorkdirChoice');
    expect(selection).toContain('...sshPreference,');
    expect(selection).toContain('if (!selection.ok)');
    expect(selection).toContain('target.hostId');
    expect(read('components/settings/RemoteHostDetail.tsx')).toContain('loadSshSessionModelSelection(hostId)');
  });

  it('writes the SSH no-effort sentinel instead of omitting the session field', () => {
    const draft = read('features/cc-agent/NewMakerDraftRoute.tsx');
    const start = draft.indexOf('const newSession = await createSession(');
    const end = draft.indexOf('if (!newSession)', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(draft.slice(start, end)).toContain("effort: sshEffort ?? '',");
  });
  it('scopes capabilities and providers to the controlled device', () => {
    const popover = read('features/cc-agent/CreateWorkerPopover.tsx');

    expect(popover).toContain(
      'const catalogDeviceId = modelCatalogKey(deviceId, executionDeviceId ? executionCatalogHostDeviceId : catalogHostDeviceId);',
    );
    expect(popover).toContain("useAgentCapabilities(executionDeviceUnavailable ? null : 'claude-code', catalogDeviceId)");
    expect(popover).toContain("useAgentCapabilities(executionDeviceUnavailable ? null : 'codex', catalogDeviceId)");
    expect(popover).toContain('useDeviceProviders(executionDeviceUnavailable ? undefined : catalogDeviceId)');
    expect(popover).toContain('useModelPickerAgents(agent, catalogDeviceId, !executionDeviceUnavailable)');
    expect(popover).toContain(
      'providersUnsupported: deviceId ? remoteProviders.unsupported : false',
    );
    expect(popover).toContain('!remoteModelListBlocked');
  });

  it('blocks existing remote session sends while the model catalog is loading or failed', () => {
    const chatInput = read('components/new-chat/ChatInput.tsx');

    expect(chatInput).toContain('const remoteModelListStatus = resolveRemoteModelListStatus({');
    expect(chatInput).toContain("remoteModelListStatus !== 'ready'");
    expect(chatInput).toContain('if (remoteModelListBlocked) {');
    expect(chatInput).toContain('remoteModelListBlocked ||');

    const sendPreflightStart = chatInput.indexOf(
      'if (sshCodexSourceUnsupported && enforceConnectedSourceGate && !canAttemptBaselineRecovery) {',
    );
    const sendPreflightEnd = chatInput.indexOf(
      'const commentScreenshots = commentsForSend\n          .filter(hasBrowserCommentScreenshot)\n          .map((c) => c.screenshot);',
      sendPreflightStart,
    );
    expect(sendPreflightStart).toBeGreaterThan(-1);
    expect(sendPreflightEnd).toBeGreaterThan(sendPreflightStart);
    expect(chatInput.slice(sendPreflightStart, sendPreflightEnd)).toContain(
      '!(deviceLinkDeviceId && remoteProviders.unsupported)',
    );
  });

  it('passes the same device context through both Worker creation entry points', () => {
    const sessionView = read('features/cc-agent/CCAgentSessionView.tsx');
    const workerPanel = read('features/cc-agent/OrcaWorkerPanel.tsx');
    const workersTabBody = read(
      'features/right-sidebar/plugins/orca-workers/OrcaWorkersTabBody.tsx',
    );

    expect(sessionView).toContain('deviceId={remoteDeviceId}');
    expect(sessionView).toContain(
      "pluginEnginesEnabled={Boolean(remoteDeviceId || (session && !session.deviceLinkDeviceId)) && !session?.remoteHostId && !isSharedTaskPeer(remoteDeviceId ?? '')}",
    );
    expect(sessionView).toContain('projectSelectionEnabled={!!session && Boolean(remoteDeviceId || !session.deviceLinkDeviceId) && !session.remoteHostId}');
    expect(workerPanel).toContain('deviceId={deviceId ?? undefined}');
    expect(workerPanel).toContain('projectSelectionEnabled={deviceId !== undefined}');
    expect(workerPanel).toContain(
      "pluginEnginesEnabled={deviceId !== undefined && !sshRemote && !isSharedTaskPeer(deviceId ?? '')}",
    );
    expect(workersTabBody).toContain('deviceId: ctx.deviceLinkDeviceId');
  });

  it.each([
    [undefined, {}, true],
    ['peer', { deviceLinkDeviceId: 'peer' }, true],
    ['peer', undefined, false],
    [undefined, undefined, false],
    [undefined, { deviceLinkDeviceId: 'peer' }, false],
    ['peer', { remoteHostId: 'ssh' }, false],
    [undefined, { remoteHostId: 'ssh' }, false],
    [sharedTaskHostPeer('st-1', 'peer'), {}, false],
  ] as const)('gates execution devices in existing session %s / %j: %s', (remoteDeviceId, session, expected) => {
    const sessionView = read('features/cc-agent/CCAgentSessionView.tsx');
    const expression = sessionView.match(/executionDevicesEnabled=\{([^}]+)\}/)?.[1];
    expect(expression).toBeDefined();
    expect(runInNewContext(expression!, { remoteDeviceId, session, isSharedTaskPeer })).toBe(expected);
  });

  it('never uses the controller API key to gate a remote model row', () => {
    const selector = read('components/new-chat/ModelSelector.tsx');

    expect(selector).toContain('if (!deviceId) {');
    expect(selector).toContain('if (subscriptionDirectDisabledReason(id)) return true;');
    expect(selector).toContain("if (isCustomRoutedProvider(provider)) return false;");
    expect(selector).toContain('return isCodexGatewayWireModel(id) && !hasSavedKey;');
    expect(selector).toContain("if (remoteModelListStatus !== 'ready') return true;");
    expect(selector).toContain('const rowAgentKind = rowAgent ?? resolveVisibleModelAgentKind({');
    expect(selector).toContain('providerOffersModel(provider, id, rowAgentKind)');
  });
});
