import { describe, expect, it, vi } from 'vitest';
import { providerShareGuestPeer } from '@cindy/device-link';
import type { InteractionRequest } from '@cindy/maker-core';

import {
  PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL,
  PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE,
} from '../../../shared/providerShareCredentialConsent.js';
import {
  isDeviceLinkInvoke,
  runDeviceLinkInvokeContext,
} from '../../device-link/invoke-context.js';
import { registerSharedProviderTrustAction } from '../../remote-agent/controller/sharedProviderTrustActions.js';
import { PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE } from '@cindy/maker-shared/interaction';
import {
  assertPluginInstallAlwaysAllowDecisionOrigin,
  assertResolveInteractionOrigin,
  completeSharedProviderTrustDecision,
} from '../interactionResolveOrigin.js';

function fromDeviceLink(decision: unknown, desktopOnlyConfirmationPending = false): void {
  runDeviceLinkInvokeContext(
    { controllerDeviceId: 'controller-1', channel: 'maker:resolve-interaction' },
    () => assertResolveInteractionOrigin(decision, desktopOnlyConfirmationPending),
  );
}

describe('resolve interaction source boundary', () => {
  it('allows same-account remote issue decisions only for a real pending issue, preserving other host gates', () => {
    runDeviceLinkInvokeContext(
      { controllerDeviceId: 'controller-1', channel: 'maker:resolve-interaction' },
      () => {
        expect(() => assertResolveInteractionOrigin({ kind: 'issue_confirm', confirmed: true }, false, true)).not.toThrow();
        expect(() => assertResolveInteractionOrigin({ kind: 'issue_confirm', confirmed: false }, false, true)).not.toThrow();
        expect(() => assertResolveInteractionOrigin({ kind: 'issue_confirm' }, true, true)).toThrow('PERMISSION_DENIED');
      },
    );
  });

  it('allows same-account remote ghost_grant_confirm decisions only for a real pending grant, preserving desktop-only gates', () => {
    runDeviceLinkInvokeContext(
      { controllerDeviceId: 'controller-1', channel: 'maker:resolve-interaction' },
      () => {
        expect(() => assertResolveInteractionOrigin({ kind: 'ghost_grant_confirm', confirmed: true }, false, false, true)).not.toThrow();
        expect(() => assertResolveInteractionOrigin({ kind: 'ghost_grant_confirm', confirmed: false }, false, false, true)).not.toThrow();
        expect(() => assertResolveInteractionOrigin({ kind: 'ghost_grant_confirm', confirmed: true, allowDirs: true }, false, false, true)).not.toThrow();
        expect(() => assertResolveInteractionOrigin({ kind: 'ghost_grant_confirm' }, false, false, true)).toThrow('INVALID_PARAMS');
        expect(() => assertResolveInteractionOrigin({ kind: 'ghost_grant_confirm', confirmed: 'yes' }, false, false, true)).toThrow('INVALID_PARAMS');
        expect(() => assertResolveInteractionOrigin({ kind: 'ghost_grant_confirm', confirmed: true, allowDirs: 'yes' }, false, false, true)).toThrow('INVALID_PARAMS');
        expect(() => assertResolveInteractionOrigin({ kind: 'permission', confirmed: true }, false, false, true)).toThrow('INVALID_PARAMS');
        expect(() => assertResolveInteractionOrigin({ kind: 'ghost_grant_confirm', confirmed: true }, true, false, true)).toThrow('PERMISSION_DENIED');
        expect(() => assertResolveInteractionOrigin({ kind: 'ghost_grant_confirm', confirmed: true }, false, false, false)).toThrow('PERMISSION_DENIED');
      },
    );
  });
  it.each([
    { kind: 'permission', behavior: 'allow' },
    { kind: 'ask_user_question', answers: { provider: 'brave' } },
    { kind: 'plan_review', behavior: 'allow' },
    { kind: 'plugin_setup', action: 'cancel' },
  ])('keeps remote $kind decisions available', (decision) => {
    expect(() => fromDeviceLink(decision)).not.toThrow();
  });

  it.each([
    { kind: 'plugin_setup', action: 'run_action', actionId: 'oauth:account' },
    { kind: 'plugin_setup' },
  ])('rejects remote plugin setup before command parsing', (decision) => {
    expect(() => fromDeviceLink(decision)).toThrow(
      '[PERMISSION_DENIED] plugin setup actions must be completed on the controlled Desktop',
    );
  });

  it.each([
    { kind: 'issue_confirm', confirmed: true },
    { kind: 'rename_sessions_confirm', confirmed: true },
    { kind: 'ghost_grant_confirm', confirmed: true },
  ])('rejects remote Desktop-only $kind decisions', (decision) => {
    expect(() => fromDeviceLink(decision)).toThrow(
      '[PERMISSION_DENIED] desktop-only confirmations must be completed on the controlled Desktop',
    );
  });

  it('rejects a remote decision by pending request ownership even when its payload has no kind', () => {
    expect(() => fromDeviceLink({ confirmed: true }, true)).toThrow(
      '[PERMISSION_DENIED] desktop-only confirmations must be completed on the controlled Desktop',
    );
  });

  it('keeps desktop-only permission approval available to the local owner', () => {
    const decision = { kind: 'permission', behavior: 'allow' };
    expect(() => fromDeviceLink(decision, true)).toThrow('PERMISSION_DENIED');
    expect(() => assertResolveInteractionOrigin(decision, true)).not.toThrow();
  });

  it.each([
    { kind: 'plugin_setup', action: 'run_action', actionId: 'oauth:account' },
    { kind: 'issue_confirm', confirmed: true },
    { kind: 'rename_sessions_confirm', confirmed: true },
    { kind: 'ghost_grant_confirm', confirmed: true },
  ])('keeps the same $kind decision available to the trusted local Renderer', (decision) => {
    expect(isDeviceLinkInvoke()).toBe(false);
    expect(() => assertResolveInteractionOrigin(decision)).not.toThrow();
  });

  it('rejects remote ask_user_question image attachments and caller-supplied images while keeping local attachments allowed', () => {
    const decision = {
      kind: 'ask_user_question',
      answers: {},
      attachments: [{ id: '1', category: 'image', url: `cindy-media://blobs/${'a'.repeat(64)}.png`, mimeType: 'image/png' }],
    };
    expect(() => fromDeviceLink(decision)).toThrow(
      '[PERMISSION_DENIED] question image attachments are only supported on the local Desktop',
    );
    expect(() =>
      fromDeviceLink({
        kind: 'ask_user_question',
        answers: {},
        images: [{ url: `cindy-media://blobs/${'b'.repeat(64)}.png`, mimeType: 'image/png' }],
      }),
    ).toThrow(
      '[PERMISSION_DENIED] question image attachments are only supported on the local Desktop',
    );
    expect(isDeviceLinkInvoke()).toBe(false);
    expect(() => assertResolveInteractionOrigin(decision)).not.toThrow();
  });

  it('enforces origin, pending state, and pre-accept persistence for shared-provider trust decisions', async () => {
    const trustDecision = {
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: [PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE],
    };
    const pendingEntry: { sessionId: string; request: InteractionRequest } = {
      sessionId: 's-1',
      request: {
        kind: 'permission',
        requestId: 'req-trust-1',
        toolName: 'Read',
        input: { file_path: '/project/.env' },
        metadata: {
          hostOwnedConfirmation: 'shared_provider_credential',
          sharedProviderOwnerName: 'Li Yi',
        },
        suggestions: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL, PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE],
      },
    };
    const assertTrustedLocalRenderer = vi.fn();

    await expect(completeSharedProviderTrustDecision({
      requestId: 'req-trust-1',
      decision: trustDecision,
      sharedTask: true,
      assertTrustedLocalRenderer,
      getPending: () => pendingEntry,
      isExecutionPaused: () => false,
    })).rejects.toThrow('PERMISSION_DENIED');

    await runDeviceLinkInvokeContext(
      { controllerDeviceId: providerShareGuestPeer('share-1', 'member-1', 'guest-1'), channel: 'maker:resolve-interaction' },
      async () => {
        await expect(completeSharedProviderTrustDecision({
          requestId: 'req-trust-1',
          decision: trustDecision,
          sharedTask: false,
          assertTrustedLocalRenderer,
          getPending: () => pendingEntry,
          isExecutionPaused: () => false,
        })).rejects.toThrow('PERMISSION_DENIED');
      },
    );

    await expect(completeSharedProviderTrustDecision({
      requestId: 'req-trust-1',
      decision: trustDecision,
      sharedTask: false,
      assertTrustedLocalRenderer,
      getPending: () => pendingEntry,
      isExecutionPaused: () => false,
    })).rejects.toThrow('INVALID_PARAMS');
    expect(assertTrustedLocalRenderer).toHaveBeenCalledTimes(1);

    let fail = true;
    const persist = vi.fn(async () => {
      if (fail) throw new Error('disk busy');
    });
    const registered = registerSharedProviderTrustAction('req-trust-1', persist);
    try {
      expect(await completeSharedProviderTrustDecision({
        requestId: 'req-trust-1',
        decision: trustDecision,
        sharedTask: false,
        assertTrustedLocalRenderer,
        getPending: () => pendingEntry,
        isExecutionPaused: () => true,
      })).toBe(false);
      expect(persist).not.toHaveBeenCalled();

      await expect(completeSharedProviderTrustDecision({
        requestId: 'req-trust-1',
        decision: trustDecision,
        sharedTask: false,
        assertTrustedLocalRenderer,
        getPending: () => pendingEntry,
        isExecutionPaused: () => false,
      })).rejects.toThrow('disk busy');
      expect(persist).toHaveBeenCalledTimes(1);

      fail = false;
      const accepted = await runDeviceLinkInvokeContext(
        { controllerDeviceId: 'own-phone-1', channel: 'maker:resolve-interaction' },
        () => completeSharedProviderTrustDecision({
          requestId: 'req-trust-1',
          decision: trustDecision,
          sharedTask: false,
          assertTrustedLocalRenderer,
          getPending: () => pendingEntry,
          isExecutionPaused: () => false,
        }),
      );
      expect(accepted).toBe(true);
      expect(persist).toHaveBeenCalledTimes(2);
    } finally {
      registered.dispose();
    }
  });

  it('guards forge plugin always-allow decisions by caller origin and pending suggestion', () => {
    const decision = {
      kind: 'permission' as const,
      behavior: 'allow' as const,
      permissionUpdates: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
    };
    const pendingForge = {
      sessionId: 'session-1',
      request: {
        kind: 'permission' as const,
        requestId: 'req-forge-1',
        toolName: 'cindy.plugin.install',
        input: { origin: 'forge' },
        metadata: { hostOwnedConfirmation: 'plugin_install' as const },
        suggestions: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
      } as InteractionRequest,
    };
    const assertTrustedLocalRenderer = vi.fn();

    expect(() => assertPluginInstallAlwaysAllowDecisionOrigin({
      decision,
      sharedTask: true,
      assertTrustedLocalRenderer,
      getPending: () => pendingForge,
    })).toThrow('PERMISSION_DENIED');

    runDeviceLinkInvokeContext(
      { controllerDeviceId: providerShareGuestPeer('share-1', 'member-1', 'guest-1'), channel: 'maker:resolve-interaction' },
      () => {
        expect(() => assertPluginInstallAlwaysAllowDecisionOrigin({
          decision,
          sharedTask: false,
          assertTrustedLocalRenderer,
          getPending: () => pendingForge,
        })).toThrow('PERMISSION_DENIED');
      },
    );

    expect(() => assertPluginInstallAlwaysAllowDecisionOrigin({
      decision,
      sharedTask: false,
      assertTrustedLocalRenderer,
      getPending: () => ({
        ...pendingForge,
        request: { ...pendingForge.request, suggestions: [] } as InteractionRequest,
      }),
    })).toThrow('INVALID_PARAMS');
    expect(assertTrustedLocalRenderer).toHaveBeenCalledTimes(1);

    expect(() => assertPluginInstallAlwaysAllowDecisionOrigin({
      decision,
      sharedTask: false,
      assertTrustedLocalRenderer,
      getPending: () => pendingForge,
    })).not.toThrow();
    expect(assertTrustedLocalRenderer).toHaveBeenCalledTimes(2);

    runDeviceLinkInvokeContext(
      { controllerDeviceId: 'own-phone-1', channel: 'maker:resolve-interaction' },
      () => {
        expect(() => assertPluginInstallAlwaysAllowDecisionOrigin({
          decision,
          sharedTask: false,
          assertTrustedLocalRenderer,
          getPending: () => pendingForge,
        })).not.toThrow();
      },
    );
  });
});
