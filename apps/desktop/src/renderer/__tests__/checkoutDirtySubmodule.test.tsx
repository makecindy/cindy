// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkHostIpcValue, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';

import '@/i18n';
import i18n from '@/i18n';
import type { CheckoutReceipt, CheckoutStatus } from '../../shared/worktreeCheckout';
import { CheckoutError } from '../components/new-chat/CheckoutFeedback';

const status: CheckoutStatus = {
  current: 'main',
  head: 'abc123',
  files: [],
  fingerprint: 'fp',
  sessions: [],
  occupied: [],
  blocked: 'dirtySubmodule',
  carryAllowed: false,
  stashes: [],
};

const receipt: CheckoutReceipt = {
  id: 'receipt',
  from: 'feature',
  to: 'main',
  strategy: 'carry',
  hadChanges: false,
  sessions: [],
};

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => {
  cleanup();
});

describe('dirtySubmodule checkout contract', () => {
  it('accepts status and switch results and shows the submodule hint', () => {
    const entry = findHostIpcEntry('worktree:checkout')!;
    expect(checkHostIpcValue(entry.result, { status })).toBeNull();
    expect(checkHostIpcValue(entry.result, { status, receipt, blocked: 'dirtySubmodule' })).toBeNull();
    render(<CheckoutError code="dirtySubmodule" status={status} branch="feature" />);
    expect(
      screen.getByText('Resolve uncommitted changes in submodules before stashing and switching branches.'),
    ).toBeTruthy();
  });
});
