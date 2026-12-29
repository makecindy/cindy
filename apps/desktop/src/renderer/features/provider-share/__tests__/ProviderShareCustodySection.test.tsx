// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { createIpcError } from '../../../../shared/ipc-errors';
import type { ProviderShareCustodyView } from '../../../../shared/providerShareCustody';
import { providerManagementErrorKey } from '../../provider-group/providerManagement';
import { mapIpcErrorToIpcAwareKey } from '../custodyErrorKey';
import { ProviderShareCustodySection } from '../ProviderShareCustodySection';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && Object.keys(options).length > 0 ? `${key}:${JSON.stringify(options)}` : key,
  }),
}));

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const authState = vi.hoisted(() => ({
  user: { name: 'Chen Yu', avatar: null, membershipKind: 'org' as 'org' | 'personal' } as {
    name: string;
    avatar: string | null;
    membershipKind?: 'org' | 'personal';
  } | null,
}));

vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthUser: () => authState.user,
}));

const confirmSpy = vi.hoisted(() => vi.fn<(options: unknown, signal?: AbortSignal) => Promise<boolean>>(async () => true));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: confirmSpy }),
}));

describe('ProviderShareCustodySection', () => {
  const commandMock = vi.fn();
  const openExternalMock = vi.fn(async () => ({ success: true }));

  beforeEach(() => {
    setDataOwnerGeneration('user-1', 1);
    authState.user = { name: 'Chen Yu', avatar: null, membershipKind: 'org' };
    commandMock.mockReset();
    openExternalMock.mockReset();
    openExternalMock.mockResolvedValue({ success: true });
    confirmSpy.mockReset();
    confirmSpy.mockResolvedValue(true);
    Object.assign(window, {
      electronAPI: {
        providerShare: {
          command: commandMock,
          onOwnedChanged: () => () => undefined,
        },
        openExternal: openExternalMock,
      },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('stays hidden for personal accounts and when server feature is disabled', async () => {
    authState.user = { name: 'Magi', avatar: null, membershipKind: 'personal' };
    const { rerender } = render(
      <ProviderShareCustodySection providerId="anthropic" providerName="Claude" gate="on" selfDeviceName="Mac Studio" />,
    );
    expect(screen.queryByTestId('provider-share-custody')).toBeNull();
    expect(commandMock).not.toHaveBeenCalled();

    authState.user = { name: 'Chen Yu', avatar: null, membershipKind: 'org' };
    commandMock.mockResolvedValueOnce({
      enabled: false,
      legacyAllowed: true,
      consoleUrl: null,
      consoleUrlPath: '/personal/provider-shares',
      item: null,
    } satisfies ProviderShareCustodyView);
    rerender(
      <ProviderShareCustodySection providerId="anthropic" providerName="Claude" gate="on" selfDeviceName="Mac Studio" />,
    );
    await waitFor(() => expect(commandMock).toHaveBeenCalledWith({ action: 'get-custody', providerId: 'anthropic' }));
    expect(screen.queryByTestId('provider-share-custody')).toBeNull();
  });

  it('renders local disabled state and enables custody when toggled on', async () => {
    commandMock
      .mockResolvedValueOnce({
        enabled: true,
        legacyAllowed: true,
        consoleUrl: 'https://auth.example.test/console/personal/provider-shares',
        consoleUrlPath: '/personal/provider-shares',
        item: null,
      } satisfies ProviderShareCustodyView)
      .mockResolvedValueOnce({
        enabled: true,
        legacyAllowed: true,
        consoleUrl: 'https://auth.example.test/console/personal/provider-shares',
        consoleUrlPath: '/personal/provider-shares',
        item: {
          custodyId: 'c-1',
          providerId: 'anthropic',
          providerLabel: 'Claude',
          deviceLinkShareId: 'share-1',
          status: 'active',
          everHosted: true,
          collaboratorsCount: 0,
          collaboratorPreview: [],
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
      } satisfies ProviderShareCustodyView);

    const onChanged = vi.fn();
    render(
      <ProviderShareCustodySection
        providerId="anthropic"
        providerName="Claude"
        gate="on"
        selfDeviceName="Mac Studio"
        onCustodyChanged={onChanged}
      />,
    );

    const section = await screen.findByTestId('provider-share-custody');
    expect(section.textContent).toContain('providerShare.custody.disabledHint');
    const toggle = screen.getByRole('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);
    await waitFor(() => expect(commandMock).toHaveBeenCalledWith({
      action: 'set-custody',
      providerId: 'anthropic',
      enabled: true,
    }));
    await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'));
    expect(screen.getByTestId('provider-share-custody').textContent).toContain('providerShare.custody.activeSummaryEmpty');
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('renders local active state with collaborator summary, opens console, and confirms before stopping', async () => {
    commandMock
      .mockResolvedValueOnce({
        enabled: true,
        legacyAllowed: true,
        consoleUrl: 'https://auth.example.test/console/personal/provider-shares',
        consoleUrlPath: '/personal/provider-shares',
        item: {
          custodyId: 'c-1',
          providerId: 'acp-plugin:ag:main',
          providerLabel: 'Antigravity',
          deviceLinkShareId: 'share-1',
          status: 'active',
          everHosted: true,
          collaboratorsCount: 3,
          collaboratorPreview: [
            { membershipId: 'm-1', displayName: 'Chen Yu', departmentName: 'Eng' },
          ],
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
      } satisfies ProviderShareCustodyView)
      .mockResolvedValueOnce({
        enabled: true,
        legacyAllowed: true,
        consoleUrl: 'https://auth.example.test/console/personal/provider-shares',
        consoleUrlPath: '/personal/provider-shares',
        item: {
          custodyId: 'c-1',
          providerId: 'acp-plugin:ag:main',
          providerLabel: 'Antigravity',
          deviceLinkShareId: 'share-1',
          status: 'stopped',
          everHosted: true,
          collaboratorsCount: 0,
          collaboratorPreview: [],
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
      } satisfies ProviderShareCustodyView);

    render(
      <ProviderShareCustodySection
        providerId="acp-plugin:ag:main"
        providerName="Antigravity"
        gate="on"
        selfDeviceName="Mac Studio"
      />,
    );

    const section = await screen.findByTestId('provider-share-custody');
    expect(section.textContent).toContain('providerShare.custody.activeSummaryMany:{"name":"Chen Yu","count":3}');

    fireEvent.click(screen.getByTestId('provider-share-custody-open-console'));
    await waitFor(() => expect(openExternalMock).toHaveBeenCalledWith('https://auth.example.test/console/personal/provider-shares'));

    confirmSpy.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
    expect(commandMock).toHaveBeenCalledTimes(1);

    confirmSpy.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(commandMock).toHaveBeenCalledWith({
      action: 'set-custody',
      providerId: 'acp-plugin:ag:main',
      enabled: false,
    }));
    await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false'));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('omits the switch and shows the host computer hint when viewing another computer remotely', async () => {
    commandMock.mockResolvedValueOnce({
      enabled: true,
      legacyAllowed: true,
      consoleUrl: 'https://auth.example.test/console/personal/provider-shares',
      consoleUrlPath: '/personal/provider-shares',
      item: null,
    } satisfies ProviderShareCustodyView);

    render(
      <ProviderShareCustodySection
        providerId="anthropic"
        providerName="Claude"
        gate="on"
        deviceId="studio-device-id"
        selfDeviceName="Studio Mac"
      />,
    );

    const section = await screen.findByTestId('provider-share-custody');
    expect(section.textContent).toContain('providerShare.custody.remoteOnlyHint:{"deviceName":"Studio Mac"}');
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByTestId('provider-share-custody-open-console')).toBeNull();
  });

  it('disables enabling when legacyAllowed is false, but keeps stop enabled with warning if already active', async () => {
    commandMock.mockResolvedValueOnce({
      enabled: true,
      legacyAllowed: false,
      consoleUrl: 'https://auth.example.test/console/personal/provider-shares',
      consoleUrlPath: '/personal/provider-shares',
      item: null,
    } satisfies ProviderShareCustodyView);

    const { unmount } = render(
      <ProviderShareCustodySection providerId="anthropic" providerName="Claude" gate="on" selfDeviceName="Mac Studio" />,
    );
    const disabledSection = await screen.findByTestId('provider-share-custody');
    expect(disabledSection.textContent).toContain('providerShare.custody.legacyDisabledHint');
    expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
    unmount();

    commandMock.mockResolvedValueOnce({
      enabled: true,
      legacyAllowed: false,
      consoleUrl: 'https://auth.example.test/console/personal/provider-shares',
      consoleUrlPath: '/personal/provider-shares',
      item: {
        custodyId: 'c-1',
        providerId: 'anthropic',
        providerLabel: 'Claude',
        deviceLinkShareId: 'share-1',
        status: 'active',
        everHosted: true,
        collaboratorsCount: 0,
        collaboratorPreview: [],
        updatedAt: '2026-12-28T00:00:00.000Z',
      },
    } satisfies ProviderShareCustodyView);

    render(
      <ProviderShareCustodySection providerId="anthropic" providerName="Claude" gate="on" selfDeviceName="Mac Studio" />,
    );
    await screen.findByTestId('provider-share-custody-legacy-warning');
    expect((screen.getByRole('switch') as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows retry card instead of disappearing on initial load failure and maps server error codes cleanly', async () => {
    commandMock
      .mockRejectedValueOnce(createIpcError('SHARE_READ_FAILED', 'CUSTODY_UNAVAILABLE'))
      .mockResolvedValueOnce({
        enabled: true,
        legacyAllowed: true,
        consoleUrl: 'https://auth.example.test/console/personal/provider-shares',
        consoleUrlPath: '/personal/provider-shares',
        item: null,
      } satisfies ProviderShareCustodyView);

    render(
      <ProviderShareCustodySection providerId="anthropic" providerName="Claude" gate="on" selfDeviceName="Mac Studio" />,
    );
    const retry = await screen.findByTestId('provider-share-custody-retry');
    expect(screen.getByTestId('provider-share-custody').textContent).toContain('providerShare.custody.loadFailed');

    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false'));

    expect(mapIpcErrorToIpcAwareKey(createIpcError('REMOTE_AGENT_SHARE_LEGACY_DISABLED', 'PROVIDER_SHARE_CUSTODY_LEGACY_DISABLED'), 'enable'))
      .toBe('providerShare.custody.legacyDisabledError');
    expect(mapIpcErrorToIpcAwareKey(createIpcError('PROVIDER_SHARE_NOT_HOST_DEVICE', 'DESKTOP_DEVICE_REQUIRED'), 'enable'))
      .toBe('providerShare.custody.desktopDeviceRequired');
    expect(mapIpcErrorToIpcAwareKey(createIpcError('SHARE_UNAVAILABLE', 'FEATURE_DISABLED'), 'enable'))
      .toBe('providerShare.custody.featureDisabled');
    expect(mapIpcErrorToIpcAwareKey(createIpcError('PRECONDITION_FAILED', 'RATE_LIMITED'), 'enable'))
      .toBe('providerShare.custody.rateLimited');
    expect(mapIpcErrorToIpcAwareKey(createIpcError('PRECONDITION_FAILED', 'CUSTODY_STOPPED'), 'disable'))
      .toBe('providerShare.custody.alreadyStopped');
    expect(providerManagementErrorKey(createIpcError('SHARE_READ_FAILED', 'CUSTODY_UNAVAILABLE'), false))
      .toBe('providerShare.custody.unavailable');
  });

  it('refreshes custody state after a failed set-custody call to reconcile server truth', async () => {
    commandMock
      .mockResolvedValueOnce({
        enabled: true,
        legacyAllowed: true,
        consoleUrl: 'https://auth.example.test/console/personal/provider-shares',
        consoleUrlPath: '/personal/provider-shares',
        item: null,
      } satisfies ProviderShareCustodyView)
      .mockRejectedValueOnce(createIpcError('SHARE_READ_FAILED', 'CUSTODY_UNAVAILABLE'))
      .mockResolvedValueOnce({
        enabled: true,
        legacyAllowed: true,
        consoleUrl: 'https://auth.example.test/console/personal/provider-shares',
        consoleUrlPath: '/personal/provider-shares',
        item: {
          custodyId: 'c-1',
          providerId: 'anthropic',
          providerLabel: 'Claude',
          deviceLinkShareId: 'share-1',
          status: 'active',
          everHosted: true,
          collaboratorsCount: 0,
          collaboratorPreview: [],
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
      } satisfies ProviderShareCustodyView);

    render(
      <ProviderShareCustodySection providerId="anthropic" providerName="Claude" gate="on" selfDeviceName="Mac Studio" />,
    );
    const toggle = await screen.findByRole('switch');
    fireEvent.click(toggle);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('providerShare.custody.unavailable'));
    await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'));
    expect(commandMock).toHaveBeenCalledTimes(3);
  });

  it('shows existingMembersHint under disabled hint only when local, disabled, and existingMembersCount > 0', async () => {
    commandMock.mockResolvedValue({
      enabled: true,
      legacyAllowed: true,
      consoleUrl: 'https://auth.example.test/console/personal/provider-shares',
      consoleUrlPath: '/personal/provider-shares',
      item: null,
    } satisfies ProviderShareCustodyView);

    const view = render(
      <ProviderShareCustodySection
        providerId="anthropic"
        providerName="Claude"
        gate="on"
        selfDeviceName="Mac Studio"
        existingMembersCount={3}
      />,
    );
    const hint = await screen.findByTestId('provider-share-custody-existing-members-hint');
    expect(hint.textContent).toContain('providerShare.custody.existingMembersHint');
    expect(hint.textContent).toContain('3');

    view.rerender(
      <ProviderShareCustodySection
        providerId="anthropic"
        providerName="Claude"
        gate="on"
        selfDeviceName="Mac Studio"
        existingMembersCount={0}
      />,
    );
    expect(screen.queryByTestId('provider-share-custody-existing-members-hint')).toBeNull();

    view.rerender(
      <ProviderShareCustodySection
        providerId="anthropic"
        providerName="Claude"
        gate="on"
        deviceId="other-mac"
        selfDeviceName="Mac Studio"
        existingMembersCount={3}
      />,
    );
    expect(screen.queryByTestId('provider-share-custody-existing-members-hint')).toBeNull();
  });

  it('aborts pending stop confirmation on unmount and skips set-custody if owner changed while awaiting confirmation', async () => {
    const activeView: ProviderShareCustodyView = {
      enabled: true,
      legacyAllowed: true,
      consoleUrl: 'https://auth.example.test/console/personal/provider-shares',
      consoleUrlPath: '/personal/provider-shares',
      item: {
        custodyId: 'c-1',
        providerId: 'anthropic',
        providerLabel: 'Claude',
        deviceLinkShareId: 'share-1',
        status: 'active',
        everHosted: true,
        collaboratorsCount: 1,
        collaboratorPreview: [{ membershipId: 'm-1', displayName: 'Chen Yu', departmentName: 'Eng' }],
        updatedAt: '2026-12-28T00:00:00.000Z',
      },
    };
    commandMock.mockResolvedValue(activeView);

    let resolveFirstConfirm!: (value: boolean) => void;
    let firstSignal: AbortSignal | undefined;
    confirmSpy.mockImplementationOnce((_options, signal) => {
      firstSignal = signal;
      return new Promise<boolean>((resolve) => {
        resolveFirstConfirm = resolve;
      });
    });

    const first = render(
      <ProviderShareCustodySection providerId="anthropic" providerName="Claude" gate="on" selfDeviceName="Mac Studio" />,
    );
    const firstSwitch = await screen.findByRole('switch');
    fireEvent.click(firstSwitch);
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
    expect(firstSignal?.aborted).toBe(false);

    setDataOwnerGeneration('user-2', 2);
    resolveFirstConfirm(true);
    await Promise.resolve();
    expect(commandMock).toHaveBeenCalledTimes(1);
    first.unmount();

    setDataOwnerGeneration('user-2', 2);
    let resolveSecondConfirm!: (value: boolean) => void;
    let secondSignal: AbortSignal | undefined;
    confirmSpy.mockImplementationOnce((_options, signal) => {
      secondSignal = signal;
      return new Promise<boolean>((resolve) => {
        resolveSecondConfirm = resolve;
      });
    });

    const second = render(
      <ProviderShareCustodySection providerId="anthropic" providerName="Claude" gate="on" selfDeviceName="Mac Studio" />,
    );
    const secondSwitch = await screen.findByRole('switch');
    fireEvent.click(secondSwitch);
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(2));
    expect(secondSignal?.aborted).toBe(false);

    second.unmount();
    expect(secondSignal?.aborted).toBe(true);
    resolveSecondConfirm(true);
    await Promise.resolve();
    expect(commandMock).toHaveBeenCalledTimes(2);
  });
});
