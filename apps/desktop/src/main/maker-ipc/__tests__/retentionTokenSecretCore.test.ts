import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimePluginSettings } from '../../../shared/pluginRuntime.js';
import { createRuntimePluginControl } from '../../cindy-brain/runtimeControl.js';
import { createToolResultRetention } from '../../cindy-brain/toolResultRetention.js';
import {
  RETENTION_TOKEN_SECRET_FILE,
  createPersistentRetentionTokenSecretStore,
  deriveSessionRetentionTokenSecret,
} from '../retentionTokenSecretCore.js';
import { createModelRequestPayloadRunner } from '../runtimeModelRequestCore.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('persistent model-request retention token secret', () => {
  it('persists a 32-byte key and reloads the identical secret across store restarts', () => {
    const dir = makeTempDir('cindy-retention-secret-');
    const filePath = path.join(dir, 'owner-a', RETENTION_TOKEN_SECRET_FILE);

    const firstStore = createPersistentRetentionTokenSecretStore({ resolveFilePath: () => filePath });
    const first = firstStore.resolveMasterSecret();
    expect(first).toHaveLength(32);
    expect(fs.existsSync(filePath)).toBe(true);

    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { version: number; key: string };
    expect(parsed.version).toBe(1);
    expect(parsed.key).toBe(first.toString('hex'));
    if (process.platform !== 'win32') {
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    }

    const secondStore = createPersistentRetentionTokenSecretStore({ resolveFilePath: () => filePath });
    expect(secondStore.resolveMasterSecret().equals(first)).toBe(true);
    expect(secondStore.deriveSessionSecretHex('session-1')).toBe(firstStore.deriveSessionSecretHex('session-1'));
    expect(secondStore.deriveSessionSecretHex('')).toBeUndefined();
  });

  it('isolates secrets across owners and falls back without writing when owner path is unavailable', () => {
    const dir = makeTempDir('cindy-retention-owners-');
    const ownerAPath = path.join(dir, 'owner-a', RETENTION_TOKEN_SECRET_FILE);
    const ownerBPath = path.join(dir, 'owner-b', RETENTION_TOKEN_SECRET_FILE);
    const fallback = Buffer.alloc(32, 0xab);
    let currentPath: string | null = null;

    const store = createPersistentRetentionTokenSecretStore({
      resolveFilePath: () => currentPath,
      fallbackSecret: fallback,
    });

    expect(store.resolveMasterSecret().equals(fallback)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);

    currentPath = ownerAPath;
    const secretA = store.resolveMasterSecret();
    expect(secretA.equals(fallback)).toBe(false);

    currentPath = ownerBPath;
    const secretB = store.resolveMasterSecret();
    expect(secretB.equals(fallback)).toBe(false);
    expect(secretB.equals(secretA)).toBe(false);

    currentPath = ownerAPath;
    expect(store.resolveMasterSecret().equals(secretA)).toBe(true);
  });

  it('repairs a corrupted regular secret file atomically and keeps the repaired secret', () => {
    const dir = makeTempDir('cindy-retention-corrupt-');
    const filePath = path.join(dir, RETENTION_TOKEN_SECRET_FILE);
    const fallback = Buffer.alloc(32, 0xcd);
    fs.writeFileSync(filePath, '{corrupted', 'utf8');

    const store = createPersistentRetentionTokenSecretStore({
      resolveFilePath: () => filePath,
      fallbackSecret: fallback,
    });
    const repaired = store.resolveMasterSecret();
    expect(repaired.equals(fallback)).toBe(false);

    const reloaded = createPersistentRetentionTokenSecretStore({
      resolveFilePath: () => filePath,
      fallbackSecret: fallback,
    }).resolveMasterSecret();
    expect(reloaded.equals(repaired)).toBe(true);
  });

  it('refuses non-regular targets and symlinks without modifying them', () => {
    const dir = makeTempDir('cindy-retention-unsafe-');
    const fallback = Buffer.alloc(32, 0xef);
    const dirTarget = path.join(dir, 'directory-target');
    fs.mkdirSync(dirTarget);

    const dirStore = createPersistentRetentionTokenSecretStore({
      resolveFilePath: () => dirTarget,
      fallbackSecret: fallback,
    });
    expect(dirStore.resolveMasterSecret().equals(fallback)).toBe(true);
    expect(fs.lstatSync(dirTarget).isDirectory()).toBe(true);

    const externalTarget = path.join(dir, 'external.txt');
    const symlinkTarget = path.join(dir, RETENTION_TOKEN_SECRET_FILE);
    fs.writeFileSync(externalTarget, 'untouched', 'utf8');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(externalTarget, symlinkTarget);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const linkStore = createPersistentRetentionTokenSecretStore({
        resolveFilePath: () => symlinkTarget,
        fallbackSecret: fallback,
      });
      expect(linkStore.resolveMasterSecret().equals(fallback)).toBe(true);
      expect(fs.lstatSync(symlinkTarget).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(externalTarget, 'utf8')).toBe('untouched');
    }
  });

  it('produces identical retained tokens across runner restarts and matches Pi session-secret derivation', async () => {
    const dir = makeTempDir('cindy-retention-runner-');
    const secretPath = path.join(dir, 'owner-1', RETENTION_TOKEN_SECRET_FILE);
    const settings: RuntimePluginSettings = {
      'will-model-request': [{ pluginId: 'folder', onFailure: 'skip-optimization' }],
    };
    const payloadText = 'R'.repeat(600_000);
    const payloadText2 = 'S'.repeat(600_000);

    const runWithFreshRunner = async (sessionId: string) => {
      const retentionDir = makeTempDir('cindy-retention-blobs-');
      const retention = createToolResultRetention();
      const seen: string[] = [];
      const control = createRuntimePluginControl({
        readSettings: () => settings,
        captureOwner: () => () => true,
        screen: async (_point, data) => {
          const retained = (data as { retained?: Array<{ token: string }> }).retained ?? [];
          seen.push(...retained.map((item) => item.token));
          return { action: 'allow' as const };
        },
      });
      const secretStore = createPersistentRetentionTokenSecretStore({ resolveFilePath: () => secretPath });
      const runner = createModelRequestPayloadRunner({
        diagnose: vi.fn(),
        control: () => control,
        readSettings: () => settings,
        retention,
        rootDir: retentionDir,
        readOwnerId: () => 'owner-1',
        resolveTokenSecret: () => secretStore.resolveMasterSecret(),
      });
      try {
        await runner.runPayload({
          sessionId,
          route: { agentKind: 'cc', providerId: 'p', model: 'm' },
          request: {
            model: 'm',
            messages: [
              { role: 'user', content: payloadText },
              { role: 'user', content: payloadText2 },
            ],
          },
        });
        return { tokens: seen, sessionSecretHex: secretStore.deriveSessionSecretHex(sessionId)! };
      } finally {
        retention.dropSession(sessionId);
      }
    };

    const first = await runWithFreshRunner('session-alpha');
    const second = await runWithFreshRunner('session-alpha');
    const otherSession = await runWithFreshRunner('session-beta');

    expect(first.tokens).toHaveLength(2);
    expect(second.tokens).toEqual(first.tokens);
    expect(otherSession.tokens[0]).not.toBe(first.tokens[0]);

    const derived = deriveSessionRetentionTokenSecret(
      createPersistentRetentionTokenSecretStore({ resolveFilePath: () => secretPath }).resolveMasterSecret(),
      'session-alpha',
    );
    expect(derived.toString('hex')).toBe(first.sessionSecretHex);
    const piBridgeToken = createHmac('sha256', Buffer.from(first.sessionSecretHex, 'hex'))
      .update('session-alpha')
      .update('\u0000')
      .update(payloadText)
      .digest('hex')
      .slice(0, 16);
    expect(piBridgeToken).toBe(first.tokens[0]);
  });
});
