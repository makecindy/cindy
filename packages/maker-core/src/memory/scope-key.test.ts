import { describe, expect, it } from 'vitest';

import {
  buildBotMemoryScopeKey,
  buildMemoryScopeKey,
  memoryScopeDirName,
  memoryScopeDirNames,
  sanitizeWorkdir,
} from './storage.js';

describe('buildMemoryScopeKey', () => {
  it('本地会话 (无 remoteHostId) 原样返回 workdir — 既有 store 目录不迁移', () => {
    expect(buildMemoryScopeKey('/Users/sam/proj')).toBe('/Users/sam/proj');
    expect(buildMemoryScopeKey('E:\\AIWork\\xdt-maker', null)).toBe('E:\\AIWork\\xdt-maker');
    expect(buildMemoryScopeKey('/Users/sam/proj', undefined)).toBe('/Users/sam/proj');
  });

  it('SSH remote 会话产出 ssh:<host 段>:<workdir> 复合键 (常规 alias 编码前后相同)', () => {
    expect(buildMemoryScopeKey('/home/me/proj', 'my-host')).toBe('ssh:my-host:/home/me/proj');
  });

  it('key 对 (hostId, workdir) 是单射 — 分隔符拼接歧义回归 (review R5 P2)', () => {
    const a = buildMemoryScopeKey('/x:/repo', 'prod');
    const b = buildMemoryScopeKey('/repo', 'prod:/x');
    expect(a).not.toBe(b);
    expect(memoryScopeDirName(a)).not.toBe(memoryScopeDirName(b));
  });

  it('远端路径与本地同名路径隔离;不同 host 上的同名路径互相隔离', () => {
    const local = buildMemoryScopeKey('/home/me/proj');
    const hostA = buildMemoryScopeKey('/home/me/proj', 'host-a');
    const hostB = buildMemoryScopeKey('/home/me/proj', 'host-b');
    expect(new Set([local, hostA, hostB]).size).toBe(3);
    expect(
      new Set([memoryScopeDirName(local), memoryScopeDirName(hostA), memoryScopeDirName(hostB)]).size,
    ).toBe(3);
  });
});

describe('buildBotMemoryScopeKey', () => {
  it('is stable across workdirs and isolated from local path keys', () => {
    const key = buildBotMemoryScopeKey('bot_alpha');
    expect(key).toBe('bot:bot_alpha');
    expect(memoryScopeDirName(key)).toMatch(/^bot-bot_alpha-[0-9a-f]{16}$/);
    expect(memoryScopeDirName(key)).not.toBe(memoryScopeDirName('/bot/bot_alpha'));
  });

  it('keeps unusual ids collision-safe', () => {
    const a = buildBotMemoryScopeKey('team/a:b');
    const b = buildBotMemoryScopeKey('team-a-b');
    expect(a).not.toBe(b);
    expect(memoryScopeDirName(a)).not.toBe(memoryScopeDirName(b));
  });
});

describe('memoryScopeDirName', () => {
  it('isolates local paths with the same legacy name and keeps the legacy lookup candidate', () => {
    const paths = ['/repo/ink-blue', '/repo/ink/blue'];
    expect(new Set(paths.map(sanitizeWorkdir)).size).toBe(1);
    expect(new Set(paths.map(memoryScopeDirName)).size).toBe(2);
    for (const dir of paths) {
      expect(memoryScopeDirNames(dir)).toEqual([memoryScopeDirName(dir), sanitizeWorkdir(dir)]);
      expect(memoryScopeDirName(dir)).toMatch(/^-local-[a-f0-9]{64}$/);
    }
  });

  it('远端键的目录名对 sanitize 撞车免疫 (review R4 P2 回归)', () => {
    const remote = buildMemoryScopeKey('/repo', 'prod');
    const localTrap = buildMemoryScopeKey('/ssh/prod:/repo');
    expect(sanitizeWorkdir(remote)).toBe(sanitizeWorkdir(localTrap));
    expect(memoryScopeDirName(remote)).not.toBe(memoryScopeDirName(localTrap));
    const tricky = buildMemoryScopeKey('/repo', 'prod:/x');
    expect(memoryScopeDirName(tricky)).not.toBe(memoryScopeDirName(remote));
  });

  it('远端目录名定长有界且只含文件名安全字符 (非 ASCII / 超长路径免疫)', () => {
    const long = buildMemoryScopeKey(`/远端/项目/${'x'.repeat(500)}`, '跳板机-α');
    const dir = memoryScopeDirName(long);
    expect(dir.length).toBeLessThanOrEqual(64);
    expect(dir).toMatch(/^ssh-.*-[0-9a-f]{16}$/);
    expect(dir).not.toMatch(/[\\/:]/);
    expect(memoryScopeDirName(long)).toBe(dir);
  });
});
