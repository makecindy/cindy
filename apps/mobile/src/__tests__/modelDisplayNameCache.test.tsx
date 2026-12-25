// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => store.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { store.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { store.delete(key); }),
  },
}));

import { accountVaultKey } from '@cindy/auth-client';
import { createModelNameCache } from '@cindy/maker-shared/model-name-cache';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  MOBILE_MODEL_DISPLAY_NAME_PREFIX,
  flushModelDisplayNameCache,
  isModelCatalogPending,
  recordModelDisplayName,
  useModelDisplayName,
  type ModelDisplayCatalogState,
  type ModelDisplayNameTarget,
} from '@/session/modelDisplayNameCache';
import { composerModelLabel } from '@/session/modelPickerRows';

const target: ModelDisplayNameTarget = {
  deviceId: 'mac-a',
  providerId: 'cindy',
  agentKind: 'claude-code',
  modelId: 'anthropic/claude-opus-5-5',
};
const loading: ModelDisplayCatalogState = { loading: false, error: null, ready: false };

let root: Root;
let host: HTMLDivElement;

function Pill(props: {
  target: ModelDisplayNameTarget | null;
  catalogName?: string;
  catalogProviderId?: string;
  catalog: ModelDisplayCatalogState;
}) {
  const name = useModelDisplayName(
    props.target, props.catalogName, isModelCatalogPending(props.catalog),
    props.catalogProviderId ?? props.target?.providerId ?? undefined,
  );
  return createElement('output', null, composerModelLabel(target.modelId, name));
}

async function show(props: Parameters<typeof Pill>[0]) {
  await act(async () => {
    root.render(createElement(Pill, props));
    await flushModelDisplayNameCache();
  });
  return host.textContent;
}

async function seedPreviousLaunch(accountKey: string) {
  const previous = createModelNameCache({
    storage: { getItem: async (k) => store.get(k) ?? null, setItem: async (k, v) => { store.set(k, v); }, removeItem: async (k) => { store.delete(k); } },
    keyPrefix: MOBILE_MODEL_DISPLAY_NAME_PREFIX,
  });
  previous.setScope(accountKey);
  previous.record(target, 'Claude Opus 5.5');
  await previous.flush();
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  store.clear();
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(async () => {
  act(() => root.unmount());
  await act(async () => {
    setMobileAuthOwner(null);
    await flushModelDisplayNameCache();
  });
});

describe('输入框模型药丸的展示名缓存', () => {
  it('冷启动时目录还没返回先显示上次的可读名,目录到位后刷新', async () => {
    const accountKey = accountVaultKey('global', 'user-1');
    await seedPreviousLaunch(accountKey);
    await act(async () => {
      setMobileAuthOwner('user-1');
      await flushModelDisplayNameCache();
    });

    expect(await show({ target, catalog: loading })).toBe('Claude Opus 5.5');
    expect(await show({ target, catalogName: 'Claude Opus 5.5 (1M)', catalog: { loading: false, error: null, ready: true } }))
      .toBe('Claude Opus 5.5 (1M)');
    expect(store.get(MOBILE_MODEL_DISPLAY_NAME_PREFIX + encodeURIComponent(accountKey))).toContain('Claude Opus 5.5 (1M)');
    expect(await show({ target, catalog: loading })).toBe('Claude Opus 5.5 (1M)');
  });

  it('超时时保留同一模型的可读名称，撤权、目录确认缺失或切换来源时停止使用', async () => {
    await act(async () => {
      setMobileAuthOwner('user-1');
      await flushModelDisplayNameCache();
    });
    await show({ target, catalogName: 'Claude Opus 5.5', catalog: { loading: false, error: null, ready: true } });

    expect(await show({ target, catalog: { loading: false, error: 'DEVICE_LINK_TIMEOUT', ready: false } }))
      .toBe('Claude Opus 5.5');
    expect(await show({ target, catalog: { loading: false, error: 'ACCESS_DENIED', ready: false } }))
      .toBe('claude-opus-5-5');
    expect(await show({ target, catalog: { loading: false, error: null, ready: true } })).toBe('claude-opus-5-5');
    expect(await show({ target: { ...target, providerId: 'byok-anthropic' }, catalog: loading })).toBe('claude-opus-5-5');
    expect(await show({ target: { ...target, deviceId: 'mac-b' }, catalog: loading })).toBe('claude-opus-5-5');
  });

  it('换账号时清掉上一账号的名字,新账号首帧不借用', async () => {
    await act(async () => {
      setMobileAuthOwner('user-1');
      await flushModelDisplayNameCache();
    });
    const firstKey = MOBILE_MODEL_DISPLAY_NAME_PREFIX + encodeURIComponent(getMobileAuthOwner().accountKey);
    await show({ target, catalogName: 'Claude Opus 5.5', catalog: { loading: false, error: null, ready: true } });
    expect(store.has(firstKey)).toBe(true);

    await act(async () => {
      setMobileAuthOwner('user-2');
      await flushModelDisplayNameCache();
    });
    expect(store.has(firstKey)).toBe(false);
    expect(await show({ target, catalog: loading })).toBe('claude-opus-5-5');
  });

  it('目录重新定位到另一来源时保留实时名称，但不写入原显式来源的缓存', async () => {
    await act(async () => {
      setMobileAuthOwner('user-1');
      await flushModelDisplayNameCache();
    });
    expect(await show({
      target, catalogName: 'Relocated model', catalogProviderId: 'other',
      catalog: { loading: false, error: null, ready: true },
    })).toBe('Relocated model');
    expect(await show({ target, catalog: loading })).toBe('claude-opus-5-5');
  });

  it('records resolved catalogProviderId for default-provider targets and supports direct handoff seeding', async () => {
    await act(async () => {
      setMobileAuthOwner('user-1');
      await flushModelDisplayNameCache();
    });
    const defaultTarget: ModelDisplayNameTarget = {
      ...target,
      providerId: null,
    };
    expect(await show({
      target: defaultTarget,
      catalogName: 'Claude Opus 5.5',
      catalogProviderId: 'cindy',
      catalog: { loading: false, error: null, ready: true },
    })).toBe('Claude Opus 5.5');
    expect(await show({ target, catalog: loading })).toBe('Claude Opus 5.5');

    const seededTarget: ModelDisplayNameTarget = {
      deviceId: 'mac-studio',
      providerId: 'xd',
      agentKind: 'claude-code',
      modelId: 'anthropic/claude-opus-5-5',
    };
    await act(async () => {
      recordModelDisplayName(seededTarget, 'Claude Opus 5.5 Seeded');
      await flushModelDisplayNameCache();
    });
    expect(await show({ target: seededTarget, catalog: loading })).toBe('Claude Opus 5.5 Seeded');
  });
});
