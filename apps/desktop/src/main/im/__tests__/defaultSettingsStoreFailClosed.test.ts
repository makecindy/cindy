import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  warns: [] as Array<{ message: string; meta?: unknown }>,
}));

vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: {
    child: () => ({
      info: vi.fn(),
      warn: (message: string, meta?: unknown) => {
        mocks.warns.push({ message, meta });
      },
    }),
  },
}));

import { IM_DEFAULT_SETTINGS } from '../../../shared/imDefaultSettings.js';
import { dataOwnerStorageKey } from '../../dataOwnerPath.js';
import { withCrossProcessLock } from '../../device-link/crossProcessLock.js';
import { IM_LEGACY_OWNER_MARKER, OWNER_NAMESPACE_CLAIM_MARKER } from '../../legacyOwnerMarkersCore.js';
import {
  createHostOwnerImDefaultSettingsStore,
  createImDefaultSettingsStore,
  inspectImDefaultSettings,
} from '../defaultSettingsStoreCore.js';

function tryCreateSymlink(target: string, linkPath: string): { ok: true } | { ok: false; code: string } {
  try {
    fs.symlinkSync(target, linkPath);
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN';
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
      return { ok: false, code };
    }
    throw error;
  }
}

describe('937-b fail-closed IM default settings store', () => {
  const tempDirs: string[] = [];

  function makeStore(prefix: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    const file = path.join(dir, 'im-default-settings.json');
    const store = createImDefaultSettingsStore(() => file);
    return { dir, file, store };
  }

  beforeEach(() => {
    mocks.warns = [];
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('fails closed to ask/ask on 5 whole-file unreadable categories, short-circuits previews, rejects writes/resets without touching file, and recovers immediately', async () => {
    const cases: Array<{ name: string; content: string }> = [
      { name: 'broken-json', content: '{"schemaVersion":3,"channels":{"feishu":{"permissionMode":"ask"' },
      { name: 'non-object-root-array', content: '[1,2,3]' },
      { name: 'non-object-root-null', content: 'null' },
      { name: 'schema-version-gt-3', content: JSON.stringify({ schemaVersion: 4, channels: { feishu: { permissionMode: 'ask' } } }) },
      { name: 'schema-version-invalid', content: JSON.stringify({ schemaVersion: 'v4', channels: { feishu: { permissionMode: 'ask' } } }) },
      { name: 'oversized', content: `${' '.repeat(70 * 1024)}{}` },
    ];

    for (const c of cases) {
      const { file, store } = makeStore(`cindy-937b-${c.name}-`);
      fs.writeFileSync(file, c.content, 'utf-8');

      expect(store.readImDefaultSettings('feishu')).toMatchObject({
        permissionMode: 'ask',
        groupPermissionMode: 'ask',
      });
      expect(store.readImDefaultSettingsState('feishu').value).toMatchObject({
        permissionMode: 'ask',
        groupPermissionMode: 'ask',
      });
      expect(store.previewImDefaultSettingsPatch({ permissionMode: 'bypassPermissions' }, 'feishu')).toMatchObject({
        permissionMode: 'ask',
        groupPermissionMode: 'ask',
      });
      expect(store.previewImDefaultSettingsChange({ permissionMode: 'auto' }, 'feishu')).toMatchObject({
        current: { permissionMode: 'ask', groupPermissionMode: 'ask' },
        next: { permissionMode: 'ask', groupPermissionMode: 'ask' },
      });
      expect(store.previewImDefaultSettingsReset('feishu')).toMatchObject({
        current: { permissionMode: 'ask', groupPermissionMode: 'ask' },
        next: { permissionMode: 'ask', groupPermissionMode: 'ask' },
      });

      expect(() => store.writeImDefaultSettingsPatch({ permissionMode: 'auto' }, 'feishu')).toThrow();
      expect(() => store.resetImDefaultSettings()).toThrow();
      expect(() => store.resetImDefaultSettingsGlobal()).toThrow();
      expect(() => store.resetImDefaultSettingsChannel('feishu')).toThrow();
      await expect(store.writeImDefaultSettingsPatchAtomic({ permissionMode: 'auto' }, 'feishu')).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
      });
      await expect(store.resetImDefaultSettingsAtomic('feishu')).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
      });

      expect(fs.existsSync(file)).toBe(true);
      expect(fs.readFileSync(file, 'utf-8')).toBe(c.content);
    }

    const { file, store } = makeStore('cindy-937b-recover-');
    const valid = JSON.stringify({
      schemaVersion: 3,
      channels: { feishu: { permissionMode: 'acceptEdits', groupPermissionMode: 'plan' } },
    });
    const corruptSameLen = '{'.repeat(Buffer.byteLength(valid, 'utf-8'));
    fs.writeFileSync(file, corruptSameLen, 'utf-8');
    const st = fs.statSync(file);

    expect(store.readImDefaultSettings('feishu')).toMatchObject({
      permissionMode: 'ask',
      groupPermissionMode: 'ask',
    });

    fs.writeFileSync(file, valid, 'utf-8');
    fs.utimesSync(file, st.atime, st.mtime);
    expect(store.readImDefaultSettings('feishu')).toMatchObject({
      permissionMode: 'acceptEdits',
      groupPermissionMode: 'plan',
    });
  });

  it('rejects valid and dangling OS symlinks plus mocked lstat symlinks without following or overwriting', (ctx) => {
    const { dir, file, store } = makeStore('cindy-937b-symlink-');
    const external = path.join(dir, 'external.json');
    const externalBody = JSON.stringify({ schemaVersion: 3, channels: { feishu: { permissionMode: 'bypassPermissions' } } });
    fs.writeFileSync(external, externalBody, 'utf-8');
    const linkRes = tryCreateSymlink(external, file);
    if (!linkRes.ok) {
      ctx.skip(`Windows unprivileged symlink unavailable (${linkRes.code}); covered by mocked symlink test`);
      return;
    }

    expect(store.readImDefaultSettings('feishu')).toMatchObject({ permissionMode: 'ask', groupPermissionMode: 'ask' });
    expect(() => store.writeImDefaultSettingsPatch({ permissionMode: 'auto' }, 'feishu')).toThrow();
    expect(() => store.resetImDefaultSettings()).toThrow();
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(external, 'utf-8')).toBe(externalBody);

    const { dir: dir2, file: file2, store: store2 } = makeStore('cindy-937b-dangling-');
    fs.symlinkSync(path.join(dir2, 'missing.json'), file2);
    expect(store2.readImDefaultSettings('feishu')).toMatchObject({ permissionMode: 'ask', groupPermissionMode: 'ask' });
    expect(() => store2.resetImDefaultSettings()).toThrow();
    expect(fs.lstatSync(file2).isSymbolicLink()).toBe(true);
  });

  it('rejects lstat-reported symlinks without OS symlink privilege and without opening the target', () => {
    const { file, store } = makeStore('cindy-937b-mock-symlink-');
    const fakeLinkStat = {
      isSymbolicLink: () => true,
      isFile: () => false,
      size: 0n,
      dev: 1n,
      ino: 2n,
      mode: 0o120777n,
      mtimeNs: 1n,
      ctimeNs: 1n,
    } as unknown as fs.BigIntStats;
    const origLstat = fs.lstatSync;
    const origOpen = fs.openSync;
    let opened = 0;
    const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (String(args[0]) === file) opened += 1;
      return origOpen(...(args as Parameters<typeof fs.openSync>));
    });
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation((...args) => {
      if (String(args[0]) === file) return fakeLinkStat;
      return origLstat(...(args as Parameters<typeof fs.lstatSync>));
    });
    try {
      expect(store.readImDefaultSettings('feishu')).toMatchObject({ permissionMode: 'ask', groupPermissionMode: 'ask' });
      expect(() => store.writeImDefaultSettingsPatch({ permissionMode: 'auto' }, 'feishu')).toThrow();
      expect(() => store.resetImDefaultSettings()).toThrow();
      expect(opened).toBe(0);
    } finally {
      lstatSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('handles single transient EBUSY on read/write/reset by preserving the file and recovering on the next read', () => {
    const orig = JSON.stringify({
      schemaVersion: 3,
      channels: { feishu: { permissionMode: 'auto', groupPermissionMode: 'acceptEdits' } },
    });

    for (const action of ['read', 'write', 'reset'] as const) {
      const { file, store } = makeStore(`cindy-937b-ebusy-${action}-`);
      fs.writeFileSync(file, orig, 'utf-8');
      const origOpen = fs.openSync;
      let hits = 0;
      const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
        if (String(args[0]) === file && ++hits === 1) {
          throw Object.assign(new Error('EBUSY once'), { code: 'EBUSY' });
        }
        return origOpen(...(args as Parameters<typeof fs.openSync>));
      });
      try {
        if (action === 'read') {
          expect(store.readImDefaultSettings('feishu')).toMatchObject({
            permissionMode: 'ask',
            groupPermissionMode: 'ask',
          });
        } else if (action === 'write') {
          expect(() => store.writeImDefaultSettingsPatch({ permissionMode: 'ask' }, 'feishu')).toThrow();
        } else {
          expect(() => store.resetImDefaultSettings()).toThrow();
        }
      } finally {
        openSpy.mockRestore();
      }
      expect(fs.readFileSync(file, 'utf-8')).toBe(orig);
      expect(store.readImDefaultSettings('feishu')).toMatchObject({
        permissionMode: 'auto',
        groupPermissionMode: 'acceptEdits',
      });
    }
  });

  it('keeps unknown non-permission fields normalized like parent and writable, while narrowing only unknown permission fields to ask', () => {
    const { file, store } = makeStore('cindy-937b-partial-fields-');
    fs.writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 3,
        channels: {
          feishu: {
            agentKind: 'future-agent',
            effort: 'ultra-effort',
            permissionMode: 'plan',
            groupPermissionMode: 'acceptEdits',
            agents: { codex: { providerId: 123, model: 'gpt-5', effort: 'unknown-effort-xyz' } },
          },
          slack: {
            permissionMode: 'future-strict-mode',
            groupPermissionMode: 'auto',
          },
        },
      }),
      'utf-8',
    );

    const feishu = store.readImDefaultSettings('feishu');
    expect(feishu.agentKind).toBe(IM_DEFAULT_SETTINGS.agentKind);
    expect(feishu.permissionMode).toBe('plan');
    expect(feishu.groupPermissionMode).toBe('acceptEdits');
    expect(feishu.agents.codex).toEqual({
      providerId: null,
      model: 'gpt-5',
      effort: IM_DEFAULT_SETTINGS.agents.codex.effort,
    });

    const slack = store.readImDefaultSettings('slack');
    expect(slack.permissionMode).toBe('ask');
    expect(slack.groupPermissionMode).toBe('auto');

    expect(() => store.writeImDefaultSettingsPatch({ modelGroup: 'coding' }, 'wechat')).not.toThrow();
    expect(store.readImDefaultSettings('wechat').modelGroup).toBe('coding');
    expect(store.readImDefaultSettings('feishu').permissionMode).toBe('plan');
    expect(store.readImDefaultSettings('slack').permissionMode).toBe('ask');
  });

  it('narrows invalid new groupPermissionMode (including null) to ask even when legacy groupCtrPermissionMode is bypassPermissions', () => {
    for (const badGroupMode of [null, 'unknown-mode', 42]) {
      const { file, store } = makeStore('cindy-937b-combo1-');
      fs.writeFileSync(
        file,
        JSON.stringify({
          schemaVersion: 3,
          channels: {
            feishu: {
              permissionMode: 'auto',
              groupPermissionMode: badGroupMode,
              groupCtrPermissionMode: 'bypassPermissions',
            },
          },
        }),
        'utf-8',
      );
      expect(store.readImDefaultSettings('feishu')).toMatchObject({
        permissionMode: 'auto',
        groupPermissionMode: 'ask',
      });
    }

    const { file: legacyFile, store: legacyStore } = makeStore('cindy-937b-combo1-legacy-');
    fs.writeFileSync(
      legacyFile,
      JSON.stringify({
        schemaVersion: 3,
        channels: {
          feishu: {
            groupCtrPermissionMode: 'bypassPermissions',
          },
        },
      }),
      'utf-8',
    );
    expect(legacyStore.readImDefaultSettings('feishu').groupPermissionMode).toBe('bypassPermissions');
  });

  it('preserves parent behavior on r2 counterexample 1, unversioned legacy files, and combo 2 (global:null + top-level agentKind + channels.feishu ask/ask)', () => {
    const r2Variants = [
      { schemaVersion: 3, agentKind: 'claude-code', modelGroup: 'x', channels: { feishu: { permissionMode: 'ask', groupPermissionMode: 'ask' } } },
      { schemaVersion: 3, agentKind: 'claude-code', permissionMode: 'auto', channels: { feishu: { permissionMode: 'ask', groupPermissionMode: 'ask' } } },
      { schemaVersion: 3, agentKind: 'claude-code', groupPermissionMode: 'auto', channels: { feishu: { permissionMode: 'ask', groupPermissionMode: 'ask' } } },
    ];
    for (const payload of r2Variants) {
      const { file, store } = makeStore('cindy-937b-r2c1-');
      fs.writeFileSync(file, JSON.stringify(payload), 'utf-8');
      expect(store.readImDefaultSettings('feishu')).toMatchObject({
        permissionMode: 'ask',
        groupPermissionMode: 'ask',
      });
      store.writeImDefaultSettingsPatch({ modelGroup: 'coding' }, 'slack');
      expect(store.readImDefaultSettings('feishu')).toMatchObject({
        permissionMode: 'ask',
        groupPermissionMode: 'ask',
      });
      expect(store.readImDefaultSettings('slack').modelGroup).toBe('coding');
    }

    const { file: legacyFile, store: legacyStore } = makeStore('cindy-937b-unversioned-');
    fs.writeFileSync(
      legacyFile,
      JSON.stringify({ agentKind: 'codex', providerId: 'openai', model: 'gpt-5', effort: 'high', permissionMode: 'ask' }),
      'utf-8',
    );
    expect(legacyStore.readImDefaultSettings('feishu')).toMatchObject({
      agentKind: 'codex',
      permissionMode: 'ask',
      agents: { codex: { providerId: 'openai', model: 'gpt-5', effort: 'high' } },
    });

    const { file: combo2File, store: combo2Store } = makeStore('cindy-937b-combo2-');
    fs.writeFileSync(
      combo2File,
      JSON.stringify({
        schemaVersion: 3,
        agentKind: 'claude-code',
        global: null,
        channels: {
          feishu: { permissionMode: 'ask', groupPermissionMode: 'ask' },
          wecom: 'corrupt-channel',
        },
      }),
      'utf-8',
    );
    expect(combo2Store.readImDefaultSettings()).toMatchObject({
      permissionMode: 'ask',
      groupPermissionMode: 'ask',
    });
    expect(combo2Store.readImDefaultSettings('feishu')).toMatchObject({
      permissionMode: 'ask',
      groupPermissionMode: 'ask',
    });
    expect(combo2Store.readImDefaultSettings('wecom')).toMatchObject({
      permissionMode: 'ask',
      groupPermissionMode: 'ask',
    });
    combo2Store.writeImDefaultSettingsPatch({ modelGroup: 'fast' }, 'slack');
    expect(combo2Store.readImDefaultSettings()).toMatchObject({
      permissionMode: 'ask',
      groupPermissionMode: 'ask',
    });
    expect(combo2Store.readImDefaultSettings('feishu')).toMatchObject({
      permissionMode: 'ask',
      groupPermissionMode: 'ask',
    });
    expect(combo2Store.readImDefaultSettings('wecom')).toMatchObject({
      permissionMode: 'ask',
      groupPermissionMode: 'ask',
    });
    expect(combo2Store.readImDefaultSettings('slack').modelGroup).toBe('fast');

    const { file: badChannelsFile, store: badChannelsStore } = makeStore('cindy-937b-bad-channels-');
    fs.writeFileSync(
      badChannelsFile,
      JSON.stringify({
        schemaVersion: 3,
        global: { permissionMode: 'plan', groupPermissionMode: 'acceptEdits' },
        channels: ['broken'],
      }),
      'utf-8',
    );
    expect(badChannelsStore.readImDefaultSettings()).toMatchObject({
      permissionMode: 'plan',
      groupPermissionMode: 'acceptEdits',
    });
    expect(badChannelsStore.readImDefaultSettings('feishu')).toMatchObject({
      permissionMode: 'ask',
      groupPermissionMode: 'ask',
    });
    expect(() => badChannelsStore.writeImDefaultSettingsPatch({ modelGroup: 'coding' }, 'slack')).not.toThrow();
    expect(badChannelsStore.readImDefaultSettings()).toMatchObject({
      permissionMode: 'plan',
      groupPermissionMode: 'acceptEdits',
    });
  });

  it('preserves parent legacy inheritance on global:null variants, healthy legacy docs, partial mixed fields, and keeps Host legacy-only reads identical to parent', async () => {
    const legacyNullCases: Array<{
      label: string;
      payload: Record<string, unknown>;
      feishu: { agentKind: string; permissionMode: string; groupPermissionMode: string };
      wecom: { agentKind: string; permissionMode: string; groupPermissionMode: string };
    }> = [
      {
        label: 'codex-ask-empty-channels',
        payload: { agentKind: 'codex', permissionMode: 'ask', groupPermissionMode: 'ask', global: null, channels: {} },
        feishu: { agentKind: 'codex', permissionMode: 'ask', groupPermissionMode: 'ask' },
        wecom: { agentKind: 'codex', permissionMode: 'ask', groupPermissionMode: 'ask' },
      },
      {
        label: 'claude-ask-no-channels',
        payload: { agentKind: 'claude-code', permissionMode: 'ask', groupPermissionMode: 'ask', global: null },
        feishu: { agentKind: 'claude-code', permissionMode: 'ask', groupPermissionMode: 'ask' },
        wecom: { agentKind: 'claude-code', permissionMode: 'ask', groupPermissionMode: 'ask' },
      },
      {
        label: 'v3-codex-ask-wecom-auto',
        payload: { schemaVersion: 3, agentKind: 'codex', permissionMode: 'ask', groupPermissionMode: 'ask', global: null, channels: { wecom: { permissionMode: 'auto' } } },
        feishu: { agentKind: 'codex', permissionMode: 'ask', groupPermissionMode: 'ask' },
        wecom: { agentKind: 'codex', permissionMode: 'ask', groupPermissionMode: 'ask' },
      },
      {
        label: 'v3-claude-ask-wecom-bad-slot',
        payload: { schemaVersion: 3, agentKind: 'claude-code', permissionMode: 'ask', groupPermissionMode: 'ask', global: null, channels: { wecom: 42 } },
        feishu: { agentKind: 'claude-code', permissionMode: 'ask', groupPermissionMode: 'ask' },
        wecom: { agentKind: 'claude-code', permissionMode: 'ask', groupPermissionMode: 'ask' },
      },
      {
        label: 'mixed-root-omits-perm-channel-plan-acceptEdits',
        payload: {
          schemaVersion: 3,
          agentKind: 'codex',
          global: null,
          channels: {
            feishu: { agentKind: 'claude-code', permissionMode: 'plan', groupPermissionMode: 'acceptEdits' },
            wecom: { groupPermissionMode: null, groupCtrPermissionMode: 'bypassPermissions' },
          },
        },
        feishu: { agentKind: 'codex', permissionMode: 'plan', groupPermissionMode: 'acceptEdits' },
        wecom: { agentKind: 'codex', permissionMode: 'auto', groupPermissionMode: 'ask' },
      },
      {
        label: 'mixed-root-omits-perm-channel-bypass-stays-parent-auto',
        payload: {
          schemaVersion: 3,
          agentKind: 'codex',
          global: null,
          channels: {
            feishu: { permissionMode: 'bypassPermissions', groupPermissionMode: 'bypassPermissions' },
            wecom: { groupCtrPermissionMode: 'bypassPermissions' },
          },
        },
        feishu: { agentKind: 'codex', permissionMode: 'auto', groupPermissionMode: 'auto' },
        wecom: { agentKind: 'codex', permissionMode: 'auto', groupPermissionMode: 'auto' },
      },
      {
        label: 'mixed-both-explicit-non-ask-follows-parent-root-and-channel-ask-wins',
        payload: {
          schemaVersion: 3,
          agentKind: 'codex',
          permissionMode: 'auto',
          groupPermissionMode: 'acceptEdits',
          global: null,
          channels: {
            feishu: { permissionMode: 'plan', groupPermissionMode: 'bypassPermissions' },
            wecom: { permissionMode: 'ask' },
          },
        },
        feishu: { agentKind: 'codex', permissionMode: 'auto', groupPermissionMode: 'acceptEdits' },
        wecom: { agentKind: 'codex', permissionMode: 'ask', groupPermissionMode: 'acceptEdits' },
      },
    ];

    for (const tc of legacyNullCases) {
      const { file, store } = makeStore(`cindy-937b-${tc.label}-sync-`);
      fs.writeFileSync(file, JSON.stringify(tc.payload), 'utf-8');
      expect(store.readImDefaultSettings('feishu')).toMatchObject(tc.feishu);
      expect(store.readImDefaultSettings('wecom')).toMatchObject(tc.wecom);
      expect(store.previewImDefaultSettingsChange({ modelGroup: 'fast' }, 'feishu').current).toMatchObject(tc.feishu);
      expect(store.previewImDefaultSettingsReset('feishu').current).toMatchObject(tc.feishu);

      store.writeImDefaultSettingsPatch({ modelGroup: 'coding' }, 'slack');
      expect(store.readImDefaultSettings('feishu')).toMatchObject(tc.feishu);
      expect(store.readImDefaultSettings('wecom')).toMatchObject(tc.wecom);
      expect(store.readImDefaultSettings('slack').modelGroup).toBe('coding');

      const { file: atomicFile, store: atomicStore } = makeStore(`cindy-937b-${tc.label}-atomic-`);
      fs.writeFileSync(atomicFile, JSON.stringify(tc.payload), 'utf-8');
      await atomicStore.writeImDefaultSettingsPatchAtomic({ modelGroup: 'coding' }, 'slack');
      expect(atomicStore.readImDefaultSettings('feishu')).toMatchObject(tc.feishu);
      expect(atomicStore.readImDefaultSettings('wecom')).toMatchObject(tc.wecom);
      expect(atomicStore.readImDefaultSettings('slack').modelGroup).toBe('coding');
    }

    const healthyMixedPayload = {
      agentKind: 'codex',
      permissionMode: 'auto',
      channels: { feishu: { agentKind: 'claude-code', permissionMode: 'plan' } },
    };
    const { file: healthyFile, store: healthyStore } = makeStore('cindy-937b-healthy-legacy-');
    fs.writeFileSync(healthyFile, JSON.stringify(healthyMixedPayload), 'utf-8');
    expect(healthyStore.readImDefaultSettings('feishu')).toMatchObject({ agentKind: 'codex', permissionMode: 'auto' });
    expect(healthyStore.previewImDefaultSettingsChange({ modelGroup: 'x' }, 'feishu').current).toMatchObject({
      agentKind: 'codex',
      permissionMode: 'auto',
    });
    healthyStore.writeImDefaultSettingsPatch({ modelGroup: 'coding' }, 'slack');
    expect(healthyStore.readImDefaultSettings('feishu')).toMatchObject({ agentKind: 'codex', permissionMode: 'auto' });
    await healthyStore.writeImDefaultSettingsPatchAtomic({ modelGroup: 'fast' }, 'slack');
    expect(healthyStore.readImDefaultSettings('feishu')).toMatchObject({ agentKind: 'codex', permissionMode: 'auto' });

    const legacyHostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-937b-host-legacy-only-'));
    tempDirs.push(legacyHostDir);
    const ownerId = 'owner-legacy-only';
    const ownerKey = dataOwnerStorageKey(ownerId);
    fs.writeFileSync(
      path.join(legacyHostDir, OWNER_NAMESPACE_CLAIM_MARKER),
      JSON.stringify({ version: 1, ownerKey, complete: true }),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(legacyHostDir, IM_LEGACY_OWNER_MARKER),
      JSON.stringify({ ownerKey }),
      'utf-8',
    );
    const legacyPayload = JSON.stringify({
      schemaVersion: 3,
      channels: {
        feishu: {
          permissionMode: 'auto',
          groupPermissionMode: null,
          groupCtrPermissionMode: 'bypassPermissions',
        },
      },
    });
    fs.writeFileSync(path.join(legacyHostDir, 'im-default-settings.json'), legacyPayload, 'utf-8');
    const scopedFile = path.join(legacyHostDir, 'owners', ownerKey, 'im-default-settings.json');
    const hostStore = createHostOwnerImDefaultSettingsStore({
      userDataDir: () => legacyHostDir,
      scopedFile: () => scopedFile,
      ownerId: () => ownerId,
    });
    expect(hostStore.readImDefaultSettings('feishu').groupPermissionMode).toBe('bypassPermissions');
    expect(hostStore.previewImDefaultSettingsReset('feishu').current.groupPermissionMode).toBe('bypassPermissions');
    expect(inspectImDefaultSettings(legacyHostDir, legacyHostDir)).toEqual({ status: 'unreadable' });

    fs.mkdirSync(path.dirname(scopedFile), { recursive: true });
    fs.writeFileSync(scopedFile, legacyPayload, 'utf-8');
    expect(hostStore.readImDefaultSettings('feishu').groupPermissionMode).toBe('ask');
    expect(hostStore.previewImDefaultSettingsReset('feishu').current.groupPermissionMode).toBe('ask');
  });

  it('always reads fresh disk snapshots on same-size/same-mtime valid A to valid B rewrites and rejects atomic writes when file corrupts while waiting for lock', async () => {
    const { file, store } = makeStore('cindy-937b-fresh-ab-');
    const docA = JSON.stringify({
      schemaVersion: 3,
      channels: { feishu: { permissionMode: 'auto', groupPermissionMode: 'auto' } },
    });
    const docB = JSON.stringify({
      schemaVersion: 3,
      channels: { feishu: { permissionMode: 'plan', groupPermissionMode: 'plan' } },
    });
    expect(Buffer.byteLength(docA, 'utf-8')).toBe(Buffer.byteLength(docB, 'utf-8'));

    fs.writeFileSync(file, docA, 'utf-8');
    const st = fs.statSync(file);
    expect(store.readImDefaultSettings('feishu')).toMatchObject({
      permissionMode: 'auto',
      groupPermissionMode: 'auto',
    });

    fs.writeFileSync(file, docB, 'utf-8');
    fs.utimesSync(file, st.atime, st.mtime);

    await store.writeImDefaultSettingsPatchAtomic({ modelGroup: 'coding' }, 'slack');
    expect(store.readImDefaultSettings('feishu')).toMatchObject({
      permissionMode: 'plan',
      groupPermissionMode: 'plan',
    });
    expect(store.readImDefaultSettings('slack').modelGroup).toBe('coding');

    const { file: lockFile, store: lockStore } = makeStore('cindy-937b-lock-corrupt-');
    fs.writeFileSync(lockFile, docB, 'utf-8');
    const corruptDuringLock = '{corrupt-while-waiting-for-lock';
    let writePromise: Promise<unknown> | undefined;
    let resolveContending!: () => void;
    const contending = new Promise<void>((resolve) => {
      resolveContending = resolve;
    });
    let writableChecks = 0;
    await withCrossProcessLock(`${lockFile}.lock`, { label: 'test-holder', waitMs: 5000 }, async (lock) => {
      expect(lock.held).toBe(true);
      writePromise = lockStore.writeImDefaultSettingsPatchAtomic({ modelGroup: 'x' }, 'slack', {
        assertWritable: () => {
          writableChecks += 1;
          if (writableChecks >= 2) resolveContending();
        },
      });
      await contending;
      fs.writeFileSync(lockFile, corruptDuringLock, 'utf-8');
    });
    await expect(writePromise!).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(fs.readFileSync(lockFile, 'utf-8')).toBe(corruptDuringLock);
  });

  it('re-checks target before publish and enforces 64 KiB output size limit, and rate-limits sanitized warn logs', () => {
    const { file, store } = makeStore('cindy-937b-publish-guard-');
    const initial = JSON.stringify({ schemaVersion: 3, channels: { feishu: { permissionMode: 'plan' } } });
    fs.writeFileSync(file, initial, 'utf-8');

    const origRename = fs.renameSync;
    let firstBusy = true;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (firstBusy && String(to) === file) {
        firstBusy = false;
        fs.writeFileSync(file, '{corrupt-before-retry', 'utf-8');
        throw Object.assign(new Error('EBUSY swap'), { code: 'EBUSY' });
      }
      return origRename(from, to);
    });
    try {
      expect(() => store.writeImDefaultSettingsPatch({ modelGroup: 'coding' }, 'slack')).toThrow();
      expect(fs.readFileSync(file, 'utf-8')).toBe('{corrupt-before-retry');
    } finally {
      renameSpy.mockRestore();
    }

    const { file: sizeFile, store: sizeStore } = makeStore('cindy-937b-output-limit-');
    fs.writeFileSync(sizeFile, initial, 'utf-8');
    const hugeModel = 'm'.repeat(70 * 1024);
    expect(() => sizeStore.writeImDefaultSettingsPatch({
      agents: { codex: { providerId: 'openai', model: hugeModel, effort: 'high' } },
    }, 'feishu')).toThrow();
    expect(fs.readFileSync(sizeFile, 'utf-8')).toBe(initial);

    const { file: missingFile, store: missingStore } = makeStore('cindy-937b-missing-');
    expect(fs.existsSync(missingFile)).toBe(false);
    expect(missingStore.readImDefaultSettings('feishu')).toEqual(IM_DEFAULT_SETTINGS);

    const { file: warnFile, store: warnStore } = makeStore('cindy-937b-warn-');
    fs.writeFileSync(warnFile, '{"SECRET_TOKEN_937B":', 'utf-8');
    for (let i = 0; i < 4; i += 1) {
      warnStore.readImDefaultSettings('feishu');
    }
    expect(mocks.warns.length).toBe(1);
    const serialized = JSON.stringify(mocks.warns);
    expect(serialized).not.toContain('SECRET_TOKEN_937B');
    expect(serialized).not.toContain(warnFile);
    expect(serialized).not.toContain('Unexpected');
  });
});
