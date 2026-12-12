import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const ENDPOINT_ENV_KEYS = [
  'VITE_ENDPOINT_MANIFEST_BASE_URL',
  'VITE_ENDPOINT_MANIFEST_PEER_BASE_URL',
  'VITE_API_BASE_URL',
  'VITE_CINDY_AUTH_BASE_URL',
  'VITE_DEVICE_LINK_API_BASE_URL',
  'VITE_OAUTH_BROKER_API_BASE_URL',
  'VITE_HEARTBEAT_URL',
  'VITE_SLACK_HOOK_WS_URL',
  'VITE_WEBSITE_URL',
  'VITE_XD_GATEWAY_BASE_URL',
  'VITE_CDN_BASE_URL',
  'VITE_CDN_INTERNAL_BASE_URL',
];

const ALLOWED_FILES = new Set([path.join('shared', 'endpoints.ts')]);

const PATTERN = new RegExp(`import\\.meta\\.env\\.(?:${ENDPOINT_ENV_KEYS.join('|')})\\b`);

function* walkSourceFiles(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkSourceFiles(full);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      yield full;
    }
  }
}

describe('端点类 import.meta.env 只允许出现在白名单文件', () => {
  it('src 下无越权直接读取', () => {
    const violations: string[] = [];
    for (const file of walkSourceFiles(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, file);
      if (ALLOWED_FILES.has(rel)) continue;
      const content = fs.readFileSync(file, 'utf8');
      if (PATTERN.test(content)) violations.push(rel);
    }
    expect(
      violations,
      `以下文件直接读取端点类 import.meta.env(应改走 getClientEndpoint / electronAPI.clientEndpoints):\n${violations.join('\n')}`,
    ).toEqual([]);
  });

  it('白名单文件本身仍存在(防重命名后守门空转)', () => {
    for (const rel of ALLOWED_FILES) {
      expect(fs.existsSync(path.join(SRC_ROOT, rel)), rel).toBe(true);
    }
  });
});
