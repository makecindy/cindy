// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { RemoteProjectIcon } from '../RemoteProjectIcon';

const { MESSAGES } = vi.hoisted(() => ({
  MESSAGES: {
    'ccAgent.remoteSession.actionsUnavailable':
      'The remote device is unavailable. Reconnect it before changing this session.',
  } as Record<string, string>,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => MESSAGES[key] ?? key,
    i18n: { language: 'en' },
  }),
}));

const LABEL = MESSAGES['ccAgent.remoteSession.actionsUnavailable'];

const mounted: { root: ReturnType<typeof createRoot>; element: HTMLElement }[] = [];

async function mount(node: React.ReactElement): Promise<HTMLElement> {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const element = document.createElement('div');
  const root = createRoot(element);
  mounted.push({ root, element });
  await act(async () => {
    root.render(node);
  });
  return element;
}

afterEach(async () => {
  for (const { root } of mounted.splice(0)) {
    await act(async () => root.unmount());
  }
});

it('explains a blocked remote row through the device icon instead of staying decorative', async () => {
  const element = await mount(<RemoteProjectIcon kind="device-link" connectionStatus="disconnected" />);

  const wrapper = element.querySelector('[role="img"]');
  expect(wrapper?.getAttribute('aria-label')).toBe(LABEL);
  expect(wrapper?.getAttribute('title')).toBe(LABEL);
  expect(wrapper?.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  expect(element.textContent).toBe('');
});

it('keeps the connecting state on the plain device glyph while still explaining itself', async () => {
  const element = await mount(<RemoteProjectIcon kind="device-link" connectionStatus="connecting" />);

  const wrapper = element.querySelector('[role="img"]');
  expect(wrapper?.getAttribute('aria-label')).toBe(LABEL);
  expect(wrapper?.querySelector('.lucide-monitor-smartphone')).not.toBeNull();
  expect(wrapper?.querySelector('.lucide-monitor-off')).toBeNull();
});

it('stays a plain decorative icon once the device is connected', async () => {
  const element = await mount(<RemoteProjectIcon kind="device-link" connectionStatus="connected" />);

  expect(element.querySelector('[role="img"]')).toBeNull();
  expect(element.querySelector('.lucide-monitor-smartphone')?.getAttribute('aria-hidden')).toBe('true');
});

it('stays a plain decorative icon for ssh hosts, which are never write-blocked', async () => {
  const element = await mount(<RemoteProjectIcon kind="ssh" connectionStatus="disconnected" />);

  expect(element.querySelector('[role="img"]')).toBeNull();
  expect(element.querySelector('.lucide-globe')?.getAttribute('aria-hidden')).toBe('true');
});
