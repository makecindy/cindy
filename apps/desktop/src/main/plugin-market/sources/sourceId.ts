import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { PluginMarketFetchAddress } from '../../../shared/pluginMarket.js';
import { readPrivateFile } from './privateFile.js';

export const SOURCE_ID_KEY_DIR = 'source-id';
const SOURCE_ID_DOMAIN = 'cindy.plugin-market.source-id';
const SOURCE_ID_VERSION = 3;
const KEY_ID_DOMAIN = 'cindy.plugin-market.source-id.key-id';
const CONTROLLER_DOMAIN = 'cindy.plugin-market.operation-controller';
const KEY_TEXT = /^[0-9a-f]{64}$/;
const KEY_FILE = 'key';
const GENERATION = /^v([1-9][0-9]{0,8})$/;
const PUBLISH_ATTEMPTS = 4;
export const SOURCE_ID_KEY_ID_PATTERN = /^[A-Za-z0-9_-]{12}$/;

export type MarketSourceIdInput =
  | { kind: 'local'; sourceKey: string }
  | { kind: 'git'; sourceKey: string; address: PluginMarketFetchAddress };

export type MarketSourceIdOf = ((input: MarketSourceIdInput) => string | null) & {
  prepare?: () => Promise<void>;
  keyId: () => string | null;
  controllerTag?: (controller: string) => string | null;
};

async function readKey(keyFile: string): Promise<Buffer | 'missing-or-damaged' | 'unreadable'> {
  const read = await readPrivateFile(keyFile);
  if (read === 'unreadable') return 'unreadable';
  const value = read === 'missing' ? '' : read.text.trim();
  return KEY_TEXT.test(value) ? Buffer.from(value, 'hex') : 'missing-or-damaged';
}

async function latestGeneration(dir: string): Promise<number | 'unreadable'> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 0 : 'unreadable';
  }
  let latest = 0;
  for (const name of names) {
    const match = GENERATION.exec(name);
    if (match) latest = Math.max(latest, Number(match[1]));
  }
  return latest;
}

async function publishGeneration(dir: string, generation: number, assertCurrent?: () => void): Promise<void> {
  const staging = path.join(dir, `.staging-${crypto.randomUUID()}`);
  try {
    await fs.promises.mkdir(staging, { recursive: true });
    await fs.promises.writeFile(path.join(staging, KEY_FILE), `${crypto.randomBytes(32).toString('hex')}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    assertCurrent?.();
    await fs.promises.rename(staging, path.join(dir, `v${generation}`));
  } catch {
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function loadKey(dir: string, assertCurrent?: () => void, readOnly = false): Promise<Buffer | null> {
  for (let attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt += 1) {
    const latest = await latestGeneration(dir);
    if (latest === 'unreadable') return null;
    if (latest > 0) {
      const key = await readKey(path.join(dir, `v${latest}`, KEY_FILE));
      if (Buffer.isBuffer(key)) return key;
      if (key === 'unreadable') return null;
    }
    if (readOnly) return null;
    assertCurrent?.();
    await publishGeneration(dir, latest + 1, assertCurrent);
  }
  return null;
}

function keyIdOf(key: Buffer): string {
  return crypto.createHmac('sha256', key).update(KEY_ID_DOMAIN).digest().subarray(0, 9).toString('base64url');
}

export function createMarketSourceIdOf(keyDir: string, assertCurrent?: () => void, options?: { readOnly: true }): MarketSourceIdOf {
  let key: Buffer | null = null;
  let keyId: string | null = null;
  let loading: Promise<void> | undefined;
  const sourceIdOf = ((input: MarketSourceIdInput) => {
    if (typeof input.sourceKey !== 'string' || !input.sourceKey) return null;
    if (!key) return null;
    const parts = input.kind === 'local'
      ? [SOURCE_ID_DOMAIN, SOURCE_ID_VERSION, 'local', input.sourceKey]
      : [SOURCE_ID_DOMAIN, SOURCE_ID_VERSION, 'git', input.sourceKey, input.address.identity];
    return crypto.createHmac('sha256', key).update(JSON.stringify(parts)).digest().subarray(0, 16).toString('base64url');
  }) as MarketSourceIdOf;
  sourceIdOf.keyId = () => keyId;
  sourceIdOf.controllerTag = (controller) => {
    if (!key || typeof controller !== 'string' || !controller) return null;
    return crypto.createHmac('sha256', key).update(JSON.stringify([CONTROLLER_DOMAIN, 1, controller]))
      .digest().subarray(0, 16).toString('base64url');
  };
  sourceIdOf.prepare = () => (loading ??= loadKey(keyDir, assertCurrent, options?.readOnly).then((loaded) => {
    if (options?.readOnly) assertCurrent?.();
    key = loaded;
    keyId = loaded ? keyIdOf(loaded) : null;
  }));
  return sourceIdOf;
}
