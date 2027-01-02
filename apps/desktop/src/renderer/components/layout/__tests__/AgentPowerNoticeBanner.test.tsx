// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentPowerNotice, AgentPowerNoticeApi } from '../../../../shared/agentPowerNotice';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key.split('.').at(-1) }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: toastError } }));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: React.ReactNode }) => children }));

import { AgentPowerNoticeBanner } from '../AgentPowerNoticeBanner';

describe('AgentPowerNoticeBanner', () => {
  let push: (notice: AgentPowerNotice | null) => void;
  let api: { [K in keyof AgentPowerNoticeApi]: ReturnType<typeof vi.fn<AgentPowerNoticeApi[K]>> };

  beforeEach(() => {
    toastError.mockClear();
    api = {
      read: vi.fn(async () => null),
      resumeSpeed: vi.fn(async () => null),
      onChanged: vi.fn((callback) => {
        push = callback;
        return () => {};
      }),
    };
    vi.stubGlobal('electronAPI', { agentPowerNotice: api });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const show = async (notice: AgentPowerNotice | null) => { await act(async () => push(notice)); };

  it('appears with the reason and leaves when power recovers', async () => {
    render(<AgentPowerNoticeBanner />);
    await act(async () => {});
    expect(screen.queryByRole('status')).toBeNull();
    await show({ reason: 'losing-charge' });
    expect(screen.getByRole('status').textContent).toContain('losingCharge');
    await show(null);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows a notice that was already active when the window opened', async () => {
    api.read.mockResolvedValue({ reason: 'low-battery' });
    render(<AgentPowerNoticeBanner />);
    expect((await screen.findByRole('status')).textContent).toContain('lowBattery');
  });

  it('resumes normal speed on request and reports a failure', async () => {
    render(<AgentPowerNoticeBanner />);
    await show({ reason: 'low-power-mode' });
    api.resumeSpeed.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { fireEvent.click(screen.getByText('resume')); });
    expect(toastError).toHaveBeenCalledWith('resumeFailed');
    expect(screen.getByRole('status')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('resume')); });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('stays dismissed for this shortage and returns with the next one', async () => {
    render(<AgentPowerNoticeBanner />);
    await show({ reason: 'low-battery' });
    fireEvent.click(screen.getByLabelText('dismiss'));
    await show({ reason: 'low-power-mode' });
    expect(screen.queryByRole('status')).toBeNull();
    await show(null);
    await show({ reason: 'low-battery' });
    expect(screen.getByRole('status')).toBeTruthy();
    expect(api.resumeSpeed).not.toHaveBeenCalled();
  });
});
