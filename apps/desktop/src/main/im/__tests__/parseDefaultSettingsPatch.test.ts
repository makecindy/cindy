import { describe, expect, it } from 'vitest';

import {
  IM_DEFAULT_SETTINGS,
  type ImDefaultSettings,
} from '../../../shared/imDefaultSettings.js';
import { parseImDefaultSettingsPatch } from '../parseDefaultSettingsPatch.js';

describe('parseImDefaultSettingsPatch', () => {
  it('accepts restoring automatic selection but never an empty remote route', () => {
    expect(parseImDefaultSettingsPatch({ agents: IM_DEFAULT_SETTINGS.agents }).agents).toEqual(IM_DEFAULT_SETTINGS.agents);
    expect(() => parseImDefaultSettingsPatch({ agents: { codex: { model: '', agentDeviceId: 'share:alice', providerId: 'openai' } } })).toThrow('remote model required');
  });
  it('preserves a shared route and clears its location when selecting local', () => {
    const shared = { providerId: 'openai', model: 'gpt-5.5', effort: 'high', agentDeviceId: 'share:alice' };
    expect(parseImDefaultSettingsPatch({ agents: { codex: shared } }).agents?.codex).toEqual(shared);
    expect(parseImDefaultSettingsPatch({ agents: { codex: { ...shared, agentDeviceId: null } } }).agents?.codex?.agentDeviceId).toBeUndefined();
    expect(() => parseImDefaultSettingsPatch({ agents: { codex: { ...shared, providerId: null } } })).toThrow();
    expect(() => parseImDefaultSettingsPatch({ agents: { codex: { ...shared, agentDeviceId: 42 } } })).toThrow();
  });
  it('keeps agentKind / permissionMode / groupPermissionMode', () => {
    expect(
      parseImDefaultSettingsPatch({
        agentKind: 'codex',
        permissionMode: 'plan',
        groupPermissionMode: 'bypassPermissions',
      }),
    ).toEqual({
      agentKind: 'codex',
      permissionMode: 'plan',
      groupPermissionMode: 'bypassPermissions',
    });
  });

  it('keeps a groupPermissionMode-only patch (飞书群聊权限档单独保存)', () => {
    expect(parseImDefaultSettingsPatch({ groupPermissionMode: 'bypassPermissions' })).toEqual({
      groupPermissionMode: 'bypassPermissions',
    });
  });

  it('rejects an invalid groupPermissionMode instead of dropping it', () => {
    expect(() => parseImDefaultSettingsPatch({ groupPermissionMode: 'nope' })).toThrow(
      /groupPermissionMode/,
    );
  });

  it('parses all three harnesses symmetrically', () => {
    const parsed = parseImDefaultSettingsPatch({
      agents: {
        'claude-code': { model: ' m-cc ', effort: 'high', providerId: ' p1 ' },
        codex: { model: 'm-codex', effort: 'low', providerId: null },
        pi: { model: 'm-pi', effort: 'medium', providerId: '  ' },
      },
    });
    expect(parsed.agents).toEqual({
      'claude-code': { model: 'm-cc', effort: 'high', providerId: 'p1' },
      codex: { model: 'm-codex', effort: 'low', providerId: null },
      pi: { model: 'm-pi', effort: 'medium', providerId: null },
    });
  });

  it('rejects non-object payloads', () => {
    expect(() => parseImDefaultSettingsPatch(null)).toThrow(/object/);
    expect(() => parseImDefaultSettingsPatch([])).toThrow(/object/);
  });

  it('parses every top-level ImDefaultSettings key (no silently dropped field)', () => {
    const nonDefault: ImDefaultSettings = {
      agentKind: 'codex',
      permissionMode: 'plan',
      replyFormat: 'text',
      groupPermissionMode: 'bypassPermissions',
      agents: {
        'claude-code': { providerId: 'p-cc', model: 'm-cc', effort: 'low' },
        codex: { providerId: 'p-codex', model: 'm-codex', effort: 'low' },
        pi: { providerId: 'p-pi', model: 'm-pi', effort: 'low' },
      },
    };
    for (const key of Object.keys(IM_DEFAULT_SETTINGS) as Array<keyof ImDefaultSettings>) {
      expect(nonDefault[key]).not.toEqual(IM_DEFAULT_SETTINGS[key]);
    }

    const parsed = parseImDefaultSettingsPatch(nonDefault);
    expect(Object.keys(parsed).sort()).toEqual(Object.keys(IM_DEFAULT_SETTINGS).sort());
    expect(parsed).toEqual(nonDefault);
  });

  it('parses, clears, and validates plugin engine (acp) default routes', () => {
    const pluginRoute = {
      providerId: 'acp-plugin:_ns__local__agy-acp:agy',
      model: 'gemini-4-neon',
      effort: 'high' as const,
      agentDeviceId: 'mini',
    };
    expect(parseImDefaultSettingsPatch({ agentKind: 'acp', agents: { acp: pluginRoute } })).toEqual({
      agentKind: 'acp',
      agents: { acp: pluginRoute },
    });
    expect(
      parseImDefaultSettingsPatch({ agents: { acp: { providerId: null, model: '', effort: '' } } }),
    ).toEqual({
      agents: { acp: { providerId: null, model: '', effort: '' } },
    });
    expect(() =>
      parseImDefaultSettingsPatch({ agents: { acp: { providerId: 'openai', model: 'gpt-5', effort: '' } } }),
    ).toThrow(/providerId/);
    expect(() =>
      parseImDefaultSettingsPatch({
        agents: { acp: { providerId: 'acp-plugin:_ns__local__agy-acp:agy', model: '', effort: '' } },
      }),
    ).toThrow(/model/);
  });
});
