// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BotQuotaSettingsRow } from '@/components/settings/BotQuotaSettingsRow';
import { BotQuotaSummary } from '../BotQuotaSummary';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
beforeEach(() => localStorage.clear());
afterEach(cleanup);
const summary = (visible = true) => <BotQuotaSummary visible={visible}><span>Account quota</span></BotQuotaSummary>;

// Unit / #13780: the actual settings switch must control another mounted
// consumer and survive reopening, independently of ordinary task metrics.
it('defaults on and preserves the setting after closing and reopening Buddy quota', () => {
  const view = render(<><BotQuotaSettingsRow />{summary()}</>);
  expect(screen.getByText('Account quota')).toBeTruthy();
  fireEvent.click(screen.getByRole('switch', { name: 'settings.chipMetrics.botQuota.label' }));
  expect(screen.queryByText('Account quota')).toBeNull();
  view.unmount();
  render(<><BotQuotaSettingsRow />{summary()}</>);
  expect(screen.queryByText('Account quota')).toBeNull();
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
  expect(localStorage.getItem('chip.metrics.selected')).toBeNull();
});

it('stops rendering hidden quota and follows cross-window preference changes', () => {
  const view = render(summary(false));
  expect(screen.queryByText('Account quota')).toBeNull();
  view.rerender(summary());
  expect(screen.getByText('Account quota')).toBeTruthy();
  act(() => {
    localStorage.setItem('chip.botQuota.enabled', 'false');
    window.dispatchEvent(new StorageEvent('storage', { key: 'chip.botQuota.enabled', newValue: 'false' }));
  });
  expect(screen.queryByText('Account quota')).toBeNull();
});
