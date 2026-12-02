// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkerInfo } from '../hooks/useWorkers';
import { RolePillDropdown, WorkerListToolbar } from '../RolePillDropdown';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key === 'effortLevels.xhigh' ? 'Extra high' : key }),
}));

vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcutDisplay: () => '',
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => false) }),
}));

function worker(overrides: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
    workerId: 'worker-a',
    sessionId: 'session-a',
    role: 'developer',
    agent: 'codex',
    model: 'gpt-5.6-sol',
    effort: 'xhigh',
    label: null,
    status: 'idle',
    focused: true,
    idleSince: null,
    reportState: null,
    ...overrides,
  };
}

describe('RolePillDropdown worker effort label', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  // CI #14323: cover the displayed metadata through both real menus and the focus-opened
  // detail card. An unreachable device with a saved model used to leak it in the card.
  it.each(
    (['detail card', 'tabs menu', 'dropdown list'] as const).flatMap((surface) =>
      (['local', 'remote', 'offline remote'] as const).map((kind) => ({ surface, kind })),
    ),
  )('shows the right metadata for a $kind worker in the $surface', async ({ surface, kind }) => {
    const current = worker({
      executionDevice: kind === 'local' ? undefined : {
        deviceId: 'mac-mini',
        remoteSessionId: 'remote-a',
        deviceName: 'Mac mini',
        reachable: kind !== 'offline remote',
        workingDir: null,
      },
    });
    const props = {
      worker: current,
      workers: [current],
      selectedWorkerId: current.workerId,
      activeWorkerCount: 1,
      onSwitchFocus: vi.fn(),
      onArchiveWorker: vi.fn(),
    };
    render(
      surface === 'dropdown list'
        ? createElement(RolePillDropdown, props)
        : createElement(WorkerListToolbar, {
            ...props,
            softLimit: 5,
            hardLimit: 8,
            onOpenCreate: vi.fn(),
          }),
    );

    if (surface === 'tabs menu') {
      fireEvent.click(screen.getByRole('button', { name: 'orca.rolePill.layoutMenuLabel' }));
    } else if (surface === 'detail card') {
      vi.useFakeTimers();
      try {
        const hover = Object.assign(new MouseEvent('pointerover', { bubbles: true }), { pointerType: 'mouse' });
        fireEvent(screen.getByRole('button', { name: 'developer' }), hover);
        act(() => vi.advanceTimersByTime(250));
      } finally {
        vi.useRealTimers();
      }
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'developer' }));
    }

    const entry = surface === 'detail card'
      ? await screen.findByRole('dialog', { name: 'developer' })
      : screen.getByRole('button', { name: /^developer\s*(?:Mac mini|gpt-5\.6-sol)/ });
    const rendered = within(entry);
    if (kind === 'local') {
      expect(rendered.queryByText('Mac mini')).toBeNull();
    } else {
      expect(rendered.getByText('Mac mini')).toBeTruthy();
    }
    if (kind === 'offline remote') {
      expect(rendered.getByText('orca.rolePill.deviceUnreachable')).toBeTruthy();
      expect(entry.textContent).not.toMatch(/gpt-5\.6-sol|Extra high/);
    } else {
      expect(entry.textContent?.replace(/\s+/g, ' ')).toContain('gpt-5.6-sol · Extra high');
      expect(rendered.queryByText('orca.rolePill.deviceUnreachable')).toBeNull();
    }
    expect(rendered.queryByLabelText(/^effort /)).toBeNull();
  });

  it.each([null, 'unknown'])('shows the model without a fallback effort for %s', (effort) => {
    const current = worker({ effort });
    renderDropdown(current);
    const row = screen.getByRole('button', { name: /^developer\s*gpt-5\.6-sol$/ });
    expect(within(row).getByText('gpt-5.6-sol')).toBeTruthy();
    expect(within(row).queryByLabelText(/^effort /)).toBeNull();
  });

  it('keeps the full model and effort available to assistive technology in the list', () => {
    renderDropdown(worker({ model: 'custom-provider/an-unreasonably-long-model-identifier-that-would-overflow' }));
    expect(screen.getByRole('button', {
      name: /^developer\s*an-unreasonably-long-model-identifier-that-would-overflow\s*·\s*Extra high$/,
    })).toBeTruthy();
  });
});

function renderDropdown(current: WorkerInfo) {
  render(createElement(RolePillDropdown, {
    worker: current,
    workers: [current],
    selectedWorkerId: null,
    activeWorkerCount: 1,
    onSwitchFocus: vi.fn(),
    onArchiveWorker: vi.fn(),
  }));
  fireEvent.click(screen.getByRole('button', { name: 'developer' }));
}
