import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/never-used-here' } }));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) },
}));

const { __testing, GRANTS_PER_GHOST } = await import('../pickGrantsStore');

describe('normalize(台账清洗)', () => {
  it('保留 Windows 新目录引用，旧路径记录不自动生成引用', () => {
    const root = { ref: '00000000-0000-4000-8000-000000000001', path: 'C:\\projects\\chosen', dev: '1', ino: '2' };
    const highBitRoot = {
      ref: '00000000-0000-4000-8000-000000000002',
      path: 'C:\\projects\\high-bit',
      dev: '1',
      ino: '-6597773454096469751',
    };
    const malformedRoot = {
      ref: '00000000-0000-4000-8000-000000000003',
      path: 'C:\\projects\\high-bit',
      dev: '1',
      ino: 'not-an-int',
    };
    expect(__testing.normalize({
      grants: { g1: ['C:/projects/chosen', 'C:/projects/high-bit'] },
      roots: { g1: [root, highBitRoot, malformedRoot] },
    })).toEqual({
      grants: { g1: ['C:/projects/chosen', 'C:/projects/high-bit'] },
      roots: { g1: [root, highBitRoot] },
    });
    expect(__testing.normalize({ grants: { g1: ['C:/projects/chosen'] } })).toEqual({ grants: { g1: ['C:/projects/chosen'] } });
  });
  it('路径统一归一化存取:尾斜杠去掉,同目录不重复', () => {
    expect(
      __testing.normalize({
        grants: { g1: ['/proj/demo/', '/proj/demo', '/proj/other'] },
      }),
    ).toEqual({ grants: { g1: ['/proj/demo', '/proj/other'] } });
  });

  it('坏形态逐项丢弃:非字符串/空串/超长/整列表非数组', () => {
    expect(
      __testing.normalize({
        grants: {
          g1: ['', 42, 'x'.repeat(1025), '/ok'],
          g2: 'not-a-list',
          g3: [],
        },
      }),
    ).toEqual({ grants: { g1: ['/ok'] } });
    expect(__testing.normalize(null)).toEqual({ grants: {} });
    expect(__testing.normalize({ grants: 7 })).toEqual({ grants: {} });
  });

  it('每插件最多保留 GRANTS_PER_GHOST 条(读入时截断)', () => {
    const many = Array.from({ length: GRANTS_PER_GHOST + 3 }, (_, i) => `/proj/p${i}`);
    const out = __testing.normalize({ grants: { g1: many } });
    expect(out.grants.g1).toHaveLength(GRANTS_PER_GHOST);
    expect(out.grants.g1[0]).toBe('/proj/p0');
  });
});
