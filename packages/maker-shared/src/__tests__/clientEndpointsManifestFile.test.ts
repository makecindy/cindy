import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  CLIENT_ENDPOINT_KEYS,
  CLIENT_ENDPOINT_REVIEW_KEY,
  CLIENT_ENDPOINTS_SCHEMA_VERSION,
  parseClientEndpointManifest,
} from '../clientEndpoints';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const MANIFESTS = [
  {
    label: 'cn',
    filePath: path.join(REPO_ROOT, 'config', 'endpoint.json'),
    legacySkillHub: 'https://xd-skillhub.cindy.com.cn',
    cindySkillHub: 'https://cindy-skill-hub.cindy.com.cn',
  },
  {
    label: 'global',
    filePath: path.join(REPO_ROOT, 'config', 'endpoint.global.json'),
    legacySkillHub: 'https://xd-skillhub.cindy.app',
    cindySkillHub: 'https://cindy-skill-hub.cindy.app',
  },
] as const;

describe.each(MANIFESTS)('config/endpoint*.json 守门($label)', ({ filePath, legacySkillHub, cindySkillHub }) => {
  const rawText = fs.readFileSync(filePath, 'utf8');

  it('必须能被客户端共享 parser 接受(JSON/schema/非空 URL 仍需合法)', () => {
    const result = parseClientEndpointManifest(rawText);
    expect(result).toMatchObject({ ok: true });
  });

  it('国内外共用同一聊天服务，跨区邀请不进入不同数据库', () => {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    expect(parsed.chatApiBaseUrl).toBe('https://chat.cindy.app');
  });

  it('schemaVersion 与客户端支持版本一致', () => {
    const parsed = JSON.parse(rawText) as { schemaVersion?: number };
    expect(parsed.schemaVersion).toBe(CLIENT_ENDPOINTS_SCHEMA_VERSION);
  });

  it('旧客户端地址保持不变，新客户端使用独立字段', () => {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    expect(parsed.skillhubApiBaseUrl).toBe(legacySkillHub);
    expect(parsed.cindySkillHubApiBaseUrl).toBe(cindySkillHub);
    expect(parsed.cindySkillHubApiBaseUrl).not.toBe(parsed.skillhubApiBaseUrl);
  });

  it('无未知字段(字段名拼错会被客户端当未知字段忽略,静默不生效)', () => {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    const keys = Object.keys(parsed).filter(
      (key) => key !== 'schemaVersion' && !key.startsWith('_'),
    );
    const allowed = new Set<string>([
      ...CLIENT_ENDPOINT_KEYS,
      CLIENT_ENDPOINT_REVIEW_KEY,
    ]);
    expect(keys.filter((key) => !allowed.has(key))).toEqual([]);
  });
});
