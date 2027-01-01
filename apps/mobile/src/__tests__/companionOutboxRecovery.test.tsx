// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CompanionOutboxRecovery } from '@/session/CompanionOutboxRecovery';
import { isCompanionRecoveryRecord } from '@/session/companionRecoveryScope';
import { buildOutboxItem } from '@/session/sessionOutbox';
import { createDurableOutbox, type DurableOutboxRecord } from '@/session/durableOutbox';
import en from '@/i18n/locales/en/session.json';
import zh from '@/i18n/locales/zh-CN/session.json';

const state = vi.hoisted(() => ({ alert: vi.fn(), locale: 'en' }));
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
vi.mock('react-native', () => {
  const element = (tag: string) => ({ children, onPress, testID }: { children?: ReactNode; onPress?(): void; testID?: string }) =>
    createElement(tag, { onClick: onPress, "data-testid": testID }, children);
  return { Alert: { alert: state.alert }, Pressable: element('button'), View: element('div'), ScrollView: element('div'), Text: element('span'),
    StyleSheet: { create: (style: unknown) => style } };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}),
}));
vi.mock('lucide-react-native', () => ({ CircleAlert: () => null, Info: () => null, X: () => null }));
vi.mock('react-i18next', () => ({ initReactI18next: { type: '3rdParty', init: () => undefined }, useTranslation: () => ({
  t: (key: string, args = {}) => {
    const locale = state.locale === 'en' ? en : zh;
    const leaf = key.split('.').at(-1) as keyof typeof en.outbox;
    return (locale.outbox[leaf] ?? locale.common.cancel).replace(/\{\{(\w+)\}\}/gu, (_, name: string) => String(args[name as keyof typeof args]));
  },
}) }));

function retained(input: Partial<DurableOutboxRecord> = {}): DurableOutboxRecord {
  return {
    version: 1, accountId: 'account', deviceId: 'air', resourceRef: { kind: 'bot', collectionId: 'teammates', id: 'bot' },
    requireCurrentCompanionHome: true, companionHomeRefusal: 'unsent', companionPlainText: true,
    state: 'failed', enqueueStarted: false, createdAt: 1, uploads: [],
    item: buildOutboxItem({ clientId: 'draft', sessionId: 'session', text: 'original text', attachmentOrder: [],
      claimedUploads: [], readyAttachments: [], permissionModeAtSend: 'ask' }),
    ...input,
  };
}

it('only reveals a confirmed account and canonical buddy’s proven unsent original, with explicit text confirmation', async () => {
  const record = retained();
  const rootNode = document.createElement('div');
  const root = createRoot(rootNode);
  const recover = vi.fn();
  let home = true;
  const canView = (entry: DurableOutboxRecord) => home && isCompanionRecoveryRecord(entry, 'account', 'session', 'bot');
  const paint = async (records: DurableOutboxRecord[]) => act(async () => root.render(
    <CompanionOutboxRecovery records={records} canView={canView} sourceName={() => 'Air'} onRecover={recover} />,
  ));
  const click = async (action: string) => act(async () => rootNode.querySelector<HTMLButtonElement>(`[data-testid="session.companionRecovery.${action}"]`)?.click());
  const last = () => state.alert.mock.calls.at(-1)!;
  try {
    state.locale = 'en';
    await paint([
      record, retained({ accountId: 'other' }), retained({ resourceRef: { ...record.resourceRef!, id: 'other' } }),
      retained({ thread: { rootSessionId: 'session', rootClientId: 'child' } }), retained({ enqueueStarted: true }),
      retained({ enqueueStarted: undefined }), retained({ companionHomeRefusal: undefined }),
    ]);
    expect(rootNode.querySelectorAll('button')).toHaveLength(1);
    await click('view');
    expect(rootNode.textContent).toContain('Air');
    expect(rootNode.textContent).toContain('original text');
    await click('copy');
    expect(last()[1]).toContain('Send the text when you’re ready.');
    const cancelled = last()[2];
    cancelled[0].onPress();
    cancelled[1].onPress();
    expect(recover).not.toHaveBeenCalled();
    await click('copy');
    home = false;
    last()[2][1].onPress();
    expect(recover).not.toHaveBeenCalled();
    await paint([record]);
    expect(rootNode.querySelector('button')).toBeNull();
    home = true;
    await paint([record]);
    await click('view');
    await click('copy');
    const confirm = last()[2][1].onPress;
    confirm();
    confirm();
    expect(recover).toHaveBeenCalledExactlyOnceWith(record);
    state.locale = 'zh-CN';
    await paint([retained({ companionPlainText: undefined })]);
    await click('view');
    expect(rootNode.textContent).toContain('没有可取回的纯文字');
    expect(rootNode.textContent).toContain('关联的电脑是「Air」');
    expect(rootNode.querySelector('[data-testid="session.companionRecovery.copy"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it('reopens a proven unsent original with its attachment and keeps older reasons outside recovery', async () => {
  const disk = new Map<string, string>();
  const storage = {
    getAllKeys: async () => [...disk.keys()],
    getItem: async (key: string) => disk.get(key) ?? null,
    setItem: async (key: string, value: string) => { disk.set(key, value); },
    removeItem: async (key: string) => { disk.delete(key); },
  };
  const store = createDurableOutbox(storage);
  await store.activate('account');
  const row = retained();
  const original = { ...row, item: { ...row.item,
    slotMeta: [{ kind: 'file' as const, name: 'fixture.txt', previewUri: null }],
    attachmentSlots: [{ id: 'file', name: 'fixture.txt', ext: 'txt', mimeType: 'text/plain', path: '/fixture/air/fixture.txt', category: 'file' as const, size: 12 }],
  } };
  await store.add(original);
  await store.add({ ...row, companionHomeRefusal: undefined,
    error: en.outbox.companionHomeUnconfirmed, item: { ...row.item, clientId: 'legacy' } });
  const reopened = createDurableOutbox(storage);
  await reopened.activate('account');
  const records = reopened.getSnapshot().filter(record => isCompanionRecoveryRecord(record, 'account', 'session', 'bot'));
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject(original);
  await reopened.activate('other');
  expect(reopened.getSnapshot()).toEqual([]);
});
