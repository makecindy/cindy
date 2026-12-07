import { describe, expect, it } from 'vitest';

import {
  isDeviceLinkInvoke,
  runDeviceLinkInvokeContext,
} from '../../device-link/invoke-context.js';
import { assertResolveInteractionOrigin } from '../interactionResolveOrigin.js';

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

  // Basis: Same-account remote controllers may resolve pending ghost_grant_confirm requests only when the request is genuinely pending on GhostGrantConfirmBridge and not a Desktop-only confirmation.
  // Coverage gap: Prior tests rejected every remote ghost_grant_confirm unconditionally without testing pending ownership gating.
  // Minimal failing input: assertResolveInteractionOrigin({ kind: 'ghost_grant_confirm', confirmed: true }, false, false, true) inside Device Link invoke context.
  // Tier: unit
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
});
