// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableOutboxRecord } from '../session/durableOutbox';

const mockState = vi.hoisted(() => ({
  records: [] as DurableOutboxRecord[],
  listeners: new Set<() => void>(),
}));

vi.mock('react-native', () => ({
  View: ({ children, testID, ...rest }: any) => React.createElement('div', { 'data-testid': testID, ...rest }, children),
  Text: ({ children, ...rest }: any) => React.createElement('span', rest, children),
  Pressable: ({ children, onPress, testID, accessibilityLabel }: any) =>
    React.createElement(
      'button',
      { 'data-testid': testID, 'aria-label': accessibilityLabel, onClick: onPress },
      children,
    ),
  StyleSheet: { create: (styles: any) => styles },
}));

vi.mock('../session/mobileDurableOutbox', () => ({
  getCurrentMobileOutboxRecords: () => mockState.records,
  mobileDurableOutbox: {
    subscribe: (listener: () => void) => {
      mockState.listeners.add(listener);
      return () => {
        mockState.listeners.delete(listener);
      };
    },
  },
}));

vi.mock('@/theme', () => ({
  fontWeight: { medium: '500' },
  radius: { micro: 4, control: 8, container: 12, pill: 9999 },
  spacing: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 },
  textStyles: {
    bodySmall: { fontSize: 15, lineHeight: 20 },
    caption: { fontSize: 12, lineHeight: 16 },
  },
  useThemedStyles: (factory: any) => factory({ textPrimary: '#0F0F0F', textSecondary: '#4D4D4A', surface: '#F9F9F6' }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => ({
      'pendingOutbox.pending': '待发送',
      'pendingOutbox.uploading': '上传附件中',
      'pendingOutbox.creating': '创建中',
      'pendingOutbox.failed': '发送失败，点击重试',
    }[key] ?? key),
  }),
}));

vi.mock('@/components/AppText', () => ({ Text: ({ children, ...rest }: any) => React.createElement('span', rest, children) }));

import { HomePendingOutboxSection } from '../session/HomePendingOutboxSection';

const NOW_MS = Date.parse('2027-01-02T09:30:00.000Z');
const NOW_ISO = new Date(NOW_MS).toISOString();

function makeRecord(overrides: Partial<DurableOutboxRecord> = {}): DurableOutboxRecord {
  return {
    version: 1,
    accountId: 'acct-a',
    deviceId: 'dev-win-1',
    createdAt: NOW_MS,
    state: 'sending',
    uploads: [{
      slot: 0,
      fileName: 'clip.mp4',
      name: 'clip.mp4',
      kind: 'file',
      size: 14_820_000,
    }],
    item: {
      clientId: 'client-1',
      sessionId: 'sess-30034-ui',
      text: 'Hello with 14.82MB mp4',
      attachmentSlots: [],
      waitingIds: [],
      failedIds: [],
      slotByLocalId: {},
      createdAt: NOW_ISO,
    } as unknown as DurableOutboxRecord['item'],
    creation: {
      draft: { firstMessage: 'Hello with 14.82MB mp4' } as NonNullable<DurableOutboxRecord['creation']>['draft'],
      deviceName: 'Windows Desktop',
      planModeArm: false,
      restorePermissionMode: null,
    },
    ...overrides,
  };
}

describe('HomePendingOutboxSection (issue #30034)', () => {
  beforeEach(() => {
    mockState.records = [];
    mockState.listeners.clear();
  });

  it('renders nothing when no matching pending creation records exist', () => {
    const view = render(
      <HomePendingOutboxSection
        accountKey="acct-a"
        formalSessionIds={new Set()}
        onOpenEntry={vi.fn()}
      />,
    );
    expect(view.queryByTestId('home-pending-outbox-section')).toBeNull();
  });

  it('renders 1 uploading entry, opens same device/session on click, and hides after host confirm', () => {
    mockState.records = [makeRecord()];
    const onOpenEntry = vi.fn();

    const view = render(
      <HomePendingOutboxSection
        accountKey="acct-a"
        formalSessionIds={new Set()}
        onOpenEntry={onOpenEntry}
      />,
    );

    const row = view.getByTestId('home-pending-outbox-row-sess-30034-ui');
    expect(row).toBeTruthy();
    expect(row.textContent).toContain('上传附件中');

    fireEvent.click(row);
    expect(onOpenEntry).toHaveBeenCalledTimes(1);
    expect(onOpenEntry).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'dev-win-1',
      sessionId: 'sess-30034-ui',
      phase: 'uploading',
    }));

    view.rerender(
      <HomePendingOutboxSection
        accountKey="acct-a"
        formalSessionIds={new Set(['sess-30034-ui'])}
        onOpenEntry={onOpenEntry}
      />,
    );
    expect(view.queryByTestId('home-pending-outbox-section')).toBeNull();
  });

  it('hides cancelled, editReady, and wrong-account records', () => {
    mockState.records = [
      makeRecord({ item: { ...makeRecord().item, sessionId: 's-cancel' }, cancelRequested: true }),
      makeRecord({
        item: { ...makeRecord().item, sessionId: 's-edit' },
        creation: { ...makeRecord().creation!, editReady: true },
      }),
      makeRecord({ item: { ...makeRecord().item, sessionId: 's-other' }, accountId: 'acct-b' }),
    ];

    const view = render(
      <HomePendingOutboxSection
        accountKey="acct-a"
        formalSessionIds={new Set()}
        onOpenEntry={vi.fn()}
      />,
    );
    expect(view.queryByTestId('home-pending-outbox-section')).toBeNull();
  });
});
