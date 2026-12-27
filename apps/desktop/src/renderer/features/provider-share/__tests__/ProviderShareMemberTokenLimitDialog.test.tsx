// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { ProviderShareMemberTokenLimitDialog } from '../ProviderShareMemberTokenLimitDialog';

const command = vi.hoisted(() => vi.fn());
vi.mock('../../provider-group/providerManagement', () => ({
  providerShareManagementCommand: command,
  isProviderManagementOutdated: () => false,
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));

const limits = (separateOwner: boolean) => ({
  value: separateOwner
    ? { perDevice: 16, total: 64, ownerPerDevice: 8, ownerTotal: 32 }
    : { perDevice: 16, total: 64 },
  defaults: { perDevice: 16, total: 64 },
  isCustomized: separateOwner,
  customizedKeys: separateOwner ? ['ownerPerDevice', 'ownerTotal'] : [],
  usage: { total: 0, devices: 0, largestDevice: 0 },
});
const tokenLimit = {
  version: 1,
  providerName: 'Cindy AI',
  tokenLimit: null,
  status: {
    state: 'empty',
    enabled: false,
    windowStart: '2026-09-29',
    windowEnd: '2026-10-28',
    nextWindowAt: 1,
    usedTokens: null,
    limitTokens: null,
    wouldBlock: false,
    blocked: false,
  },
};
const answer = (separateOwner: boolean) => command.mockImplementation(async (cmd: { action: string }) =>
  cmd.action === 'get-run-limits' ? limits(separateOwner) : tokenLimit);

beforeEach(() => {
  setDataOwnerGeneration('owner-a');
  command.mockReset();
});
afterEach(cleanup);

describe('ProviderShareMemberTokenLimitDialog', () => {
  it('explains separate limits for the owner’s own devices once they are set', async () => {
    answer(false);
    render(<ProviderShareMemberTokenLimitDialog providerId="p" memberName="User" owner onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText('providerShare.runLimits.description')).toBeTruthy());
    expect(screen.queryByText('providerShare.runLimits.descriptionOwner')).toBeNull();
    cleanup();
    answer(true);
    render(<ProviderShareMemberTokenLimitDialog providerId="p" memberName="User" owner onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText('providerShare.runLimits.descriptionOwner')).toBeTruthy());
    expect(screen.queryByText('providerShare.runLimits.description')).toBeNull();
  });
});
