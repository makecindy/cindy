// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { FeishuConflictDialogHost } from '../../feishuBot/FeishuConflictDialogHost';
import { setLegalTermsGateBlocking } from '../legalTermsGateState';

let emitConflict: ((payload: { appId: string }) => void) | null = null;

beforeEach(() => {
  Object.assign(window, {
    electronAPI: {
      feishuBot: {
        onConflict: (cb: (payload: { appId: string }) => void) => {
          emitConflict = cb;
          return () => {
            emitConflict = null;
          };
        },
        getState: async () => ({ service: 'feishu' }),
      },
      openExternal: vi.fn(),
    },
  });
});

afterEach(() => {
  act(() => setLegalTermsGateBlocking(false));
  cleanup();
});

describe('global dialogs while the legal terms gate blocks', () => {
  it('keeps a conflict that arrives during the gate and shows it only after the gate closes', async () => {
    act(() => setLegalTermsGateBlocking(true));
    render(<FeishuConflictDialogHost />);

    await act(async () => emitConflict?.({ appId: 'cli_fixture' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();

    act(() => setLegalTermsGateBlocking(false));
    expect(await screen.findByText(/cli_fixture|settings\.feishuBot/)).toBeTruthy();
  });
});
