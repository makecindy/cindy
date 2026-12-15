import { describe, it, expect } from 'vitest';

import { normalizeRemoteHostId, sessionCreateToRow } from '../mapper';

describe('normalizeRemoteHostId', () => {
  it('保留 trim 后非空字符串', () => {
    expect(normalizeRemoteHostId('host-a')).toBe('host-a');
    expect(normalizeRemoteHostId('  host-a  ')).toBe('host-a');
  });

  it('undefined / null / 空串 / 纯空白 → null', () => {
    expect(normalizeRemoteHostId(undefined)).toBeNull();
    expect(normalizeRemoteHostId(null)).toBeNull();
    expect(normalizeRemoteHostId('')).toBeNull();
    expect(normalizeRemoteHostId('   ')).toBeNull();
    expect(normalizeRemoteHostId('\t\n')).toBeNull();
  });
});

describe('sessionCreateToRow remoteHostId 规范化', () => {
  const now = 1_700_000_000_000;

  it('有效 host 透传并 trim', () => {
    const row = sessionCreateToRow('id1', { workingDir: '/repo', remoteHostId: '  host-a ' }, now);
    expect(row.remoteHostId).toBe('host-a');
  });

  it('空串入参落 null(本地语义)', () => {
    const row = sessionCreateToRow('id2', { workingDir: '/repo', remoteHostId: '' }, now);
    expect(row.remoteHostId).toBeNull();
  });

  it('未传 remoteHostId 落 null', () => {
    const row = sessionCreateToRow('id3', { workingDir: '/repo' }, now);
    expect(row.remoteHostId).toBeNull();
  });
});
