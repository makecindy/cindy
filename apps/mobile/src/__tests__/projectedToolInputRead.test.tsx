// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { MessageContentOpenButton } from '@/session/MessageContentOpenButton';
import { buildTextPayload } from '@/session/messagePayload';
import { fetchMobileToolInputDetail, type MobileToolInputProjection } from '@/session/messageToolPayloadProjection';
import type { RemoteMessage } from '@/session/types';
import { executeRenderer, rendererFunction, rendererSource } from './fixtures/messageRendererComponents';

vi.mock('react-native', () => ({
  Pressable: ({ children, accessibilityLabel, disabled, onPress }: any) =>
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>{children}</button>,
  StyleSheet: { create: (s: unknown) => s },
}));
const Component = executeRenderer<React.ComponentType<any>>(
  rendererFunction('ProjectedToolInputButton').getText(rendererSource) + ';return ProjectedToolInputButton;',
  { useState: React.useState, useRef: React.useRef, useEffect: React.useEffect, useCallback: React.useCallback,
    useTheme: () => ({colors:{}}), useThemedStyles: () => ({}), makeStyles: () => ({}),
    useTranslation: () => ({ t: (key: string) => key }), CompactActivityIndicator: () => null,
    View: 'span', Text: 'span', iconSize: {sm: 12}, MessageContentOpenButton, buildTextPayload },
);
const ref: MobileToolInputProjection = { projected: true, version: 1, summary: 'example',
  toolUseId: 'example', toolUseMessageId: 'example-row', toolName: 'WebFetch' };
const row: RemoteMessage = { id: ref.toolUseMessageId, clientId: 'example-row', sessionId: 'example-session',
  role: 'tool_use', toolUseId: ref.toolUseId, agentMeta: null, createdAt: '2026-01-01T00:00:00Z',
  content: { toolName: ref.toolName, toolUseId: ref.toolUseId, input: { payload: 'x'.repeat(33000) } } };

function mount(around: (id: string, opts: {radius: 0}) => Promise<RemoteMessage[]>) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const onOpenPayload = vi.fn(), actions = {
    onLoadToolInput: (projection: MobileToolInputProjection) => fetchMobileToolInputDetail(projection, around),
    onOpenPayload,
  };
  const host = document.createElement('div'), root = createRoot(host);
  act(() => root.render(<Component actions={actions} projection={ref} />));
  return { button: host.querySelector('button')!, onOpenPayload, close: () => act(() => root.unmount()) };
}

describe('opening projected tool input', () => {
  it('sends only one history read for activations received before loading commits', async () => {
    let complete!: () => void;
    const pending = new Promise<RemoteMessage[]>(resolve => { complete = () => resolve([row]); });
    const around = vi.fn().mockReturnValueOnce(pending).mockRejectedValue(new Error('later read failed'));
    const h = mount(around);
    try {
      await act(async () => { h.button.click(); h.button.click(); h.button.click(); complete(); });
      expect(h.onOpenPayload).toHaveBeenCalledTimes(1);
      expect(h.onOpenPayload.mock.calls[0][0].body).toContain('x'.repeat(33000));
      expect(around).toHaveBeenCalledExactlyOnceWith(ref.toolUseMessageId, {radius: 0});
      expect(h.button.getAttribute('aria-label')).toBe('message.renderer.viewToolInput');
    } finally { h.close(); }
  });

  it('allows a fresh user read after a genuine failure', async () => {
    const around = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([row]);
    const h = mount(around);
    try {
      await act(async () => h.button.click());
      expect(h.button.getAttribute('aria-label')).toBe('message.renderer.retryToolInput');
      expect(h.onOpenPayload).not.toHaveBeenCalled();
      await act(async () => h.button.click());
      expect(h.onOpenPayload).toHaveBeenCalledTimes(1);
      expect(around).toHaveBeenCalledTimes(2);
    } finally { h.close(); }
  });

  it('does not open a read that finishes after its row closes', async () => {
    let complete!: () => void;
    const around = vi.fn(() => new Promise<RemoteMessage[]>(resolve => { complete = () => resolve([row]); }));
    const h = mount(around);
    act(() => h.button.click());
    expect(h.button.disabled).toBe(true);
    h.close();
    await act(async () => complete());
    expect(h.onOpenPayload).not.toHaveBeenCalled();
    expect(around).toHaveBeenCalledTimes(1);
  });
});
