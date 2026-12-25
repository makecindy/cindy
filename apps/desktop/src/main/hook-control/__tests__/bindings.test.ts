import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createHookBindingStore } from '../bindings';

const noopLog = { warn: () => {} };

let dir: string;
const filePath = (): string => path.join(dir, 'hook-bindings.json');

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-bindings-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const makeStore = () => createHookBindingStore({ filePath: filePath(), log: noopLog });
const readFile = (): Record<string, Record<string, Record<string, unknown>>> =>
  JSON.parse(fs.readFileSync(filePath(), 'utf-8')) as Record<
    string,
    Record<string, Record<string, unknown>>
  >;

describe('hook binding store', () => {
  it('落绑定后 get 读得回, 未知 key 为 null', () => {
    const store = makeStore();
    store.set('conn-1', 'slack:C1:1.1', 'sess-1');

    expect(store.get('conn-1', 'slack:C1:1.1')).toBe('sess-1');
    expect(store.get('conn-1', 'missing')).toBeNull();
    expect(store.get('conn-2', 'slack:C1:1.1')).toBeNull();
  });

  it('跨实例持久化(app 重启后同 key 仍指同一 session)', () => {
    makeStore().set('conn-1', 'k', 'sess-1');

    expect(makeStore().get('conn-1', 'k')).toBe('sess-1');
    expect(makeStore().findBySession?.('sess-1')).toEqual([{ connectionId: 'conn-1', externalKey: 'k' }]);
  });

  it('行里只写 sessionId + updatedAt, 不写任何授权状态', () => {
    makeStore().set('conn-1', 'k', 'sess-2');

    expect(Object.keys(readFile()['conn-1']['k']).sort()).toEqual(['sessionId', 'updatedAt']);
  });

  it('早期版本残留的 workingDir / authority 读取时忽略, 下次写入清掉', () => {
    fs.writeFileSync(
      filePath(),
      JSON.stringify({
        'conn-1': {
          k: {
            sessionId: 'legacy',
            workingDir: '/repos/demo',
            authority: 'local-move',
            updatedAt: 1,
          },
        },
      }),
      'utf-8',
    );
    const store = makeStore();

    expect(store.get('conn-1', 'k')).toBe('legacy');
    store.set('conn-1', 'k', 'legacy');
    expect(readFile()['conn-1']['k']).not.toHaveProperty('workingDir');
    expect(readFile()['conn-1']['k']).not.toHaveProperty('authority');
  });

  it('命名空间被损坏成非对象时不卡死写入(换成空命名空间重建)', () => {
    fs.writeFileSync(filePath(), JSON.stringify({ 'conn-1': 'oops', 'conn-2': [1, 2] }), 'utf-8');
    const store = makeStore();

    expect(store.get('conn-1', 'k')).toBeNull();
    expect(store.get('conn-2', 'k')).toBeNull();
    expect(() => store.remove('conn-1', 'k')).not.toThrow();

    store.set('conn-1', 'k', 'sess-1');
    expect(store.get('conn-1', 'k')).toBe('sess-1');
    store.set('conn-2', 'k', 'sess-2');
    expect(store.get('conn-2', 'k')).toBe('sess-2');
  });

  it('externalKey 是 __proto__ 之类的键时不污染原型', () => {
    const store = makeStore();
    store.set('conn-1', '__proto__', 'sess-evil');

    expect(({} as Record<string, unknown>).sessionId).toBeUndefined();
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    expect(store.get('conn-1', '__proto__')).toBe('sess-evil');
    expect(store.get('conn-1', 'constructor')).toBeNull();

    store.set('conn-1', 'normal', 'sess-1');
    expect(store.get('conn-1', 'normal')).toBe('sess-1');
    expect(store.get('conn-1', '__proto__')).toBe('sess-evil');
  });

  it('remove 清掉整条绑定', () => {
    const store = makeStore();
    store.set('conn-1', 'k', 'sess-1');
    store.remove('conn-1', 'k');

    expect(store.get('conn-1', 'k')).toBeNull();
  });
});

it('reads the binding index once per synchronous inbox scan and invalidates on local changes', async () => {
  const store = makeStore();
  store.set('conn-1', 'k', 'old');
  expect(store.findBySession?.('old', false, true)).toHaveLength(1);
  makeStore().set('conn-1', 'k', 'new');
  expect(store.findBySession?.('old', false, true)).toHaveLength(0);
  expect(store.findBySession?.('new')).toHaveLength(1);
  await Promise.resolve();
  expect(store.findBySession?.('old', false, true)).toHaveLength(0);
  store.remove('conn-1', 'k');
  expect(store.findBySession?.('new', false, true)).toHaveLength(0);
});

describe('读取失败与 JSON 损坏保护', () => {
  it('文件不存在时照旧返回空，remove 不建文件，set 正常落盘', () => {
    const store = makeStore();
    expect(fs.existsSync(filePath())).toBe(false);
    expect(store.get('conn-1', 'k')).toBeNull();
    expect(store.getStrict?.('conn-1', 'k')).toBeNull();
    expect(store.findBySession?.('sess-1')).toEqual([]);
    expect(() => store.remove('conn-1', 'k')).not.toThrow();
    expect(fs.existsSync(filePath())).toBe(false);

    store.set('conn-1', 'k', 'sess-1');
    expect(store.get('conn-1', 'k')).toBe('sess-1');
  });

  it('读取出错时 set / remove 拒绝写入且原文件一字节不变，不污染索引缓存，恢复后正常写入', () => {
    const store = makeStore();
    store.set('conn-slack', 'slack:C1:1.1', 'sess-old-1');
    store.set('conn-feishu', 'feishu:oc_1:om_1', 'sess-old-2');

    const target = filePath();
    const beforeBytes = fs.readFileSync(target);
    const orig = fs.readFileSync.bind(fs);
    let failing = true;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (failing && p === target) {
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      }
      return orig(p, opts as never);
    }) as typeof fs.readFileSync);

    expect(store.get('conn-slack', 'slack:C1:1.1')).toBeNull();
    expect(() => store.getStrict?.('conn-slack', 'slack:C1:1.1')).toThrow(/EMFILE/);
    expect(store.findBySession?.('sess-old-1')).toEqual([]);
    expect(() => store.set('conn-telegram', 'tg:123', 'sess-new')).toThrow(/EMFILE/);
    expect(() => store.remove('conn-slack', 'slack:C1:1.1')).toThrow(/EMFILE/);
    spy.mockRestore();

    expect(fs.readFileSync(target).equals(beforeBytes)).toBe(true);

    failing = false;
    expect(store.get('conn-slack', 'slack:C1:1.1')).toBe('sess-old-1');
    expect(store.findBySession?.('sess-old-1')).toEqual([
      { connectionId: 'conn-slack', externalKey: 'slack:C1:1.1' },
    ]);

    store.set('conn-telegram', 'tg:123', 'sess-new');
    expect(store.get('conn-slack', 'slack:C1:1.1')).toBe('sess-old-1');
    expect(store.get('conn-feishu', 'feishu:oc_1:om_1')).toBe('sess-old-2');
    expect(store.get('conn-telegram', 'tg:123')).toBe('sess-new');
  });

  it.each([
    ['语法损坏的 JSON', '{not-json'],
    ['非对象根 JSON', '[]'],
  ])('%s 时拒绝静默覆盖原文件并保持字节不变', (_label, brokenContent) => {
    const target = filePath();
    fs.writeFileSync(target, brokenContent, 'utf-8');
    const beforeBytes = fs.readFileSync(target);
    const store = makeStore();

    expect(store.get('conn-1', 'k')).toBeNull();
    expect(() => store.getStrict?.('conn-1', 'k')).toThrow(/corrupt/i);
    expect(() => store.set('conn-1', 'k', 'sess-1')).toThrow(/corrupt/i);
    expect(() => store.remove('conn-1', 'k')).toThrow(/corrupt/i);
    expect(fs.readFileSync(target).equals(beforeBytes)).toBe(true);
  });
});
