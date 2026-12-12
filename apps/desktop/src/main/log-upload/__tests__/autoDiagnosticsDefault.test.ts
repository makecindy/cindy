import { afterEach, describe, expect, it, vi } from 'vitest';

const channel = vi.hoisted(() => ({
  canary: false as boolean | null,
  beta: { status: 'ready', value: { enableBeta: false, orgDefaultEnableBeta: false } } as
    | { status: 'ready'; value: { enableBeta: boolean; orgDefaultEnableBeta: boolean } }
    | { status: 'unreadable' },
}));

vi.mock('electron', () => ({ app: { getVersion: () => '1.0.0' } }));
vi.mock('../../canaryFlagStore', () => ({ readState: () => channel.canary }));
vi.mock('../../updateChannelStore', () => ({ inspectUpdateChannelSettings: () => channel.beta }));

import {
  AutoDiagnosticsChannelUnreadableError,
  classifyAutoDiagnosticsDefault,
  readAutoDiagnosticsDefault,
  readAutoDiagnosticsDefaultForDisplay,
  resolveEffectiveAutoDiagnostics,
} from '../autoDiagnosticsDefault';

describe('readAutoDiagnosticsDefault', () => {
  afterEach(() => {
    channel.canary = false;
    channel.beta = { status: 'ready', value: { enableBeta: false, orgDefaultEnableBeta: false } };
  });

  it('reads the beta and canary channels', () => {
    expect(readAutoDiagnosticsDefault()).toEqual({ enabled: false, source: 'stable' });
    channel.beta = { status: 'ready', value: { enableBeta: true, orgDefaultEnableBeta: false } };
    expect(readAutoDiagnosticsDefault()).toEqual({ enabled: true, source: 'beta' });
    channel.canary = true;
    expect(readAutoDiagnosticsDefault()).toEqual({ enabled: true, source: 'canary' });
  });

  it('treats an unreadable channel file as unknown instead of stable', () => {
    channel.beta = { status: 'unreadable' };
    expect(() => readAutoDiagnosticsDefault()).toThrow(AutoDiagnosticsChannelUnreadableError);
    channel.beta = { status: 'ready', value: { enableBeta: false, orgDefaultEnableBeta: false } };
    channel.canary = null;
    expect(() => readAutoDiagnosticsDefault()).toThrow(AutoDiagnosticsChannelUnreadableError);
    expect(readAutoDiagnosticsDefaultForDisplay()).toEqual({ enabled: false, source: 'stable' });
  });
});

describe('classifyAutoDiagnosticsDefault', () => {
  it('defaults stable builds to off', () => {
    expect(classifyAutoDiagnosticsDefault({ isBeta: false, isCanary: false, appVersion: '1.4.0' })).toEqual({
      enabled: false,
      source: 'stable',
    });
  });

  it('defaults beta, canary and prerelease builds to on', () => {
    expect(classifyAutoDiagnosticsDefault({ isBeta: true, isCanary: false, appVersion: '1.4.0' })).toEqual({
      enabled: true,
      source: 'beta',
    });
    expect(classifyAutoDiagnosticsDefault({ isBeta: true, isCanary: true, appVersion: '1.4.0' })).toEqual({
      enabled: true,
      source: 'canary',
    });
    expect(classifyAutoDiagnosticsDefault({ isBeta: false, isCanary: false, appVersion: '1.4.0-beta.3' })).toEqual({
      enabled: true,
      source: 'prerelease',
    });
  });
});

describe('resolveEffectiveAutoDiagnostics', () => {
  const on = { enabled: true, source: 'beta' as const };
  const off = { enabled: false, source: 'stable' as const };

  it('follows the channel default until the user chooses', () => {
    expect(resolveEffectiveAutoDiagnostics({ customized: false, storedEnabled: false, channelDefault: on })).toBe(true);
    expect(resolveEffectiveAutoDiagnostics({ customized: false, storedEnabled: true, channelDefault: off })).toBe(false);
  });

  it('lets an explicit choice win over the channel default', () => {
    expect(resolveEffectiveAutoDiagnostics({ customized: true, storedEnabled: false, channelDefault: on })).toBe(false);
    expect(resolveEffectiveAutoDiagnostics({ customized: true, storedEnabled: true, channelDefault: off })).toBe(true);
  });
});
