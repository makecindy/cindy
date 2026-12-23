// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useTranslation } from 'react-i18next';
import { expect, it, vi } from 'vitest';
import { readFailedImageDelivery } from '@cindy/maker-shared/tool-process-media';
import { i18n, SUPPORTED_LOCALES } from '@/i18n';
import { executeRenderer, rendererFunction, rendererSource } from './fixtures/messageRendererComponents';

const code = ['ToolResultPreview', 'GeneratedImageRetry'].map(name => rendererFunction(name).getText(rendererSource)).join('\n');
const Preview = executeRenderer<React.ComponentType<any>>(code + '; return ToolResultPreview;', {
  useTranslation, useState: React.useState, useThemedStyles: () => ({}), makeStyles: () => ({}),
  readFailedImageDelivery, View: 'div', Text: 'span',
  Pressable: ({ children, disabled, onPress }: any) => <button disabled={disabled} onClick={onPress}>{children}</button>,
});

it.each(SUPPORTED_LOCALES)('renders translated image transfer feedback in %s', async lng => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage(lng);
  const words = i18n.getResource(lng, 'common', 'chat.imageDelivery');
  const id = 'a'.repeat(64);
  const tool = { secondaryBody: JSON.stringify({ kind: 'generation', native_image_delivery: { id, state: 'failed' } }) };
  let reject!: (error: Error) => void;
  const retry = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
  const host = document.createElement('div'), root = createRoot(host);
  try {
    act(() => root.render(<Preview tool={tool} layout={{}} onRetryImageDelivery={retry} />));
    const button = host.querySelector('button')!;
    expect(host.textContent).toContain(words.failed);
    expect(button.textContent).toBe(words.retry);
    act(() => button.click());
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe(words.retrying);
    expect(retry).toHaveBeenCalledExactlyOnceWith(id);
    await act(async () => reject(new Error('offline')));
    expect(host.textContent).toContain(words.retryFailed);
    expect(button.textContent).toBe(words.retry);
  } finally {
    act(() => root.unmount());
  }
});
