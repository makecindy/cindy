import fs from 'node:fs';
import { safeStorage } from 'electron';
import os from 'node:os';
import path from 'node:path';

import { describe, it, expect, vi, beforeEach } from 'vitest';

const sessionState = vi.hoisted(() => ({
  mode: 'signed-out' as 'signed-out' | 'local' | 'cloud',
  dataOwnerId: null as string | null,
}));

const electronState = vi.hoisted(() => ({
  userData: '/tmp/xdt-provider-secret-test',
  encryptionAvailable: false,
  decryptString: (): string => '',
}));

vi.mock('electron', () => ({
  app: { getPath: () => electronState.userData },
  safeStorage: {
    isEncryptionAvailable: () => electronState.encryptionAvailable,
    encryptString: () => Buffer.from(''),
    decryptString: () => electronState.decryptString(),
  },
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('../../appSessionState', () => ({
  getActiveAppSession: () => ({ ...sessionState, generation: 0 }),
  isAppSessionBoundaryPending: () => false,
  dataOwnerStorageKey: (ownerId: string) => ownerId,
  LOCAL_DATA_OWNER_ID: 'local-v1',
}));

import {
  createProviderSecretStore,
  providerSecretSavedForSetup,
  storeCustomMcpToken,
  readCustomMcpToken,
  readCustomMcpTokenCommitted,
  releaseCommittedCustomMcpTokenOverrides,
  resolvePendingCustomMcpTokens,
  clearCustomMcpTokenState,
  captureCustomMcpTokenMutation,
  botEnvironmentSecretIo,
  readCustomProviderHeadersForMutation,
  readCustomProviderKeyForMutation,
  readGhostSecretStrict,
  readGhostOauthManifestForUninstall,
  readGhostSecretTailFromIo,
  migrateGhostSecrets,
  listGhostAccountReferenceKeys,
  resolveOwnerScopedSecretStorageKey,
  setProviderSecretsClearedListener,
  UNRECOVERABLE_PROVIDER_CREDENTIAL,
  type SecretStorageIo,
} from '../providerSecretStore';
import {
  providerSecretStorageKey,
  customMcpSecretStorageKey,
  customMcpPendingStorageKey,
  customMcpPendingBackupStorageKey,
  customProviderHeaderStorageKey,
  customProviderSecretStorageKey,
  providerOAuthStorageKey,
  ghostSecretStorageKey,
  ghostSecretHintStorageKey,
  deriveGhostSecretTail,
  GHOST_SECRET_TAIL_MIN_VALUE_CHARS,
  isRendererAccessibleSafeStorageKey,
  PI_PROXY_DERIVATION_KEY_STORAGE_KEY,
  PROVIDER_SECRET_IDS,
  REMOTE_MCP_BRIDGE_TOKEN_STORAGE_KEY,
} from '../../../shared/providerSecrets';
import { customMcpConnectionBinding } from '../../../shared/customMcp';

function createMemoryIo(): SecretStorageIo & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    isAvailable: () => true,
    read: (k) => (store.has(k) ? (store.get(k) as string) : null),
    write: (k, v) => {
      store.set(k, v);
      return true;
    },
    remove: (k) => {
      store.delete(k);
      return { success: true };
    },
    list: () => [...store.keys()],
  };
}

it('enumerates only current-owner account reference names without opening records', () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-reference-names-'));
  const previousSession = { ...sessionState }, previousElectron = { ...electronState };
  sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'reference-owner'; electronState.userData = userData;
  const read = vi.spyOn(fs, 'readFileSync');
  const decrypt = vi.spyOn(safeStorage, 'decryptString');
  let restoreList: (() => void) | undefined;
  try {
    const dir = path.join(userData, 'safe-storage'); fs.mkdirSync(dir);
    for (const key of ['owner_reference-owner_ghost_secret_target_token-reused-credential',
      'owner_reference-owner_ghost_secret_target_oauth-accounts', 'owner_reference-owner_ghost_secret_target_token',
      'owner_reference-owner_provider_oauth_example', 'owner_other-owner_ghost_secret_target_other-reused-credential']) {
      fs.writeFileSync(path.join(dir, key + '.enc'), 'unread-test-record');
    }
    const list = vi.spyOn(fs, 'readdirSync'); restoreList = () => list.mockRestore();
    const result = listGhostAccountReferenceKeys(['target']);
    expect(result.map(item => ({ ...item, keys: [...item.keys].sort() }))).toEqual([
      { instanceKey: 'target', keys: ['oauth-accounts', 'token-reused-credential'] },
    ]);
    expect(list).toHaveBeenCalledOnce(); expect(read).not.toHaveBeenCalled(); expect(decrypt).not.toHaveBeenCalled();
    expect(listGhostAccountReferenceKeys([])).toEqual([]); expect(list).toHaveBeenCalledOnce();
  } finally {
    restoreList?.(); read.mockRestore(); decrypt.mockRestore();
    Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

it('quarantines only the unreadable OAuth manifest during uninstall', () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-unreadable-oauth-'));
  const previousSession = { ...sessionState }, previousElectron = { ...electronState };
  const key = 'oauth-accounts';
  const ownerPrefix = 'owner_uninstall-owner_';
  const encrypted = Buffer.from('fake-encrypted-manifest').toString('base64');
  try {
    Object.assign(sessionState, { mode: 'cloud', dataOwnerId: 'uninstall-owner' });
    Object.assign(electronState, { userData, encryptionAvailable: false });
    const dir = path.join(userData, 'safe-storage');
    fs.mkdirSync(dir);
    const active = `${ownerPrefix}${ghostSecretStorageKey('consumer', key)}.enc`;
    const other = `${ownerPrefix}${ghostSecretStorageKey('other', key)}.enc`;
    for (const file of [active, other]) fs.writeFileSync(path.join(dir, file), encrypted);
    expect(() => readGhostOauthManifestForUninstall('consumer', key)).toThrow('safeStorage is unavailable');
    expect(fs.readdirSync(dir).sort()).toEqual([active, other].sort());
    electronState.encryptionAvailable = true;
    electronState.decryptString = () => { throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.'); };
    expect(() => readGhostSecretStrict('consumer', key)).toThrow();
    expect(readGhostOauthManifestForUninstall('consumer', key)).toBeNull();
    const quarantined = fs.readdirSync(dir).find(file => file !== other);
    expect(quarantined).toMatch(/^owner_uninstall-owner_ghost_quarantined_oauth_[a-f0-9]+\.enc$/);
    expect(fs.readFileSync(path.join(dir, quarantined!), 'utf8')).toBe(encrypted);
    expect(isRendererAccessibleSafeStorageKey(quarantined!.slice(ownerPrefix.length, -4))).toBe(false);
    expect(listGhostAccountReferenceKeys(['consumer'])).toEqual([{ instanceKey: 'consumer', keys: [] }]);
    electronState.decryptString = () => 'recovered';
    expect(readGhostSecretStrict('consumer', key)).toBeNull();
    expect(readGhostSecretStrict('other', key)).toBe('recovered');
  } finally {
    Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

describe('ghost secret relocation rollback', () => {
  const source = ghostSecretStorageKey('helper', 'one');
  const destination = ghostSecretStorageKey('_ns__acme__helper', 'one');
  const secondSource = ghostSecretStorageKey('helper', 'two');
  const secondDestination = ghostSecretStorageKey('_ns__acme__helper', 'two');

  it('keeps the destination when restoring the only old copy fails', () => {
    const io = createMemoryIo();
    io.store.set(source, 'fake-one');
    io.store.set(secondSource, 'fake-two');
    const write = io.write;
    const remove = io.remove;
    io.write = (key, value) => key === source ? false : write(key, value);
    io.remove = (key) => key === secondSource ? { success: false } : remove(key);
    expect(() => migrateGhostSecrets('helper', '_ns__acme__helper', io)).toThrow();
    expect(io.store.get(destination)).toBe('fake-one');
    expect(io.store.has(source)).toBe(false);
    expect(io.store.get(secondSource)).toBe('fake-two');
    expect(io.store.has(secondDestination)).toBe(false);
  });

  it('rolls back the current write if removing its source fails', () => {
    const io = createMemoryIo();
    io.store.set(source, 'fake-one');
    io.remove = (key) => key === source ? { success: false } : (io.store.delete(key), { success: true });
    expect(() => migrateGhostSecrets('helper', '_ns__acme__helper', io)).toThrow();
    expect(io.store.get(source)).toBe('fake-one');
    expect(io.store.has(destination)).toBe(false);
  });

  it('does not delete a same-valued destination that predates a later rollback', () => {
    const io = createMemoryIo();
    io.store.set(source, 'fake-one');
    io.store.set(destination, 'fake-one');
    const undo = migrateGhostSecrets('helper', '_ns__acme__helper', io);
    undo();
    expect(io.store.get(source)).toBe('fake-one');
    expect(io.store.get(destination)).toBe('fake-one');
  });
});

describe('providerSecrets registry', () => {
  it('maps known providers to their stable storage keys', () => {
    expect(providerSecretStorageKey('xd')).toBe('api_key');
    expect(providerSecretStorageKey('mivo')).toBe('mivo_api_key');
    expect(providerSecretStorageKey('brave')).toBe('brave_search_api_key');
    expect(providerSecretStorageKey('tavily')).toBe('tavily_api_key');
    expect(providerSecretStorageKey('voice-asr')).toBe('voice_input_asr_api_key');
  });

  it('lists all registered provider ids', () => {
    expect(PROVIDER_SECRET_IDS).toEqual(
      expect.arrayContaining(['xd', 'mivo', 'brave', 'tavily', 'voice-asr']),
    );
  });

  it('keeps the voice ASR key behind its dedicated main-only IPC boundary', () => {
    expect(isRendererAccessibleSafeStorageKey(providerSecretStorageKey('voice-asr'))).toBe(false);
    expect(isRendererAccessibleSafeStorageKey('VOICE_INPUT_ASR_API_KEY')).toBe(false);
    expect(isRendererAccessibleSafeStorageKey(providerSecretStorageKey('xd'))).toBe(true);
    expect(isRendererAccessibleSafeStorageKey(customMcpSecretStorageKey('example'))).toBe(true);
  });

  it('keeps the Gemini API key behind its dedicated main-only IPC boundary', () => {
    expect(isRendererAccessibleSafeStorageKey(providerSecretStorageKey('gemini'))).toBe(false);
    expect(isRendererAccessibleSafeStorageKey('PROVIDER_KEY_GEMINI')).toBe(false);
  });

  it('keeps the OpenAI images API key behind its dedicated main-only IPC boundary', () => {
    expect(isRendererAccessibleSafeStorageKey(providerSecretStorageKey('openai-images'))).toBe(false);
    expect(isRendererAccessibleSafeStorageKey('PROVIDER_KEY_OPENAI_IMAGES')).toBe(false);
  });

  it('keeps daemon-wide remote secrets behind the main-only boundary', () => {
    expect(isRendererAccessibleSafeStorageKey(REMOTE_MCP_BRIDGE_TOKEN_STORAGE_KEY)).toBe(false);
    expect(isRendererAccessibleSafeStorageKey(PI_PROXY_DERIVATION_KEY_STORAGE_KEY)).toBe(false);
  });

  it('keeps custom-provider header blobs behind the main-only boundary', () => {
    const key = customProviderHeaderStorageKey('my_or', 'pi');
    expect(key).toBe('provider_headers_my_or_pi');
    expect(isRendererAccessibleSafeStorageKey(key)).toBe(false);
    expect(() => customProviderHeaderStorageKey('bad/path', 'pi')).toThrow(/illegal characters/);
  });

  it.each(['bot_environment_', `bot_environment_${'a'.repeat(64)}`, 'BOT_ENVIRONMENT_future'])('reserves companion environment key %s for Main', key => {
    expect(isRendererAccessibleSafeStorageKey(key)).toBe(false);
  });

  it('动态键名构造前校验片段字符集,路径逃逸类 id 直接抛错', () => {
    expect(providerOAuthStorageKey('acme-1')).toBe('provider_oauth_acme-1');
    expect(customProviderSecretStorageKey('my_or', 'claude-code')).toBe('provider_key_my_or_claude-code');
    expect(() => providerOAuthStorageKey('x/../../oauth')).toThrow(/illegal characters/);
    expect(() => providerOAuthStorageKey('a.b')).toThrow(/illegal characters/);
    expect(() => customProviderSecretStorageKey('ok', 'claude/../code')).toThrow(/illegal characters/);
  });

  it('意识凭证键名构造(ghost_secret_<ghostId>_<key>),非法片段抛错', () => {
    expect(ghostSecretStorageKey('my-ghost', 'brave_api_key')).toBe('ghost_secret_my-ghost_brave_api_key');
    expect(() => ghostSecretStorageKey('x/../evil', 'k')).toThrow(/illegal characters/);
    expect(() => ghostSecretStorageKey('ok', 'k.ey')).toThrow(/illegal characters/);
  });

  it('企业实例 storage part 与 root 凭证键隔离,且不继承官方别名', () => {
    expect(ghostSecretStorageKey('helper', 'token')).toBe('ghost_secret_helper_token');
    expect(ghostSecretStorageKey('_ns__acme__helper', 'token')).toBe(
      'ghost_secret__ns__acme__helper_token',
    );
    expect(ghostSecretHintStorageKey('_ns__acme__helper', 'token')).toBe(
      'ghost_hint__ns__acme__helper_token',
    );
    expect(ghostSecretStorageKey('_ns__xd__xd-mivo', 'mivo_api_key')).toBe(
      'ghost_secret__ns__xd__xd-mivo_mivo_api_key',
    );
    expect(ghostSecretStorageKey('_ns__xd__xd-mivo', 'mivo_api_key')).not.toBe(
      ghostSecretStorageKey('xd-mivo', 'mivo_api_key'),
    );
    expect(ghostSecretStorageKey('_ns__acme__xd-mivo', 'mivo_api_key')).toBe(
      'ghost_secret__ns__acme__xd-mivo_mivo_api_key',
    );
    expect(ghostSecretStorageKey('_ns__acme__xd-mivo', 'mivo_api_key')).not.toBe(
      ghostSecretStorageKey('xd-mivo', 'mivo_api_key'),
    );
  });

  it('plugin keys do not resolve historical provider aliases', () => {
    for (const [id, secret, provider] of [
      ['cindy-web-search', 'brave_api_key', 'brave'],
      ['cindy-web-search', 'tavily_api_key', 'tavily'],
      ['xd-mivo', 'mivo_api_key', 'mivo'],
    ] as const) {
      expect(ghostSecretStorageKey(id, secret)).toBe(`ghost_secret_${id}_${secret}`);
      expect(ghostSecretStorageKey(id, secret)).not.toBe(providerSecretStorageKey(provider));
    }
  });

  it('意识凭证尾指纹:键名独立前缀(ghost_hint_)+ 短值不产指纹', () => {
    expect(ghostSecretHintStorageKey('my-ghost', 'api_key')).toBe('ghost_hint_my-ghost_api_key');
    expect(() => ghostSecretHintStorageKey('x/../evil', 'k')).toThrow(/illegal characters/);
    expect(ghostSecretHintStorageKey('xd-mivo', 'mivo_api_key')).toBe('ghost_hint_xd-mivo_mivo_api_key');

    expect(deriveGhostSecretTail('mivo_abcdefgh1234')).toBe('1234');
    expect(deriveGhostSecretTail('x'.repeat(GHOST_SECRET_TAIL_MIN_VALUE_CHARS))).toBe('xxxx');
    expect(deriveGhostSecretTail('x'.repeat(GHOST_SECRET_TAIL_MIN_VALUE_CHARS - 1))).toBeNull();
    expect(deriveGhostSecretTail('')).toBeNull();
  });

  it('every registered storage key is a valid safe-storage key name', () => {
    const valid = /^[a-zA-Z0-9_-]+$/;
    for (const id of PROVIDER_SECRET_IDS) {
      expect(providerSecretStorageKey(id)).toMatch(valid);
    }
  });

  it('strict custom-provider snapshot treats a missing file as absent when encryption is unavailable', () => {
    const previousMode = sessionState.mode;
    const previousOwnerId = sessionState.dataOwnerId;
    sessionState.mode = 'cloud';
    sessionState.dataOwnerId = `missing-key-owner-${process.pid}`;
    try {
      expect(
        readCustomProviderKeyForMutation(`missing-key-provider-${process.pid}`, 'codex'),
      ).toBeNull();
    } finally {
      sessionState.mode = previousMode;
      sessionState.dataOwnerId = previousOwnerId;
    }
  });

  it('strict custom-provider snapshot reports ciphertext that exists but cannot be decrypted', () => {
    const previousMode = sessionState.mode;
    const previousOwnerId = sessionState.dataOwnerId;
    const previousElectron = { ...electronState };
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-provider-secret-'));
    const ownerId = 'undecryptable-owner';
    const providerId = 'undecryptable-provider';
    sessionState.mode = 'cloud';
    sessionState.dataOwnerId = ownerId;
    electronState.userData = userData;
    electronState.encryptionAvailable = true;
    electronState.decryptString = () => {
      throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
    };
    try {
      const secretDir = path.join(userData, 'safe-storage');
      fs.mkdirSync(secretDir, { recursive: true });
      const garbage = Buffer.from('not-a-safe-storage-blob').toString('base64');
      for (const logicalKey of [
        customProviderSecretStorageKey(providerId, 'codex'),
        customProviderHeaderStorageKey(providerId, 'codex'),
      ]) {
        const scopedKey = resolveOwnerScopedSecretStorageKey(logicalKey);
        if (!scopedKey) throw new Error('test owner session is not scoped');
        fs.writeFileSync(path.join(secretDir, `${scopedKey}.enc`), garbage, 'utf-8');
      }

      expect(readCustomProviderKeyForMutation(providerId, 'codex')).toBe(
        UNRECOVERABLE_PROVIDER_CREDENTIAL,
      );
      expect(readCustomProviderHeadersForMutation(providerId, 'codex')).toBe(
        UNRECOVERABLE_PROVIDER_CREDENTIAL,
      );
      electronState.decryptString = () => '["not","an","object"]';
      expect(readCustomProviderHeadersForMutation(providerId, 'codex')).toBe(
        UNRECOVERABLE_PROVIDER_CREDENTIAL,
      );
      electronState.encryptionAvailable = false;
      expect(() => readCustomProviderKeyForMutation(providerId, 'codex')).toThrow(
        /encryption is unavailable/,
      );
      expect(() => readCustomProviderHeadersForMutation(providerId, 'codex')).toThrow(
        /encryption is unavailable/,
      );
    } finally {
      sessionState.mode = previousMode;
      sessionState.dataOwnerId = previousOwnerId;
      Object.assign(electronState, previousElectron);
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });

  it('strict Ghost reconciliation treats a missing file as absent when encryption is unavailable', () => {
    const previousMode = sessionState.mode;
    const previousOwnerId = sessionState.dataOwnerId;
    sessionState.mode = 'cloud';
    sessionState.dataOwnerId = `missing-ghost-owner-${process.pid}`;
    try {
      expect(
        readGhostSecretStrict(`missing-ghost-${process.pid}`, 'oauth_accounts'),
      ).toBeNull();
    } finally {
      sessionState.mode = previousMode;
      sessionState.dataOwnerId = previousOwnerId;
    }
  });
});

describe('providerSecretStore', () => {
  let io: ReturnType<typeof createMemoryIo>;

  beforeEach(() => {
    io = createMemoryIo();
    setProviderSecretsClearedListener(() => {});
  });

  it('set then get round-trips by provider id, keyed by storage name', () => {
    const store = createProviderSecretStore(io);
    expect(store.set('xd', 'sk-test')).toBe(true);
    expect(store.get('xd')).toBe('sk-test');
    expect(io.store.get('api_key')).toBe('sk-test');
    expect(io.store.has('xd')).toBe(false);
  });

  it('get returns null for an unconfigured provider', () => {
    const store = createProviderSecretStore(io);
    expect(store.get('mivo')).toBeNull();
    expect(store.has('mivo')).toBe(false);
  });

  it('has reflects presence after set', () => {
    const store = createProviderSecretStore(io);
    store.set('mivo', 'mivo_abc');
    expect(store.has('mivo')).toBe(true);
  });

  it('remove deletes the secret and is idempotent', () => {
    const store = createProviderSecretStore(io);
    store.set('xd', 'sk-x');
    expect(store.remove('xd')).toEqual({ success: true });
    expect(store.get('xd')).toBeNull();
    expect(store.remove('xd')).toEqual({ success: true });
  });

  it('isolates providers by storage key', () => {
    const store = createProviderSecretStore(io);
    store.set('xd', 'sk-xd');
    store.set('mivo', 'mivo_m');
    store.remove('xd');
    expect(store.get('xd')).toBeNull();
    expect(store.get('mivo')).toBe('mivo_m');
  });

  it('get/has swallow io.read errors and return null/false', () => {
    const throwingIo: SecretStorageIo = {
      isAvailable: () => true,
      read: () => {
        throw new Error('boom');
      },
      write: () => false,
      remove: () => ({ success: true }),
      list: () => [],
    };
    const store = createProviderSecretStore(throwingIo);
    expect(store.get('xd')).toBeNull();
    expect(store.has('xd')).toBe(false);
  });
});

describe('readGhostSecretTailFromIo(尾指纹读取 + 老键懒回填)', () => {
  let io: ReturnType<typeof createMemoryIo>;

  beforeEach(() => {
    io = createMemoryIo();
    setProviderSecretsClearedListener(() => {});
  });

  it('已有预截指纹时直接回,不碰密文', () => {
    io.store.set(ghostSecretHintStorageKey('my-ghost', 'api_key'), '1234');
    expect(readGhostSecretTailFromIo(io, 'my-ghost', 'api_key')).toBe('1234');
  });

  it('老键无指纹但密文存在 → 懒回填:补截落库并返回', () => {
    io.store.set(ghostSecretStorageKey('my-ghost', 'api_key'), 'mivo_abcdefgh5678');
    expect(readGhostSecretTailFromIo(io, 'my-ghost', 'api_key')).toBe('5678');
    expect(io.store.get(ghostSecretHintStorageKey('my-ghost', 'api_key'))).toBe('5678');
  });

  it('reads only a migrated instance key and never the old provider alias', () => {
    io.store.set(providerSecretStorageKey('mivo'), 'old-provider-secret-9999');
    expect(readGhostSecretTailFromIo(io, 'xd-mivo', 'mivo_api_key')).toBeNull();
    io.store.set(ghostSecretStorageKey('xd-mivo', 'mivo_api_key'), 'migrated-secret-1234');
    expect(readGhostSecretTailFromIo(io, 'xd-mivo', 'mivo_api_key')).toBe('1234');
    expect(readGhostSecretTailFromIo(io, '_ns__local__xd-mivo', 'mivo_api_key')).toBeNull();
  });

  it('没存过 / 值太短不产指纹 → null 且不落回填键', () => {
    expect(readGhostSecretTailFromIo(io, 'my-ghost', 'api_key')).toBeNull();
    io.store.set(ghostSecretStorageKey('my-ghost', 'api_key'), 'short');
    expect(readGhostSecretTailFromIo(io, 'my-ghost', 'api_key')).toBeNull();
    expect(io.store.has(ghostSecretHintStorageKey('my-ghost', 'api_key'))).toBe(false);
  });

  it('io 抛错 → 吞掉回 null(端点侧降级成只显示已保存)', () => {
    const throwing: SecretStorageIo = {
      isAvailable: () => true,
      read: () => {
        throw new Error('boom');
      },
      write: () => false,
      remove: () => ({ success: true }),
      list: () => [],
    };
    expect(readGhostSecretTailFromIo(throwing, 'my-ghost', 'api_key')).toBeNull();
  });
});

describe('providerSecretStore account boundary (clearAll + reconcileOwner)', () => {
  let io: ReturnType<typeof createMemoryIo>;

  beforeEach(() => {
    io = createMemoryIo();
    setProviderSecretsClearedListener(() => {});
  });

  it('clearAll removes every registered provider secret', () => {
    const store = createProviderSecretStore(io);
    store.set('xd', 'sk-x');
    store.set('mivo', 'mivo_m');
    io.store.set(REMOTE_MCP_BRIDGE_TOKEN_STORAGE_KEY, 'remote-token');
    io.store.set(PI_PROXY_DERIVATION_KEY_STORAGE_KEY, 'pi-key');
    store.clearAll();
    expect(store.get('xd')).toBeNull();
    expect(store.get('mivo')).toBeNull();
    expect(io.store.has(REMOTE_MCP_BRIDGE_TOKEN_STORAGE_KEY)).toBe(false);
    expect(io.store.has(PI_PROXY_DERIVATION_KEY_STORAGE_KEY)).toBe(false);
  });

  it('换账号清理连带动态键名密钥：provider_oauth_* blob 与 provider_key_* 自定义 key', () => {
    const store = createProviderSecretStore(io);
    store.reconcileOwner('user-A');
    io.store.set('provider_oauth_acme', '{"access_token":"at-A"}');
    io.store.set('provider_key_myor_claude-code', 'sk-custom-A');
    io.store.set('unrelated_key', 'keep-me');
    const res = store.reconcileOwner('user-B');
    expect(res).toEqual({ cleared: true });
    expect(io.store.has('provider_oauth_acme')).toBe(false);
    expect(io.store.has('provider_key_myor_claude-code')).toBe(false);
    expect(io.store.get('unrelated_key')).toBe('keep-me');
  });

  it('clearAll also sweeps dynamic custom MCP bearer tokens (mcp_token_*)', () => {
    const store = createProviderSecretStore(io);
    store.set('xd', 'sk-x');
    io.store.set(customMcpSecretStorageKey('dida365'), 'mcp-secret-1');
    io.store.set(customMcpSecretStorageKey('slack'), 'mcp-secret-2');
    store.clearAll();
    expect(store.get('xd')).toBeNull();
    expect(io.store.has(customMcpSecretStorageKey('dida365'))).toBe(false);
    expect(io.store.has(customMcpSecretStorageKey('slack'))).toBe(false);
  });

  it('clearAll 连带清扫意识 network 槽凭证(ghost_secret_*)与尾指纹(ghost_hint_*)', () => {
    const store = createProviderSecretStore(io);
    io.store.set(ghostSecretStorageKey('web-search', 'brave_api_key'), 'BSA-xxx');
    io.store.set(ghostSecretStorageKey('web-search', 'tavily_api_key'), 'tvly-xxx');
    io.store.set(ghostSecretHintStorageKey('my-ghost', 'api_key'), '1234');
    io.store.set('unrelated_key', 'keep-me');
    store.clearAll();
    expect(io.store.has(ghostSecretStorageKey('web-search', 'brave_api_key'))).toBe(false);
    expect(io.store.has(ghostSecretStorageKey('web-search', 'tavily_api_key'))).toBe(false);
    expect(io.store.has(ghostSecretHintStorageKey('my-ghost', 'api_key'))).toBe(false);
    expect(io.store.get('unrelated_key')).toBe('keep-me');
  });

  it('reconcileOwner for a different user clears custom MCP tokens (no cross-account bleed)', () => {
    const store = createProviderSecretStore(io);
    store.reconcileOwner('user-A');
    io.store.set(customMcpSecretStorageKey('dida365'), 'A-token');
    const res = store.reconcileOwner('user-B');
    expect(res).toEqual({ cleared: true });
    expect(io.store.has(customMcpSecretStorageKey('dida365'))).toBe(false);
  });

  it('reconcileOwner on first login (no prior owner) keeps keys and records owner', () => {
    const store = createProviderSecretStore(io);
    store.set('xd', 'sk-x');
    const res = store.reconcileOwner('user-A');
    expect(res).toEqual({ cleared: false });
    expect(store.get('xd')).toBe('sk-x');
    expect(store.getOwnerUserId()).toBe('user-A');
  });

  it('reconcileOwner for the same user keeps keys (logout / expiry re-login)', () => {
    const store = createProviderSecretStore(io);
    store.reconcileOwner('user-A');
    store.set('xd', 'sk-x');
    store.set('mivo', 'mivo_m');
    const res = store.reconcileOwner('user-A');
    expect(res).toEqual({ cleared: false });
    expect(store.get('xd')).toBe('sk-x');
    expect(store.get('mivo')).toBe('mivo_m');
  });

  it('reconcileOwner for a different user clears keys and updates owner (no cross-account bleed)', () => {
    const store = createProviderSecretStore(io);
    store.reconcileOwner('user-A');
    store.set('xd', 'sk-A');
    store.set('mivo', 'mivo_A');
    const res = store.reconcileOwner('user-B');
    expect(res).toEqual({ cleared: true });
    expect(store.get('xd')).toBeNull();
    expect(store.get('mivo')).toBeNull();
    expect(store.getOwnerUserId()).toBe('user-B');
  });

  it('owner-scoped reconcile invalidates memory caches once per committed owner without clearing files', () => {
    sessionState.mode = 'cloud';
    sessionState.dataOwnerId = 'user-A';
    const listener = vi.fn();
    setProviderSecretsClearedListener(listener);
    const ownerScopedIo = { ...io, ownerScoped: true };
    const store = createProviderSecretStore(ownerScopedIo);

    expect(store.reconcileOwner('user-A')).toEqual({ cleared: false });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.reconcileOwner('user-A')).toEqual({ cleared: false });
    expect(listener).toHaveBeenCalledTimes(1);

    sessionState.dataOwnerId = 'user-B';
    io.store.set('owner_user-A_provider_oauth_acme', 'token-A');
    io.store.set('owner_user-B_provider_oauth_acme', 'token-B');
    expect(store.reconcileOwner('user-B')).toEqual({ cleared: false });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(io.store.get('owner_user-A_provider_oauth_acme')).toBe('token-A');
    expect(io.store.get('owner_user-B_provider_oauth_acme')).toBe('token-B');
  });
});


it('checks companion environment presence without decrypting or unlocking the vault', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-bot-secret-presence-'));
  const previous = { ...electronState };
  const previousSession = { ...sessionState };
  try {
    electronState.userData = root; electronState.encryptionAvailable = false;
    electronState.decryptString = () => { throw new Error('must not decrypt'); };
    sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'presence-owner';
    const key = `bot_environment_${'a'.repeat(64)}`;
    expect(botEnvironmentSecretIo.has(key)).toBe(false);
    const directory = path.join(root, 'safe-storage');
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, `${resolveOwnerScopedSecretStorageKey(key)}.enc`), 'encrypted fixture');
    expect(botEnvironmentSecretIo.has(key)).toBe(true);
    sessionState.dataOwnerId = 'different-owner';
    expect(botEnvironmentSecretIo.has(key)).toBe(false);
    expect(() => botEnvironmentSecretIo.has('../unexpected')).toThrow('Invalid companion secret key');
    sessionState.dataOwnerId = 'presence-owner';
    const scoped = resolveOwnerScopedSecretStorageKey(key)!;
    fs.unlinkSync(path.join(directory, `${scoped}.enc`));
    const temporary = `${scoped}.enc.aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.tmp`;
    fs.writeFileSync(path.join(directory, temporary), 'encrypted interrupted fixture');
    fs.writeFileSync(path.join(directory, 'unrelated.enc'), 'unrelated fixture');
    expect(botEnvironmentSecretIo.has(key)).toBe(true);
    expect(botEnvironmentSecretIo.remove(key)).toBe(true);
    expect(fs.readdirSync(directory)).toEqual(['unrelated.enc']);
  } finally {
    Object.assign(electronState, previous); Object.assign(sessionState, previousSession);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('setup builtin secret presence', () => {
  it('uses only the current owner standard slot and propagates IO failures without decrypting', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-presence-'));
    const decrypt = vi.fn(() => { throw new Error('must not decrypt before consent'); });
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      electronState.decryptString = decrypt;
      const dir = path.join(root, 'safe-storage');
      fs.mkdirSync(dir);
      const logical = providerSecretStorageKey('brave');
      fs.writeFileSync(path.join(dir, `${logical}.enc`), 'invalid-unscoped-test');
      expect(providerSecretSavedForSetup('brave')).toBe(false);
      const scoped = resolveOwnerScopedSecretStorageKey(logical)!;
      fs.writeFileSync(path.join(dir, `${scoped}.enc`), 'invalid-owner-test');
      expect(providerSecretSavedForSetup('brave')).toBe(true);
      sessionState.dataOwnerId = 'owner-b';
      expect(providerSecretSavedForSetup('brave')).toBe(false);
      sessionState.dataOwnerId = null;
      expect(providerSecretSavedForSetup('brave')).toBe(false);
      sessionState.dataOwnerId = 'owner-a';
      const stat = vi.spyOn(fs, 'statSync').mockImplementation(() => {
        throw Object.assign(new Error('test permission failure'), { code: 'EACCES' });
      });
      try {
        expect(() => providerSecretSavedForSetup('brave')).toThrow('test permission failure');
        expect(decrypt).not.toHaveBeenCalled();
      } finally {
        stat.mockRestore();
      }
    } finally {
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('custom MCP token replacement', () => {
  it.each(['encrypt', 'write', 'rename'] as const)(
    'preserves old ciphertext and cleans its temporary file after %s failure', (failure) => {
      const previousSession = { ...sessionState };
      const previousElectron = { ...electronState };
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-atomic-'));
      const realWrite = fs.writeFileSync;
      const spies: Array<{ mockRestore(): void }> = [];
      try {
        sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
        electronState.userData = root; electronState.encryptionAvailable = true;
        const directory = path.join(root, 'safe-storage');
        fs.mkdirSync(directory);
        const key = resolveOwnerScopedSecretStorageKey(customMcpSecretStorageKey('test-mcp'))!;
        const target = path.join(directory, `${key}.enc`);
        const old = Buffer.from('old fake ciphertext').toString('base64');
        fs.writeFileSync(target, old);
        spies.push(vi.spyOn(safeStorage, 'encryptString').mockImplementation(() => {
          if (failure === 'encrypt') throw new Error('fake encryption failure');
          return Buffer.from('new fake ciphertext');
        }));
        if (failure === 'write') {
          spies.push(vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
            realWrite(file, String(data).slice(0, 4), options);
            throw new Error('fake partial write failure');
          }));
        }
        if (failure === 'rename') {
          spies.push(vi.spyOn(fs, 'renameSync').mockImplementation(() => {
            throw new Error('fake replacement refusal');
          }));
        }
        expect(storeCustomMcpToken('test-mcp', 'fake-new-token')).toBe(false);
        expect(fs.readFileSync(target, 'utf8')).toBe(old);
        expect(fs.readdirSync(directory)).toEqual([`${key}.enc`]);
      } finally {
        for (const spy of spies.reverse()) spy.mockRestore();
        Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('publishes a staged replacement token only after commit and provider refresh', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-token-generation-'));
    const encryptSpy = vi.spyOn(safeStorage, 'encryptString').mockImplementation(value => Buffer.from(value));
    const decryptSpy = vi.spyOn(safeStorage, 'decryptString').mockImplementation(value => value.toString('utf8'));
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const logical = customMcpSecretStorageKey('test-mcp');
      const target = path.join(directory, `${resolveOwnerScopedSecretStorageKey(logical)}.enc`);
      fs.writeFileSync(target, Buffer.from('old-token').toString('base64'));
      expect(readCustomMcpToken('test-mcp')).toBe('old-token');
      const mutation = captureCustomMcpTokenMutation('test-mcp')!;
      const writeTx = mutation.write('new-token')!;
      expect(readCustomMcpToken('test-mcp')).toBe('old-token');
      writeTx.commit();
      expect(readCustomMcpToken('test-mcp')).toBe('old-token');
      expect(readCustomMcpTokenCommitted('test-mcp')).toBe('new-token');
      releaseCommittedCustomMcpTokenOverrides();
      expect(readCustomMcpToken('test-mcp')).toBe('new-token');

      const removeTx = mutation.remove()!;
      expect(readCustomMcpToken('test-mcp')).toBe(null);
      removeTx.rollback();
      expect(readCustomMcpToken('test-mcp')).toBe('new-token');
      releaseCommittedCustomMcpTokenOverrides();
      const commitRemoveTx = mutation.remove()!;
      commitRemoveTx.commit();
      releaseCommittedCustomMcpTokenOverrides();
      expect(readCustomMcpToken('test-mcp')).toBe(null);
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      encryptSpy.mockRestore(); decryptSpy.mockRestore();
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves a staged token on startup only when the persisted connection binding matches', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-token-pending-'));
    const encryptSpy = vi.spyOn(safeStorage, 'encryptString').mockImplementation(value => Buffer.from(value));
    const decryptSpy = vi.spyOn(safeStorage, 'decryptString').mockImplementation(value => value.toString('utf8'));
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const logical = customMcpSecretStorageKey('test-mcp');
      const target = path.join(directory, `${resolveOwnerScopedSecretStorageKey(logical)}.enc`);
      fs.writeFileSync(target, Buffer.from('old-token').toString('base64'));
      const oldConfig = { id: 'test-mcp', transport: 'http' as const, url: 'https://old.example', headers: {} };
      const newConfig = { ...oldConfig, url: 'https://new.example' };
      const binding = customMcpConnectionBinding(newConfig);
      const mutation = captureCustomMcpTokenMutation('test-mcp', binding)!;
      const failPromotion = () => {
        const tx = mutation.write('crash-token');
        expect(tx).not.toBeNull();
        const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
          throw new Error('disk full');
        });
        try {
          expect(() => tx!.commit()).toThrow('MCP_TOKEN_PROMOTION_FAILED');
        } finally {
          renameSpy.mockRestore();
        }
      };
      failPromotion();
      expect(() => resolvePendingCustomMcpTokens([oldConfig])).toThrow('MCP_TOKEN_PROMOTION_FAILED');
      expect(fs.readFileSync(target, 'utf8')).toBe(Buffer.from('old-token').toString('base64'));
      expect(fs.readdirSync(directory).filter(name => name.includes('mcp_pending_test-mcp'))).toHaveLength(1);
      resolvePendingCustomMcpTokens([newConfig]);
      expect(fs.readFileSync(target, 'utf8')).toBe(Buffer.from('crash-token').toString('base64'));
    } finally {
      encryptSpy.mockRestore(); decryptSpy.mockRestore();
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps pending records disjoint from live ids and skips active saves during recovery', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-token-disjoint-'));
    const encryptSpy = vi.spyOn(safeStorage, 'encryptString').mockImplementation(value => Buffer.from(value));
    const decryptSpy = vi.spyOn(safeStorage, 'decryptString').mockImplementation(value => value.toString('utf8'));
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const fooPending = resolveOwnerScopedSecretStorageKey(customMcpPendingStorageKey('foo'))!;
      const fooPendingLive = resolveOwnerScopedSecretStorageKey(customMcpSecretStorageKey('foo_pending'))!;
      fs.writeFileSync(path.join(directory, `${fooPendingLive}.enc`), Buffer.from('live-foo-pending').toString('base64'));
      const fooConfig = { id: 'foo', transport: 'http' as const, url: 'https://foo.example', headers: {} };
      const mutation = captureCustomMcpTokenMutation('foo', customMcpConnectionBinding(fooConfig))!;
      const tx = mutation.write('foo-new-token')!;
      expect(fs.existsSync(path.join(directory, `${fooPendingLive}.enc`))).toBe(true);
      expect(fs.readFileSync(path.join(directory, `${fooPendingLive}.enc`), 'utf8')).toBe(Buffer.from('live-foo-pending').toString('base64'));
      resolvePendingCustomMcpTokens([fooConfig]);
      expect(fs.existsSync(path.join(directory, `${fooPending}.enc`))).toBe(true);
      tx.commit();
      expect(fs.readFileSync(path.join(directory, `${fooPendingLive}.enc`), 'utf8')).toBe(Buffer.from('live-foo-pending').toString('base64'));
      expect(fs.existsSync(path.join(directory, `${fooPending}.enc`))).toBe(false);
    } finally {
      encryptSpy.mockRestore(); decryptSpy.mockRestore();
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('restores the previous pending record on retry rollback and guards until release', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-token-retry-'));
    const encryptSpy = vi.spyOn(safeStorage, 'encryptString').mockImplementation(value => Buffer.from(value));
    const decryptSpy = vi.spyOn(safeStorage, 'decryptString').mockImplementation(value => value.toString('utf8'));
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const logical = customMcpSecretStorageKey('test-mcp');
      const target = path.join(directory, `${resolveOwnerScopedSecretStorageKey(logical)}.enc`);
      fs.writeFileSync(target, Buffer.from('old-token').toString('base64'));
      const configA = { id: 'test-mcp', transport: 'http' as const, url: 'https://a.example', headers: {} };
      const configB = { ...configA, url: 'https://b.example' };
      const mutationA = captureCustomMcpTokenMutation('test-mcp', customMcpConnectionBinding(configA))!;
      const txA = mutationA.write('token-a')!;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('disk full');
      });
      expect(() => txA.commit()).toThrow('MCP_TOKEN_PROMOTION_FAILED');
      renameSpy.mockRestore();
      const mutationB = captureCustomMcpTokenMutation('test-mcp', customMcpConnectionBinding(configB))!;
      const txB = mutationB.write('token-b')!;
      txB.rollback();
      resolvePendingCustomMcpTokens([configA]);
      expect(fs.readFileSync(target, 'utf8')).toBe(Buffer.from('token-a').toString('base64'));
      expect(readCustomMcpToken('test-mcp')).toBe('old-token');
      releaseCommittedCustomMcpTokenOverrides();
      expect(readCustomMcpToken('test-mcp')).toBe('token-a');
    } finally {
      releaseCommittedCustomMcpTokenOverrides();
      encryptSpy.mockRestore(); decryptSpy.mockRestore();
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the read guard until deletion is published and clears pending state', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-token-delete-guard-'));
    const encryptSpy = vi.spyOn(safeStorage, 'encryptString').mockImplementation(value => Buffer.from(value));
    const decryptSpy = vi.spyOn(safeStorage, 'decryptString').mockImplementation(value => value.toString('utf8'));
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const logical = customMcpSecretStorageKey('test-mcp');
      const target = path.join(directory, `${resolveOwnerScopedSecretStorageKey(logical)}.enc`);
      fs.writeFileSync(target, Buffer.from('old-token').toString('base64'));
      const config = { id: 'test-mcp', transport: 'http' as const, url: 'https://mcp.example', headers: {} };
      const mutation = captureCustomMcpTokenMutation('test-mcp', customMcpConnectionBinding(config))!;
      const tx = mutation.write('new-token')!;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('disk full');
      });
      expect(() => tx.commit()).toThrow('MCP_TOKEN_PROMOTION_FAILED');
      renameSpy.mockRestore();
      clearCustomMcpTokenState('test-mcp');
      expect(readCustomMcpTokenCommitted('test-mcp')).toBe('old-token');
      expect(readCustomMcpToken('test-mcp')).toBe('old-token');
      releaseCommittedCustomMcpTokenOverrides();
      expect(readCustomMcpToken('test-mcp')).toBe('old-token');
    } finally {
      releaseCommittedCustomMcpTokenOverrides();
      encryptSpy.mockRestore(); decryptSpy.mockRestore();
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('restores the previous pending generation after a rollback restore failure', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-token-backup-'));
    const encryptSpy = vi.spyOn(safeStorage, 'encryptString').mockImplementation(value => Buffer.from(value));
    const decryptSpy = vi.spyOn(safeStorage, 'decryptString').mockImplementation(value => value.toString('utf8'));
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const logical = customMcpSecretStorageKey('test-mcp');
      const target = path.join(directory, `${resolveOwnerScopedSecretStorageKey(logical)}.enc`);
      fs.writeFileSync(target, Buffer.from('old-token').toString('base64'));
      const pendingTarget = path.join(directory, `${resolveOwnerScopedSecretStorageKey(customMcpPendingStorageKey('test-mcp'))}.enc`);
      const configA = { id: 'test-mcp', transport: 'http' as const, url: 'https://a.example', headers: {} };
      const configB = { ...configA, url: 'https://b.example' };
      const mutationA = captureCustomMcpTokenMutation('test-mcp', customMcpConnectionBinding(configA))!;
      const txA = mutationA.write('token-a')!;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('disk full');
      });
      expect(() => txA.commit()).toThrow('MCP_TOKEN_PROMOTION_FAILED');
      renameSpy.mockRestore();
      const mutationB = captureCustomMcpTokenMutation('test-mcp', customMcpConnectionBinding(configB))!;
      const txB = mutationB.write('token-b')!;
      const realRename = fs.renameSync;
      const restoreSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
        if (destination === pendingTarget) throw new Error('disk full');
        return realRename(source, destination);
      });
      txB.rollback();
      restoreSpy.mockRestore();
      expect(captureCustomMcpTokenMutation('test-mcp', customMcpConnectionBinding(configB))!.write('token-c')).toBeNull();
      resolvePendingCustomMcpTokens([configA]);
      expect(fs.readFileSync(target, 'utf8')).toBe(Buffer.from('token-a').toString('base64'));
      expect(fs.readdirSync(directory).filter(name => name.includes('mcp_pending_') || name.includes('mcp_txbackup_'))).toEqual([]);
      releaseCommittedCustomMcpTokenOverrides();
      expect(readCustomMcpToken('test-mcp')).toBe('token-a');
    } finally {
      releaseCommittedCustomMcpTokenOverrides();
      encryptSpy.mockRestore(); decryptSpy.mockRestore();
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects committed export when a persisted pending record remains after restart', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-token-persisted-'));
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const pendingScoped = resolveOwnerScopedSecretStorageKey(customMcpPendingStorageKey('restart-mcp'))!;
      const payload = JSON.stringify({
        binding: customMcpConnectionBinding({ transport: 'http', url: 'https://new.example', headers: {} }),
        action: 'write',
        token: 'staged-token',
      });
      fs.writeFileSync(path.join(directory, `${pendingScoped}.enc`), Buffer.from(payload).toString('base64'));
      expect(() => readCustomMcpTokenCommitted('restart-mcp')).toThrow('MCP_TOKEN_PROMOTION_FAILED');
      fs.rmSync(path.join(directory, `${pendingScoped}.enc`));
      expect(readCustomMcpTokenCommitted('restart-mcp')).toBe(null);
    } finally {
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks recovery when an existing pending record cannot be read', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-token-unreadable-'));
    const encryptSpy = vi.spyOn(safeStorage, 'encryptString').mockImplementation(value => Buffer.from(value));
    const decryptSpy = vi.spyOn(safeStorage, 'decryptString').mockImplementation(value => value.toString('utf8'));
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const config = { id: 'test-mcp', transport: 'http' as const, url: 'https://mcp.example', headers: {} };
      const mutation = captureCustomMcpTokenMutation('test-mcp', customMcpConnectionBinding(config))!;
      const tx = mutation.write('new-token')!;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('disk full');
      });
      expect(() => tx.commit()).toThrow('MCP_TOKEN_PROMOTION_FAILED');
      renameSpy.mockRestore();
      electronState.encryptionAvailable = false;
      expect(() => resolvePendingCustomMcpTokens([config])).toThrow('MCP_TOKEN_PROMOTION_FAILED');
      electronState.encryptionAvailable = true;
      resolvePendingCustomMcpTokens([config]);
      const target = path.join(directory, `${resolveOwnerScopedSecretStorageKey(customMcpSecretStorageKey('test-mcp'))}.enc`);
      expect(fs.readFileSync(target, 'utf8')).toBe(Buffer.from('new-token').toString('base64'));
    } finally {
      releaseCommittedCustomMcpTokenOverrides();
      encryptSpy.mockRestore(); decryptSpy.mockRestore();
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('ignores a stale backup after a successful same-binding retry commit', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-token-stale-backup-'));
    const encryptSpy = vi.spyOn(safeStorage, 'encryptString').mockImplementation(value => Buffer.from(value));
    const decryptSpy = vi.spyOn(safeStorage, 'decryptString').mockImplementation(value => value.toString('utf8'));
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const logical = customMcpSecretStorageKey('test-mcp');
      const target = path.join(directory, `${resolveOwnerScopedSecretStorageKey(logical)}.enc`);
      fs.writeFileSync(target, Buffer.from('old-token').toString('base64'));
      const config = { id: 'test-mcp', transport: 'http' as const, url: 'https://mcp.example', headers: {} };
      const binding = customMcpConnectionBinding(config);
      const mutationA = captureCustomMcpTokenMutation('test-mcp', binding)!;
      const txA = mutationA.write('first-token')!;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('disk full');
      });
      expect(() => txA.commit()).toThrow('MCP_TOKEN_PROMOTION_FAILED');
      renameSpy.mockRestore();
      const mutationB = captureCustomMcpTokenMutation('test-mcp', binding)!;
      const txB = mutationB.write('latest-token')!;
      const backupPath = path.join(directory, `${resolveOwnerScopedSecretStorageKey(customMcpPendingBackupStorageKey('test-mcp'))}.enc`);
      const realUnlink = fs.unlinkSync;
      const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((entry) => {
        if (String(entry) === backupPath) throw Object.assign(new Error('locked'), { code: 'EACCES' });
        return realUnlink(entry);
      });
      try {
        txB.commit();
      } finally {
        unlinkSpy.mockRestore();
      }
      expect(fs.readFileSync(target, 'utf8')).toBe(Buffer.from('latest-token').toString('base64'));
      expect(fs.existsSync(backupPath)).toBe(true);
      resolvePendingCustomMcpTokens([config]);
      expect(fs.readFileSync(target, 'utf8')).toBe(Buffer.from('latest-token').toString('base64'));
      expect(fs.existsSync(backupPath)).toBe(false);
    } finally {
      releaseCommittedCustomMcpTokenOverrides();
      encryptSpy.mockRestore(); decryptSpy.mockRestore();
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('clears the active mutation when pending cleanup throws', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-token-cleanup-'));
    const encryptSpy = vi.spyOn(safeStorage, 'encryptString').mockImplementation(value => Buffer.from(value));
    const decryptSpy = vi.spyOn(safeStorage, 'decryptString').mockImplementation(value => value.toString('utf8'));
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const config = { id: 'test-mcp', transport: 'http' as const, url: 'https://mcp.example', headers: {} };
      const mutation = captureCustomMcpTokenMutation('test-mcp', customMcpConnectionBinding(config))!;
      const tx = mutation.write('new-token')!;
      const realUnlink = fs.unlinkSync;
      const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((entry) => {
        if (String(entry).includes('mcp_pending_')) throw Object.assign(new Error('locked'), { code: 'EACCES' });
        return realUnlink(entry);
      });
      try {
        expect(() => tx.commit()).toThrow();
      } finally {
        unlinkSpy.mockRestore();
      }
      resolvePendingCustomMcpTokens([config]);
      expect(readCustomMcpTokenCommitted('test-mcp')).toBe('new-token');
      releaseCommittedCustomMcpTokenOverrides();
      expect(readCustomMcpToken('test-mcp')).toBe('new-token');
    } finally {
      releaseCommittedCustomMcpTokenOverrides();
      encryptSpy.mockRestore(); decryptSpy.mockRestore();
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails commit when the staged token cannot be promoted', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-token-promote-'));
    const encryptSpy = vi.spyOn(safeStorage, 'encryptString').mockImplementation(value => Buffer.from(value));
    const decryptSpy = vi.spyOn(safeStorage, 'decryptString').mockImplementation(value => value.toString('utf8'));
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const logical = customMcpSecretStorageKey('test-mcp');
      const target = path.join(directory, `${resolveOwnerScopedSecretStorageKey(logical)}.enc`);
      fs.writeFileSync(target, Buffer.from('old-token').toString('base64'));
      const config = { id: 'test-mcp', transport: 'http' as const, url: 'https://mcp.example', headers: {} };
      const mutation = captureCustomMcpTokenMutation('test-mcp', customMcpConnectionBinding(config))!;
      const tx = mutation.write('new-token')!;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('disk full');
      });
      expect(() => tx.commit()).toThrow('MCP_TOKEN_PROMOTION_FAILED');
      expect(() => readCustomMcpTokenCommitted('test-mcp')).toThrow('MCP_TOKEN_PROMOTION_FAILED');
      expect(() => resolvePendingCustomMcpTokens([config])).toThrow('MCP_TOKEN_PROMOTION_FAILED');
      renameSpy.mockRestore();
      expect(readCustomMcpToken('test-mcp')).toBe('old-token');
      resolvePendingCustomMcpTokens([config]);
      expect(fs.readFileSync(target, 'utf8')).toBe(Buffer.from('new-token').toString('base64'));
      expect(readCustomMcpTokenCommitted('test-mcp')).toBe('new-token');
      releaseCommittedCustomMcpTokenOverrides();
    } finally {
      releaseCommittedCustomMcpTokenOverrides();
      encryptSpy.mockRestore(); decryptSpy.mockRestore();
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the guarded token visible when rollback restoration fails', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-rollback-restore-'));
    const encryptSpy = vi.spyOn(safeStorage, 'encryptString').mockImplementation(value => Buffer.from(value));
    const decryptSpy = vi.spyOn(safeStorage, 'decryptString').mockImplementation(value => value.toString('utf8'));
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const logical = customMcpSecretStorageKey('test-mcp');
      const target = path.join(directory, `${resolveOwnerScopedSecretStorageKey(logical)}.enc`);
      fs.writeFileSync(target, Buffer.from('old-token').toString('base64'));
      const mutation = captureCustomMcpTokenMutation('test-mcp')!;
      const writeTx = mutation.write('new-token')!;
      expect(readCustomMcpToken('test-mcp')).toBe('old-token');
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw new Error('restore failed');
      });
      writeTx.rollback();
      renameSpy.mockRestore();
      expect(readCustomMcpToken('test-mcp')).toBe('old-token');
      expect(readCustomMcpTokenCommitted('test-mcp')).toBe('old-token');
    } finally {
      encryptSpy.mockRestore(); decryptSpy.mockRestore();
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('restores the captured owner token when the owner changes before rollback', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-rollback-owner-'));
    const encryptSpy = vi.spyOn(safeStorage, 'encryptString').mockImplementation(value => Buffer.from(value));
    const decryptSpy = vi.spyOn(safeStorage, 'decryptString').mockImplementation(value => value.toString('utf8'));
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const logical = customMcpSecretStorageKey('test-mcp');
      const target = path.join(directory, `${resolveOwnerScopedSecretStorageKey(logical)}.enc`);
      const old = Buffer.from('old-token').toString('base64');
      fs.writeFileSync(target, old);
      const mutation = captureCustomMcpTokenMutation('test-mcp')!;
      const transaction = mutation.write('new-token')!;
      expect(readCustomMcpToken('test-mcp')).toBe('old-token');
      sessionState.dataOwnerId = 'owner-b';
      transaction.rollback();
      expect(fs.readFileSync(target, 'utf8')).toBe(old);
      sessionState.dataOwnerId = 'owner-a';
      expect(readCustomMcpToken('test-mcp')).toBe('old-token');
      expect(readCustomMcpTokenCommitted('test-mcp')).toBe('old-token');
    } finally {
      encryptSpy.mockRestore(); decryptSpy.mockRestore();
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('restores a removed token when the owner changes before rollback', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-rollback-remove-owner-'));
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const logical = customMcpSecretStorageKey('test-mcp');
      const target = path.join(directory, `${resolveOwnerScopedSecretStorageKey(logical)}.enc`);
      fs.writeFileSync(target, 'old-A-ciphertext');
      const mutation = captureCustomMcpTokenMutation('test-mcp')!;
      const transaction = mutation.remove()!;
      expect(readCustomMcpToken('test-mcp')).toBe(null);
      expect(fs.readFileSync(target, 'utf8')).toBe('old-A-ciphertext');
      sessionState.dataOwnerId = 'owner-b';
      transaction.rollback();
      expect(fs.readFileSync(target, 'utf8')).toBe('old-A-ciphertext');
    } finally {
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('replaces only the active owner slot after writing ciphertext, with private file permissions', () => {
    const previousSession = { ...sessionState };
    const previousElectron = { ...electronState };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-atomic-'));
    const realRename = fs.renameSync;
    const spies: Array<{ mockRestore(): void }> = [];
    try {
      sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'owner-a';
      electronState.userData = root; electronState.encryptionAvailable = true;
      const directory = path.join(root, 'safe-storage');
      fs.mkdirSync(directory);
      const logical = customMcpSecretStorageKey('test-mcp');
      const target = path.join(directory, `${resolveOwnerScopedSecretStorageKey(logical)}.enc`);
      fs.writeFileSync(target, 'old-A');
      sessionState.dataOwnerId = 'owner-b';
      const other = path.join(directory, `${resolveOwnerScopedSecretStorageKey(logical)}.enc`);
      fs.writeFileSync(other, 'old-B');
      sessionState.dataOwnerId = 'owner-a';
      const encrypted = Buffer.from('new fake ciphertext');
      spies.push(vi.spyOn(safeStorage, 'encryptString').mockReturnValue(encrypted));
      const rename = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
        expect(path.dirname(String(source))).toBe(directory);
        expect(destination).toBe(target);
        expect(fs.readFileSync(target, 'utf8')).toBe('old-A');
        expect(fs.readFileSync(source, 'utf8')).toBe(encrypted.toString('base64'));
        if (process.platform !== 'win32') expect(fs.statSync(source).mode & 0o777).toBe(0o600);
        realRename(source, destination);
      });
      spies.push(rename);
      expect(storeCustomMcpToken('test-mcp', 'fake-new-token')).toBe(true);
      expect(rename).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(target, 'utf8')).toBe(encrypted.toString('base64'));
      expect(fs.readFileSync(other, 'utf8')).toBe('old-B');
      expect(fs.readdirSync(directory).sort()).toEqual([path.basename(target), path.basename(other)].sort());
      sessionState.dataOwnerId = null;
      expect(storeCustomMcpToken('test-mcp', 'fake-signed-out')).toBe(false);
      sessionState.dataOwnerId = 'owner-a'; electronState.encryptionAvailable = false;
      expect(storeCustomMcpToken('test-mcp', 'fake-unavailable')).toBe(false);
      expect(fs.readFileSync(target, 'utf8')).toBe(encrypted.toString('base64'));
      expect(rename).toHaveBeenCalledTimes(1);
    } finally {
      for (const spy of spies.reverse()) spy.mockRestore();
      Object.assign(sessionState, previousSession); Object.assign(electronState, previousElectron);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

it('detects and removes orphaned resource archives only for the current owner', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-resource-cleanup-'));
  const previous = { ...electronState }, previousSession = { ...sessionState };
  try {
    electronState.userData = root; electronState.encryptionAvailable = false;
    sessionState.mode = 'cloud'; sessionState.dataOwnerId = 'resource-owner';
    const key = `bot_environment_${'b'.repeat(64)}`;
    const directory = path.join(root, 'safe-storage', `${resolveOwnerScopedSecretStorageKey(key)}.resources`);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'interrupted.enc.tmp'), 'encrypted fixture');
    expect(botEnvironmentSecretIo.has(key)).toBe(true);
    sessionState.dataOwnerId = 'other-owner';
    expect(botEnvironmentSecretIo.has(key)).toBe(false);
    await botEnvironmentSecretIo.removeResourceFiles(key, () => {});
    expect(fs.existsSync(directory)).toBe(true);
    sessionState.dataOwnerId = 'resource-owner';
    await botEnvironmentSecretIo.removeResourceFiles(key, () => {});
    expect(botEnvironmentSecretIo.has(key)).toBe(false);
  } finally {
    Object.assign(electronState, previous); Object.assign(sessionState, previousSession);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
