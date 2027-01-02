/**
 * Regression coverage for installed Plugin card actions (redesigned card:
 * whole-card opens detail, kind-specific primary button, manage entry),
 * market card actions, the legacy recovery notice, and market success navigation
 * (first install opens detail; update stays put).
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 * @vitest-environment jsdom
 */

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string; value?: string }) =>
      (key === 'settings.ghosts.market.detailsAria' ||
        key === 'settings.ghosts.market.replaceAria' ||
        key === 'settings.ghosts.reapproval.actionAria') &&
      options?.name
        ? `${key}:${options.name}`
        : options?.value !== undefined ? `${options.value} ${key}` : key,
    i18n: { language: 'en' },
  }),
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  I18nextProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: null, mode: 'signed-out', dataOwnerId: null }),
}));

import {
  __installedPluginLayoutForTests,
  GhostPluginCard,
  LegacyGhostRecoveryNotice,
  MarketPluginCard,
  shouldOpenInstalledDetailAfterMarketSuccess,
} from '../GhostPluginPage';
import {
  __ingestGhostBadgeForTest,
  __resetGhostUnreadForTest,
} from '@/cindy-brain/ghostUnreadStore';
import { toGhostPluginListItem, type GhostPluginListItem } from '../lib/ghostPluginViewModel';
import {
  __resetPluginInstallProgressForTest,
  beginPluginInstallProgress,
  failPluginInstallProgress,
} from '../lib/pluginInstallProgress';
import type { PluginMarketItem } from '../../../../shared/pluginMarket';
import { PluginPublisherBadge, PluginPublisherDescription } from '../PluginPublisherBadge';

const {
  InstalledPluginDisclosure,
  InstalledPluginOverflow,
  MAX_COLLAPSED_INSTALLED_PLUGIN_PREVIEWS,
  MAX_VISIBLE_INSTALLED_PLUGINS,
  visibleInstalledPluginItems,
} = __installedPluginLayoutForTests;

describe('shouldOpenInstalledDetailAfterMarketSuccess', () => {
  it('opens the installed detail after a first-time market install', () => {
    expect(shouldOpenInstalledDetailAfterMarketSuccess(false)).toBe(true);
  });

  it('stays on the current page after an update or replacement', () => {
    expect(shouldOpenInstalledDetailAfterMarketSuccess(true)).toBe(false);
  });
});

const commandPlugin: GhostPluginListItem = {
  id: 'filo-google',
  ghostId: 'filo-google',
  name: 'Filo Google',
  description: 'Google services',
  version: '1.0.0',
  enabled: true,
  canUse: true,
  approvalState: 'approved',
  builtin: false,
  tabPanel: false,
  hasMainView: false,
  mainViewTitle: null,
  oauthAuthorizationExpired: false,
};

it('renders older Host facts in the standard card without invented version, updates or local actions', () => {
  const manage = vi.fn();
  const item = { id: 'remote-notes', name: 'Remote notes', description: 'Saved on the selected computer', enabled: false,
    iconDataUrl: 'data:image/png;base64,aWNvbg==' };
  const { container } = render(<GhostPluginCard item={item} readOnly showLocalUnread={false} onManage={manage} onPrimary={vi.fn()} />);
  expect(container.querySelector('img')?.getAttribute('src')).toBe(item.iconDataUrl);
  expect(screen.getByText('settings.ghosts.detail.disabledLabel')).toBeTruthy();
  expect(screen.queryByText('settings.ghosts.page.upToDate')).toBeNull();
  expect(screen.queryByText('settings.ghosts.page.manageAction')).toBeNull();
  expect(container.textContent).not.toContain('undefined');
  fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.market.details' }));
  expect(manage).toHaveBeenCalledTimes(1);
});

const panelPlugin: GhostPluginListItem = {
  ...commandPlugin,
  id: 'signoff-board',
  name: 'Signoff Board',
  tabPanel: true,
};

const toolPlugin: GhostPluginListItem = {
  ...commandPlugin,
  id: 'pure-tool',
  name: 'Pure Tool',
  canUse: false,
};


const mainViewPlugin: GhostPluginListItem = {
  ...panelPlugin,
  id: 'workspace',
  name: 'Workspace',
  hasMainView: true,
  mainViewTitle: 'Workspace',
};

const unreadDot = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('span[aria-hidden][class*="--card-status-"]');

const marketPlugin: PluginMarketItem = {
  pluginId: 'release-google-calendar',
  ghostId: 'google-calendar',
  name: 'Google Calendar',
  description: 'Connect Google Calendar',
  author: 'Cindy',
  publisherKind: 'official',
  scope: 'public',
  organizationId: null,
  defaultInstall: false,
  releaseId: 'release-1',
  version: '1.3.11',
  publishedAt: '2026-07-25T00:00:00.000Z',
  icon: null,
  installState: 'not-installed',
  enabled: null,
  sourceType: 'server',
  sourceMarketName: null,
};

describe('GhostPluginCard', () => {
  afterEach(() => __resetGhostUnreadForTest());

  it('distinguishes managed engine-only plugins from team plugins with model tools', () => {
    const manifest = {
      schemaVersion: 3 as const, id: 'fixture-engine', name: 'BYOK engine', version: '1.0.2', entry: 'main.js',
      kind: 'chip' as const, harnesses: [{ id: 'engine', name: 'Engine', protocol: 'acp' as const, entry: 'engine.cjs',
        byokModelRelay: { protocol: 'anthropic-messages' as const } }],
    };
    const ghost = { manifest, dir: 'fixture-engine', namespace: 'acme', namespaceState: 'confirmed' as const,
      enabled: true, approval: { state: 'approved' as const, revision: 'fixture' } };
    const card = (item: GhostPluginListItem) => <GhostPluginCard item={item} onPrimary={vi.fn()} onManage={vi.fn()} />;
    const view = render(card(toGhostPluginListItem({ ...ghost, byokManagedBy: [] })));
    expect(screen.getByText('newChat.pluginEngines.byokEnterpriseManaged').closest('.sr-only')).toBeNull();
    expect(screen.queryByText('settings.ghosts.page.origin.organization')).toBeNull();

    view.rerender(card(toGhostPluginListItem({ ...ghost, manifest: { ...manifest,
      tools: [{ name: 'lookup', description: 'Look up a record.' }],
    } })));
    expect(screen.queryByText('newChat.pluginEngines.byokEnterpriseManaged')).toBeNull();
    expect(screen.getByText('settings.ghosts.page.origin.organization')).toBeTruthy();
  });

  it('opens plugin details from the whole card for a command plugin', () => {
    const onPrimary = vi.fn();
    const onManage = vi.fn();
    render(<GhostPluginCard item={commandPlugin} onPrimary={onPrimary} onManage={onManage} />);

    fireEvent.click(screen.getByRole('button', { name: 'Filo Google' }));
    expect(onManage).toHaveBeenCalledTimes(1);
    expect(onPrimary).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'settings.ghosts.page.chatAria' })).toBeTruthy();
  });

  it('keeps the conversation pill as the command plugin primary action', () => {
    const onPrimary = vi.fn();
    const onManage = vi.fn();
    render(<GhostPluginCard item={commandPlugin} onPrimary={onPrimary} onManage={onManage} />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.page.chatAria' }));
    expect(onPrimary).toHaveBeenCalledTimes(1);
    expect(onManage).not.toHaveBeenCalled();
  });

  it.each(['Enter', ' '] as const)(
    'opens plugin details when the card itself is activated with %s',
    (key) => {
      const onPrimary = vi.fn();
      const onManage = vi.fn();
      render(<GhostPluginCard item={commandPlugin} onPrimary={onPrimary} onManage={onManage} />);

      fireEvent.keyDown(screen.getByRole('button', { name: 'Filo Google' }), { key });
      expect(onManage).toHaveBeenCalledTimes(1);
      expect(onPrimary).not.toHaveBeenCalled();
    },
  );

  it.each(['Enter', ' '] as const)(
    'does not treat a nested pill %s as a card activation',
    (key) => {
      const onPrimary = vi.fn();
      const onManage = vi.fn();
      render(<GhostPluginCard item={commandPlugin} onPrimary={onPrimary} onManage={onManage} />);

      fireEvent.keyDown(screen.getByRole('button', { name: 'settings.ghosts.page.chatAria' }), {
        key,
      });
      expect(onManage).not.toHaveBeenCalled();
    },
  );

  it('labels the primary button 使用 for a tab-panel plugin', () => {
    const onPrimary = vi.fn();
    const onManage = vi.fn();
    render(<GhostPluginCard item={panelPlugin} onPrimary={onPrimary} onManage={onManage} />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.page.useAria' }));
    expect(onPrimary).toHaveBeenCalledTimes(1);
    expect(onManage).not.toHaveBeenCalled();
  });

  it('opens plugin details from the whole card for a tab-panel plugin', () => {
    const onPrimary = vi.fn();
    const onManage = vi.fn();
    render(<GhostPluginCard item={panelPlugin} onPrimary={onPrimary} onManage={onManage} />);

    fireEvent.click(screen.getByRole('button', { name: 'Signoff Board' }));
    expect(onManage).toHaveBeenCalledTimes(1);
    expect(onPrimary).not.toHaveBeenCalled();
  });

  it('keeps the tab-panel action when the plugin also declares main-view', () => {
    const onPrimary = vi.fn();
    render(<GhostPluginCard item={mainViewPlugin} onPrimary={onPrimary} onManage={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.page.useAria' }));
    expect(onPrimary).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'settings.ghosts.page.openAria' })).toBeNull();
  });

  it('does not add a primary action for a main-view-only tool plugin', () => {
    render(
      <GhostPluginCard
        item={{
          ...toolPlugin,
          hasMainView: true,
          mainViewTitle: 'Workspace',
        }}
        onPrimary={vi.fn()}
        onManage={vi.fn()}
      />,
    );

    expect(screen.queryByText('settings.ghosts.page.agentInvoked')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.page.openAria' })).toBeNull();
  });

  it('routes the manage icon to detail without firing the primary action', () => {
    const onPrimary = vi.fn();
    const onManage = vi.fn();
    render(<GhostPluginCard item={commandPlugin} onPrimary={onPrimary} onManage={onManage} />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.page.manageAria' }));
    expect(onManage).toHaveBeenCalledTimes(1);
    expect(onPrimary).not.toHaveBeenCalled();
  });

  it('shows the update pill and keeps it from triggering the card action', () => {
    const onPrimary = vi.fn();
    const onManage = vi.fn();
    const onUpdate = vi.fn();
    render(
      <GhostPluginCard
        item={commandPlugin}
        updateVersion="1.1.0"
        onPrimary={onPrimary}
        onManage={onManage}
        onUpdate={onUpdate}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.page.updateAria' }));
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onPrimary).not.toHaveBeenCalled();
    expect(onManage).not.toHaveBeenCalled();
    expect(screen.queryByText(/upToDate/)).toBeNull();
  });

  it.each([
    [{}, 'settings.ghosts.page.oauthReconnectSuggested'],
    [{ sourcePluginName: 'Jira' }, 'settings.ghosts.page.oauthReconnectSuggestedInSource'],
  ])('suggests reconnecting for %o while the plugin stays usable', (oauthReauthorizationSuggested, text) => {
    const onPrimary = vi.fn();
    const { rerender } = render(<GhostPluginCard item={{ ...commandPlugin, oauthReauthorizationSuggested }} onPrimary={onPrimary} onManage={vi.fn()} />);
    expect(screen.getByText(text)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.page.chatAria' }));
    expect(onPrimary).toHaveBeenCalledOnce();
    rerender(<GhostPluginCard item={commandPlugin} onPrimary={onPrimary} onManage={vi.fn()} />);
    expect(screen.queryByText(text)).toBeNull();
  });

  it('shows where a remote account may need to be reconnected', () => {
    const { rerender } = render(<GhostPluginCard item={commandPlugin} accountNotice="Reconnect on Study Mac" onPrimary={vi.fn()} onManage={vi.fn()} />);
    expect(screen.getByText('Reconnect on Study Mac')).toBeTruthy();
    rerender(<GhostPluginCard item={commandPlugin} onPrimary={vi.fn()} onManage={vi.fn()} />);
    expect(screen.queryByText('Reconnect on Study Mac')).toBeNull();
  });

  it('keeps the expired OAuth status and unread dot on the same row with a reconnect entry', () => {
    const onManage = vi.fn();
    const onPrimary = vi.fn();
    __ingestGhostBadgeForTest(commandPlugin.id, { unread: true, at: 1 });
    const { container } = render(
      <GhostPluginCard
        item={{ ...commandPlugin, oauthAuthorizationExpired: true }}
        onPrimary={onPrimary}
        onManage={onManage}
      />,
    );

    expect(screen.getByText('settings.ghosts.page.oauthAuthorizationExpired')).toBeTruthy();
    expect(unreadDot(container)).toBeTruthy();
    expect(screen.queryByText(/upToDate/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'newChat.pluginSetup.account.reconnect' }));
    expect(onManage).toHaveBeenCalledOnce();
    expect(onPrimary).not.toHaveBeenCalled();
  });

  it.each([
    { approvalState: 'invalid', enabled: false },
    { approvalState: 'legacy-unapproved', enabled: true },
  ] as const)('offers installation recovery for $approvalState', (approval) => {
    const onManage = vi.fn();
    const onReapprove = vi.fn();
    render(
      <GhostPluginCard
        item={{ ...commandPlugin, ...approval }}
        onManage={onManage}
        onPrimary={vi.fn()}
        onReapprove={onReapprove}
        updateVersion="1.1.0"
        onUpdate={vi.fn()}
      />,
    );

    expect(screen.getByText('settings.ghosts.reapproval.badge')).toBeTruthy();
    expect(screen.queryByText(/disabledTag|manageAction|chatAction|confirmUpdate/)).toBeNull();
    const action = screen.getByRole('button', { name: 'settings.ghosts.reapproval.actionAria:Filo Google' });
    expect(action.textContent).toBe('settings.ghosts.reapproval.action');
    fireEvent.click(action);
    expect(onReapprove).toHaveBeenCalledOnce();
    expect(onManage).not.toHaveBeenCalled();
  });

  it('shows the installation recovery status for a built-in plugin without a reinstall action', () => {
    render(
      <GhostPluginCard
        item={{ ...commandPlugin, builtin: true, approvalState: 'invalid', enabled: false }}
        onManage={vi.fn()}
        onPrimary={vi.fn()}
        onReapprove={vi.fn()}
      />,
    );

    expect(screen.getByText('settings.ghosts.reapproval.badge')).toBeTruthy();
    expect(screen.queryByText(/reapproval\.action|disabledTag/)).toBeNull();
  });

  it('shows both installation recovery and expired authorization in row metadata while keeping reinstall', () => {
    const onReapprove = vi.fn();
    render(
      <GhostPluginCard
        item={{ ...commandPlugin, approvalState: 'invalid', enabled: false, oauthAuthorizationExpired: true }}
        onManage={vi.fn()}
        onPrimary={vi.fn()}
        onReapprove={onReapprove}
      />,
    );

    const row = screen.getByRole('button', { name: 'Filo Google' });
    const metadata = document.getElementById(row.getAttribute('aria-describedby')!);
    expect(metadata?.textContent).toMatch(
      /settings\.ghosts\.reapproval\.badge\s*·\s*settings\.ghosts\.page\.oauthAuthorizationExpired/,
    );
    const reinstall = screen.getByRole('button', { name: 'settings.ghosts.reapproval.actionAria:Filo Google' });
    expect(reinstall.textContent).toBe('settings.ghosts.reapproval.action');
    fireEvent.click(reinstall);
    expect(onReapprove).toHaveBeenCalledOnce();
  });

  it('blocks the update pill while a market operation is running', () => {
    render(
      <GhostPluginCard
        item={commandPlugin}
        updateVersion="1.1.0"
        updateBusy
        onPrimary={vi.fn()}
        onManage={vi.fn()}
        onUpdate={vi.fn()}
      />,
    );

    expect(
      (
        screen.getByRole('button', {
          name: 'settings.ghosts.page.updateAria',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it('keeps the update label accessible while the shared button shows loading feedback', () => {
    render(
      <GhostPluginCard
        item={commandPlugin}
        updateVersion="1.1.0"
        updateBusy
        updatePending
        onPrimary={vi.fn()}
        onManage={vi.fn()}
        onUpdate={vi.fn()}
      />,
    );

    const update = screen.getByRole('button', {
      name: 'settings.ghosts.page.updateAria',
    });
    expect(update.getAttribute('aria-busy')).toBe('true');
    expect(update.querySelector('.animate-spinner')).toBeTruthy();
    expect(update.querySelector('.opacity-0')?.textContent).toBe('settings.ghosts.installConsent.confirmUpdate');
    expect(update.getAttribute('title')).toBe(update.getAttribute('aria-label'));
    expect((update as HTMLButtonElement).disabled).toBe(true);
  });

  it('swaps the update pill for the progress ring while updating and offers a retry after failure', () => {
    __resetPluginInstallProgressForTest();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      pluginMarket: { onInstallProgress: () => () => undefined },
    };
    const onUpdate = vi.fn();
    render(
      <GhostPluginCard
        item={commandPlugin}
        marketItem={marketPlugin}
        updateVersion="1.1.0"
        onPrimary={vi.fn()}
        onManage={vi.fn()}
        onUpdate={onUpdate}
      />,
    );

    act(() => beginPluginInstallProgress(marketPlugin.pluginId));
    expect(screen.getByRole('progressbar').textContent).toBe('downloadProgress.phase.preparing');
    expect(screen.queryByRole('button', { name: 'settings.ghosts.page.updateAria' })).toBeNull();

    act(() => failPluginInstallProgress(marketPlugin.pluginId, 'Download timed out'));
    const ring = screen.getByRole('progressbar');
    expect(ring.textContent).toBe('settings.ghosts.updateAll.statusFailed');
    expect(ring.querySelector('[title]')?.getAttribute('title')).toBe('Download timed out');
    expect(ring.getAttribute('aria-valuetext')).toContain('Download timed out');
    const retry = screen.getByRole('button', { name: 'settings.ghosts.page.updateAria' });
    expect(retry.textContent).toBe('');
    fireEvent.click(retry);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    act(() => __resetPluginInstallProgressForTest());
  });

  it('sends a tool-only plugin to manage without an agent-invoked label or primary button', () => {
    const onPrimary = vi.fn();
    const onManage = vi.fn();
    const { container } = render(<GhostPluginCard item={toolPlugin} onPrimary={onPrimary} onManage={onManage} />);

    expect(screen.queryByText('settings.ghosts.page.agentInvoked')).toBeNull();
    expect(screen.queryByRole('button', { name: /chatAria|useAria/ })).toBeNull();
    expect(container.querySelector('.plugin-installed-name-group')?.className).not.toContain('flex-wrap');
    expect(container.querySelector('.plugin-installed-row-badges')?.className).toContain('shrink-0');
    fireEvent.click(screen.getByRole('button', { name: 'Pure Tool' }));
    expect(onManage).toHaveBeenCalledTimes(1);
    expect(onPrimary).not.toHaveBeenCalled();
  });

  it('opens details from empty space in the right action rail', () => {
    const onPrimary = vi.fn();
    const onManage = vi.fn();
    render(<GhostPluginCard item={commandPlugin} onPrimary={onPrimary} onManage={onManage} />);

    const manage = screen.getByRole('button', { name: 'settings.ghosts.page.manageAria' });
    fireEvent.click(manage.parentElement as HTMLElement);
    expect(onManage).toHaveBeenCalledTimes(1);
    expect(onPrimary).not.toHaveBeenCalled();
  });

  it('shows the disabled status and keeps row activation opening management', () => {
    const onPrimary = vi.fn();
    const onManage = vi.fn();
    render(
      <GhostPluginCard
        item={{ ...commandPlugin, enabled: false }}
        effectiveEnabled={false}
        onPrimary={onPrimary}
        onManage={onManage}
      />,
    );

    expect(screen.queryByRole('switch')).toBeNull();
    const row = screen.getByRole('button', { name: 'Filo Google' });
    expect(row.classList.contains('opacity-60')).toBe(false);
    expect(screen.getByText('Filo Google').classList.contains('text-[var(--text-secondary)]')).toBe(true);
    fireEvent.click(row);
    expect(onManage).toHaveBeenCalledTimes(1);
    expect(onPrimary).not.toHaveBeenCalled();
    expect(screen.getByText('settings.ghosts.disabledTag')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'settings.ghosts.page.manageAria' })).toBeTruthy();
  });

  it('routes projected icon failures to market recovery', () => {
    const onIconLoadError = vi.fn();
    const projected = {
      ...commandPlugin,
      iconDataUrl: 'https://plugins.example.invalid/icon.png?signature=current',
    };
    const { container } = render(
      <GhostPluginCard
        item={projected}
        onPrimary={vi.fn()}
        onManage={vi.fn()}
        onIconLoadError={onIconLoadError}
      />,
    );

    fireEvent.error(container.querySelector('img') as HTMLImageElement);
    expect(onIconLoadError).toHaveBeenCalledTimes(1);
  });

  it('renders a functional media symbol when the plugin package has no icon', () => {
    const { container } = render(
      <GhostPluginCard
        item={{ ...commandPlugin, id: 'lizi-mivo', name: 'Lizi Mivo' }}
        onPrimary={vi.fn()}
        onManage={vi.fn()}
      />,
    );

    expect(container.querySelector('.lucide-image')).toBeTruthy();
    expect(screen.queryByText('M')).toBeNull();
  });

  it('clears the retained local icon when an installed plugin updates to a version without an icon', () => {
    const localDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwcHD4DwADRAHA6ce2AgAAAABJRU5ErkJggg==';
    const { container, rerender } = render(
      <GhostPluginCard
        item={{
          ...commandPlugin,
          id: 'e2e-icon-removal',
          name: 'E2E 图标移除验收',
          version: '1.0.0',
          iconDataUrl: localDataUrl,
          localIconDataUrl: localDataUrl,
        }}
        onPrimary={vi.fn()}
        onManage={vi.fn()}
      />,
    );
    expect(container.querySelector('img')?.getAttribute('src')).toBe(localDataUrl);

    rerender(
      <GhostPluginCard
        item={{
          ...commandPlugin,
          id: 'e2e-icon-removal',
          name: 'E2E 图标移除验收',
          version: '1.1.0',
        }}
        onPrimary={vi.fn()}
        onManage={vi.fn()}
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
  });

  it('renders the Mermaid fallback symbol on the theme elevated surface', () => {
    const { container } = render(
      <GhostPluginCard
        item={{ ...commandPlugin, id: 'cindy-mermaid', name: 'Cindy Mermaid' }}
        onPrimary={vi.fn()}
        onManage={vi.fn()}
      />,
    );

    const fallbackIcon = container.querySelector('.lucide-workflow');
    expect(fallbackIcon).toBeTruthy();
    expect(fallbackIcon?.parentElement?.className).toContain('var(--surface-elevated)');
  });

  it('无未读时不画点,描述位仍是静态描述', () => {
    const { container } = render(
      <GhostPluginCard item={commandPlugin} onPrimary={vi.fn()} onManage={vi.fn()} />,
    );
    expect(unreadDot(container)).toBeNull();
    expect(screen.getByText('Google services')).toBeTruthy();
  });

  it('有未读时:绿点 + 摘要顶替静态描述', () => {
    __ingestGhostBadgeForTest('filo-google', { unread: true, summary: '2 封新邮件', at: 1 });
    const { container } = render(
      <GhostPluginCard item={commandPlugin} onPrimary={vi.fn()} onManage={vi.fn()} />,
    );
    const dot = unreadDot(container);
    expect(dot).toBeTruthy();
    expect(dot?.className).toContain('var(--card-status-done)');
    expect(screen.getByText('2 封新邮件')).toBeTruthy();
    expect(screen.queryByText('Google services')).toBeNull();
  });

  it('keeps a remote card with the same id independent of local unread content', () => {
    __ingestGhostBadgeForTest('filo-google', { unread: true, summary: 'local private summary', at: 1 });
    const { container } = render(
      <GhostPluginCard item={commandPlugin} showLocalUnread={false} onPrimary={vi.fn()} onManage={vi.fn()} />,
    );
    expect(unreadDot(container)).toBeNull();
    expect(screen.queryByText('local private summary')).toBeNull();
    expect(screen.getByText('Google services')).toBeTruthy();
  });

  it('有未读但插件没给摘要:只点亮,静态描述保留(不留空白)', () => {
    __ingestGhostBadgeForTest('filo-google', { unread: true, at: 1 });
    const { container } = render(
      <GhostPluginCard item={commandPlugin} onPrimary={vi.fn()} onManage={vi.fn()} />,
    );
    expect(unreadDot(container)).toBeTruthy();
    expect(screen.getByText('Google services')).toBeTruthy();
  });

  it('未读只认本插件的 id:别的插件亮着不影响本卡', () => {
    __ingestGhostBadgeForTest('signoff-board', { unread: true, summary: '别人的', at: 1 });
    const { container } = render(
      <GhostPluginCard item={commandPlugin} onPrimary={vi.fn()} onManage={vi.fn()} />,
    );
    expect(unreadDot(container)).toBeNull();
    expect(screen.getByText('Google services')).toBeTruthy();
  });
});

describe('MarketPluginCard', () => {
  it('loads a recommendation thumbnail when its face becomes visible', () => {
    const notify = new Map<Element, () => void>();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe(target: Element) {
        notify.set(target, () => this.callback([{ isIntersecting: !target.closest('[hidden]') }]));
      }
      disconnect() {}
    });
    try {
      const items = ['first', 'second'].map((id, index) => ({
        ...marketPlugin, ghostId: id, pluginId: id,
        icon: { mimeType: 'image/png', sizeBytes: 100, sha256: String(index).repeat(64),
          url: `https://example.test/${id}.png`, thumbnailUrl: `https://example.test/${id}-small.png`,
          expiresAt: '2099-01-01T00:00:00Z' },
      }));
      const card = (item: PluginMarketItem) => <MarketPluginCard compact item={item} recommendationDeck={{ items }}
        busy={false} onSelect={vi.fn()} onIconLoadError={vi.fn()} />;
      const { container, rerender } = render(card(items[0]!));
      const visibleImage = () => container.querySelector<HTMLImageElement>('[data-recommendation-layer="current"] img');
      act(() => notify.forEach(report => report()));
      expect(visibleImage()?.src).toBe(items[0]!.icon.thumbnailUrl);
      expect(container.querySelector('[hidden] img')).toBeNull();
      rerender(card(items[1]!));
      act(() => notify.forEach(report => report()));
      expect(visibleImage()?.src).toBe(items[1]!.icon.thumbnailUrl);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['public', 'official', 'settings.ghosts.market.publisherKind.official'],
    ['public', 'personal', 'settings.ghosts.market.publisherKind.community'],
    ['organization', undefined, 'settings.ghosts.page.origin.organization'],
    ['custom', undefined, 'settings.ghosts.page.origin.custom'],
    ['local', undefined, 'settings.ghosts.page.origin.local'],
  ] as const)('keeps the %s/%s source badge without a hover tooltip', (origin, kind, label) => {
    vi.useFakeTimers();
    try {
      render(<PluginPublisherBadge origin={origin} kind={kind} />);
      const badge = screen.getByText(label);
      expect(badge.closest('[title]')).toBeNull();
      fireEvent.pointerMove(badge, { pointerType: 'mouse' });
      act(() => vi.advanceTimersByTime(600));
      expect(screen.queryByRole('tooltip')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])('opens detail from downloads with compact=%s and keeps installation separate', compact => {
    const onSelect = vi.fn();
    const onInstall = vi.fn();
    render(<MarketPluginCard compact={compact}
      item={{ ...marketPlugin, downloadStatistics: { requestCount: '12480' } }}
      busy={false} onSelect={onSelect} onInstall={onInstall} onIconLoadError={vi.fn()} />);
    fireEvent.click(screen.getByRole('group'));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onInstall).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.page.installAria' }));
    expect(onInstall).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('keeps busy recommendation downloads from opening detail', () => {
    const onSelect = vi.fn();
    render(<MarketPluginCard compact item={{ ...marketPlugin, downloadStatistics: { requestCount: '12480' } }}
      busy onSelect={onSelect} onInstall={vi.fn()} onIconLoadError={vi.fn()} />);
    fireEvent.click(screen.getByRole('group'));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('shows identity and exact download counts on recommendations without publishing community names', () => {
    const { rerender } = render(<MarketPluginCard compact
      item={{ ...marketPlugin, downloadStatistics: { requestCount: '9007199254740993' } }}
      busy={false} onSelect={vi.fn()} onIconLoadError={vi.fn()} />);
    expect(screen.getByText('settings.ghosts.market.publisherKind.official')).toBeTruthy();
    expect(screen.getByRole('group', { name: '9,007,199,254,740,993 settings.ghosts.usage.downloadsValue' }).textContent).toBe('9007199254.7M');
    rerender(<MarketPluginCard compact item={{ ...marketPlugin, publisherKind: 'personal', author: 'Private contributor' }}
      busy={false} onSelect={vi.fn()} onIconLoadError={vi.fn()} />);
    expect(screen.getByText('settings.ghosts.market.publisherKind.community')).toBeTruthy();
    expect(screen.queryByText(/Private contributor/)).toBeNull();
    expect(screen.queryByRole('group', { name: /settings.ghosts.usage.downloadsValue/ })).toBeNull();
  });

  it.each([
    [{ sourceType: 'server', scope: 'organization' }, 'settings.ghosts.page.origin.organization'],
    [{ sourceType: 'git-market' }, 'settings.ghosts.page.origin.custom'],
    [{ sourceType: 'local-market' }, 'settings.ghosts.page.origin.custom'],
  ] as const)('prioritizes actual source over an official publisher field: %j', (source, label) => {
    render(<MarketPluginCard item={{ ...marketPlugin, ...source }} busy={false}
      onSelect={vi.fn()} onIconLoadError={vi.fn()} />);
    expect(screen.getAllByText(label).length).toBeGreaterThan(1);
    expect(screen.queryByText('settings.ghosts.market.publisherKind.official')).toBeNull();
  });

  it('shows a marketplace plugin added by the organization as team shared next to its publisher', () => {
    const { rerender } = render(<MarketPluginCard item={{ ...marketPlugin, organizationAdopted: true }} busy={false}
      onSelect={vi.fn()} onIconLoadError={vi.fn()} />);
    expect(screen.getByText('settings.ghosts.market.publisherKind.official')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.page.origin.organization')).toBeTruthy();
    rerender(<MarketPluginCard item={marketPlugin} busy={false} onSelect={vi.fn()} onIconLoadError={vi.fn()} />);
    expect(screen.getByText('settings.ghosts.market.publisherKind.official')).toBeTruthy();
    expect(screen.queryByText('settings.ghosts.page.origin.organization')).toBeNull();
    rerender(<MarketPluginCard item={{ ...marketPlugin, sourceType: 'git-market', organizationAdopted: true }} busy={false}
      onSelect={vi.fn()} onIconLoadError={vi.fn()} />);
    expect(screen.queryByText('settings.ghosts.page.origin.organization')).toBeNull();
  });

  it('keeps the team shared mark on an installed marketplace plugin and explains it in the details', () => {
    const installed = { ...commandPlugin, origin: 'public' as const, publisherKind: 'official' as const };
    const { rerender } = render(<GhostPluginCard item={{ ...installed, organizationAdopted: true }} onPrimary={vi.fn()} onManage={vi.fn()} />);
    expect(screen.getByText('settings.ghosts.market.publisherKind.official')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.page.origin.organization')).toBeTruthy();
    rerender(<GhostPluginCard item={installed} onPrimary={vi.fn()} onManage={vi.fn()} />);
    expect(screen.queryByText('settings.ghosts.page.origin.organization')).toBeNull();
    rerender(<PluginPublisherDescription origin="public" kind="official" organizationAdopted />);
    expect(screen.getByText('settings.ghosts.market.publisherDescription.official')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.market.publisherDescription.team')).toBeTruthy();
    rerender(<PluginPublisherDescription origin="public" kind="personal" hidePublisher organizationAdopted />);
    expect(screen.queryByText('settings.ghosts.market.publisherDescription.community')).toBeNull();
    expect(screen.getByText('settings.ghosts.market.publisherDescription.team')).toBeTruthy();
    rerender(<PluginPublisherDescription origin="organization" organizationAdopted />);
    expect(screen.getAllByText('settings.ghosts.market.publisherDescription.team')).toHaveLength(1);
  });

  it('does not guess a public identity from author text when provenance is missing', () => {
    render(<MarketPluginCard item={{ ...marketPlugin, publisherKind: undefined }} busy={false}
      onSelect={vi.fn()} onIconLoadError={vi.fn()} />);
    expect(screen.queryByText('settings.ghosts.market.publisherKind.official')).toBeNull();
    expect(screen.queryByText('settings.ghosts.market.publisherKind.community')).toBeNull();
    expect(screen.queryByText('Cindy')).toBeNull();
  });

  it('uses an icon-only details action in the card-level right action rail', () => {
    render(
      <MarketPluginCard
        item={marketPlugin}
        busy={false}
        onSelect={vi.fn()}
        onInstall={vi.fn()}
        onIconLoadError={vi.fn()}
      />,
    );

    const details = screen.getByRole('button', {
      name: 'settings.ghosts.market.detailsAria:Google Calendar',
    });
    expect(details.textContent).toBe('');
    expect(details.closest('article')).toBe(screen.getByRole('button', { name: 'Google Calendar' }).closest('article'));
    expect(screen.queryByText('settings.ghosts.market.details')).toBeNull();
    expect(screen.getByRole('button', { name: 'Google Calendar' }).tagName).toBe('BUTTON');
    expect(
      screen
        .getByRole('button', { name: 'Google Calendar' })
        .closest('article')
        ?.hasAttribute('role'),
    ).toBe(false);
  });

  it('exposes both details and install actions for a not-installed plugin', () => {
    const onSelect = vi.fn();
    const onInstall = vi.fn();
    render(
      <MarketPluginCard
        item={marketPlugin}
        busy={false}
        onSelect={onSelect}
        onInstall={onInstall}
        onIconLoadError={vi.fn()}
      />,
    );

    const details = screen.getByRole('button', {
      name: 'settings.ghosts.market.detailsAria:Google Calendar',
    });
    const install = screen.getByRole('button', { name: 'settings.ghosts.page.installAria' });
    expect(details.closest('article')).toBe(install.closest('article'));

    fireEvent.click(details);
    expect(onSelect).toHaveBeenCalledTimes(1);

    fireEvent.click(install);
    expect(onInstall).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it.each(['installed', 'update-available'] as const)('shows a plain installed status for %s market rows', installState => {
    const onSelect = vi.fn();
    render(<MarketPluginCard item={{ ...marketPlugin, installState }} busy={false}
      onSelect={onSelect} onInstall={vi.fn()} onIconLoadError={vi.fn()} />);

    const row = screen.getByRole('button', { name: 'Google Calendar' });
    const status = screen.getByText('settings.ghosts.page.installedSection');
    expect(status.tagName).toBe('SPAN');
    expect(row.getAttribute('aria-describedby')?.split(' ')).toContain(status.id);
    expect(screen.getAllByRole('button')).toEqual([row]);
    fireEvent.click(status);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('gives each icon-only market action a plugin-specific accessible name', () => {
    render(
      <>
        <MarketPluginCard
          item={marketPlugin}
          busy={false}
          onSelect={vi.fn()}
          onIconLoadError={vi.fn()}
        />
        <MarketPluginCard
          item={{
            ...marketPlugin,
            pluginId: 'release-github',
            ghostId: 'github',
            name: 'GitHub',
            installState: 'conflict',
          }}
          busy={false}
          onSelect={vi.fn()}
          onIconLoadError={vi.fn()}
        />
      </>,
    );

    expect(
      screen.getByRole('button', {
        name: 'settings.ghosts.market.detailsAria:Google Calendar',
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', {
        name: 'settings.ghosts.market.detailsAria:GitHub',
      }),
    ).toBeTruthy();
  });

  it.each([false, true])('shows one public source, author and downloads on each market card (compact=%s)', (compact) => {
    const { container } = render(
      <MarketPluginCard
        compact={compact}
        item={{ ...marketPlugin, downloadStatistics: { requestCount: '12480' } }}
        busy={false}
        onSelect={vi.fn()}
        onIconLoadError={vi.fn()}
      />,
    );
    expect(screen.getByText('settings.ghosts.market.publisherKind.official')).toBeTruthy();
    expect(screen.queryByText('settings.ghosts.page.origin.public')).toBeNull();
    expect(screen.getByText('Cindy')).toBeTruthy();
    expect(screen.getByRole('group', { name: /settings.ghosts.usage.downloadsValue/ }).textContent).toContain('12.4k');
    expect(screen.queryByText('v1.3.11')).toBeNull();
    expect(screen.queryByText('google-calendar')).toBeNull();
    expect(container.querySelector('button button')).toBeNull();
  });

  it('keeps the original sort metric or search downloads without adding weekly calls', () => {
    const usageStatistics = { usageCountLast7Days: '1113', asOf: '2026-12-25T08:30:00.000Z' };
    const item = { ...marketPlugin, usageStatistics, downloadStatistics: { requestCount: '12480' },
      sortValue: '2026-11-20T02:41:00.000Z' };
    const props = { busy: false, onSelect: vi.fn(), onIconLoadError: vi.fn() };
    const metric = { kind: 'date', label: 'Updated' } as const;
    const view = render(<MarketPluginCard {...props} item={item} metric={metric} />);
    const weekly = () => screen.queryByRole('group', { name: 'settings.ghosts.detail.heroWeeklyUsage 1,113' });
    expect(screen.getByRole('group', { name: /Updated/ })).toBeTruthy();
    expect(weekly()).toBeNull();
    expect(screen.queryByText('1.1k')).toBeNull();
    view.rerender(<MarketPluginCard {...props} item={item} />);
    expect(screen.getByText('12.4k')).toBeTruthy();
    expect(weekly()).toBeNull();
    expect(screen.queryByText('1.1k')).toBeNull();
    view.rerender(<MarketPluginCard {...props} item={{ ...item, sortValue: 1113 }}
      metric={{ kind: 'count', label: '最近热门' }} />);
    expect(screen.getByRole('group', { name: '最近热门 1,113' }).textContent).toBe('1.1k');
    expect(screen.getAllByText('1.1k')).toHaveLength(1);
    view.rerender(<MarketPluginCard {...props} item={{ ...item, scope: 'personal' }} />);
    expect(weekly()).toBeNull();
    view.rerender(<MarketPluginCard {...props} item={marketPlugin} metric={metric} />);
    expect(view.container.textContent).not.toContain('1.1k');
  });

  it('uses server metric labels for sorted rows and hides missing or invalid values', async () => {
    const item = { ...marketPlugin, downloadStatistics: { requestCount: '12480' }, sortValue: 286849 };
    const props = { busy: false, onSelect: vi.fn(), onIconLoadError: vi.fn() };
    const metric = { kind: 'count', label: '近期热度' } as const;
    const view = render(<MarketPluginCard {...props} item={item} metric={metric} />);
    const count = screen.getByRole('group', { name: '近期热度 286,849' });
    expect(count.textContent).toBe('286.8k');
    expect(screen.getByRole('button', { name: item.name }).getAttribute('aria-describedby')).toBeTruthy();
    fireEvent.pointerMove(count, { pointerType: 'mouse' });
    expect((await screen.findByRole('tooltip')).textContent).toBe('近期热度 286,849');

    view.rerender(<MarketPluginCard {...props} item={item} metric={null} />);
    expect(screen.queryByText('286.8k')).toBeNull();
    expect(screen.queryByText('12.4k')).toBeNull();

    view.rerender(<MarketPluginCard {...props} item={{ ...item, sortValue: -1 }} metric={metric} />);
    expect(screen.queryByRole('group', { name: /近期热度/ })).toBeNull();
    expect(screen.queryByText('12.4k')).toBeNull();

    view.rerender(<MarketPluginCard {...props} item={item} />);
    expect(screen.getByText('12.4k')).toBeTruthy();
  });

  it('keeps shared downloads in installed cards alongside exceptional authorization status', () => {
    const { container } = render(<GhostPluginCard
      item={{ ...commandPlugin, oauthAuthorizationExpired: true }}
      author="Cindy"
      sourceLabel="Public"
      marketItem={{ ...marketPlugin, downloadStatistics: { requestCount: '0' } }}
      onPrimary={vi.fn()} onManage={vi.fn()}
    />);
    for (const selector of ['.plugin-installed-wide-metrics', '.plugin-installed-narrow-metrics']) {
      const metrics = container.querySelector<HTMLElement>(selector)!;
      expect(within(metrics).getByRole('group', { name: '0 settings.ghosts.usage.downloadsValue' }).textContent).toBe('0');
    }
    expect(screen.getByText('settings.ghosts.page.oauthAuthorizationExpired')).toBeTruthy();
    expect(screen.queryByText('v1.0.0')).toBeNull();
  });

  it('offers explicit replacement while still blocking actions during busy operations', () => {
    const onInstall = vi.fn();
    const { rerender } = render(
      <MarketPluginCard
        item={{ ...marketPlugin, installState: 'conflict' }}
        busy={false}
        onSelect={vi.fn()}
        onInstall={onInstall}
        onIconLoadError={vi.fn()}
      />,
    );

    const cardBody = screen.getByRole('button', { name: 'Google Calendar' });
    expect((cardBody as HTMLButtonElement).disabled).toBe(false);
    expect(cardBody.className).toContain('cursor-pointer');
    expect(cardBody.className).not.toContain('cursor-wait');
    const replacementDescription = screen.getByText('settings.ghosts.market.replaceDescription');
    expect(replacementDescription.id).toBeTruthy();
    expect(cardBody.getAttribute('aria-describedby')?.split(' ')).toContain(replacementDescription.id);
    const replaceAction = screen.getByRole('button', {
      name: 'settings.ghosts.market.replaceAria:Google Calendar',
    });
    expect((replaceAction as HTMLButtonElement).disabled).toBe(false);
    expect(replaceAction.getAttribute('aria-describedby')).toBe(replacementDescription.id);
    expect(replaceAction.textContent).toBe('settings.ghosts.market.replace');
    fireEvent.click(replaceAction);
    expect(onInstall).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'settings.ghosts.page.installAria' })).toBeNull();
    expect(screen.queryByText(marketPlugin.description ?? '')).toBeNull();

    rerender(
      <MarketPluginCard
        item={marketPlugin}
        busy
        onSelect={vi.fn()}
        onInstall={vi.fn()}
        onIconLoadError={vi.fn()}
      />,
    );

    const busyCardBody = screen.getByRole('button', { name: 'Google Calendar' });
    expect((busyCardBody as HTMLButtonElement).disabled).toBe(true);
    expect(busyCardBody.className).toContain('cursor-wait');
    expect(busyCardBody.className).not.toContain('cursor-not-allowed');
  });

  it('replaces the install label with a spinner while this card is pending', () => {
    render(
      <MarketPluginCard
        item={marketPlugin}
        busy
        pending
        onSelect={vi.fn()}
        onInstall={vi.fn()}
        onIconLoadError={vi.fn()}
      />,
    );

    const install = screen.getByRole('button', {
      name: 'settings.ghosts.page.installAria',
    });
    expect(install.getAttribute('aria-busy')).toBe('true');
    expect(install.querySelector('.animate-spinner')).toBeTruthy();
    expect(install.querySelector('.opacity-0')?.textContent).toBe('settings.ghosts.market.install');
    expect((install as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('installed Plugin disclosure', () => {
  it('shows at most eight installed plugins until the user expands the section', () => {
    const items = Array.from({ length: MAX_VISIBLE_INSTALLED_PLUGINS + 3 }, (_, index) => index);

    expect(visibleInstalledPluginItems(items)).toEqual(
      items.slice(0, MAX_VISIBLE_INSTALLED_PLUGINS),
    );
  });

  it('links the disclosure to its overflow and previews at most three hidden avatars', () => {
    const onToggle = vi.fn();
    const previewItems = Array.from(
      { length: MAX_COLLAPSED_INSTALLED_PLUGIN_PREVIEWS + 2 },
      (_, index) => ({
        ...commandPlugin,
        id: `preview-${index}`,
        name: `Preview ${index}`,
        origin: 'public' as const,
        marketUpdate: null,
      }),
    );
    const { container, rerender } = render(
      <InstalledPluginDisclosure
        expanded={false}
        controlsId="installed-overflow"
        totalCount={11}
        previewItems={previewItems}
        onToggle={onToggle}
      />,
    );

    const collapsedButton = screen.getByRole('button', {
      name: 'settings.ghosts.page.installedExpand',
    });
    expect(collapsedButton.getAttribute('aria-expanded')).toBe('false');
    expect(collapsedButton.getAttribute('aria-controls')).toBe('installed-overflow');
    expect(container.querySelectorAll('.plugin-installed-preview-card')).toHaveLength(
      MAX_COLLAPSED_INSTALLED_PLUGIN_PREVIEWS,
    );
    fireEvent.click(collapsedButton);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <InstalledPluginDisclosure
        expanded
        controlsId="installed-overflow"
        totalCount={11}
        previewItems={previewItems}
        onToggle={onToggle}
      />,
    );
    expect(
      screen
        .getByRole('button', { name: 'settings.ghosts.page.installedCollapse' })
        .getAttribute('aria-expanded'),
    ).toBe('true');
    expect(container.querySelector('.plugin-installed-preview-stack')).toBeNull();
  });

  it('clears the retained preview icon when an installed plugin icon is removed', () => {
    const iconUrl = 'https://plugins.example.invalid/preview-v1.png';
    const item = {
      ...commandPlugin,
      id: 'preview-removal',
      name: 'Preview Removal',
      origin: 'public' as const,
      marketUpdate: null,
      iconDataUrl: iconUrl,
    };
    const { container, rerender } = render(
      <InstalledPluginDisclosure
        expanded={false}
        controlsId="installed-overflow"
        totalCount={4}
        previewItems={[item]}
        onToggle={vi.fn()}
      />,
    );
    const previewImg = container.querySelector('.plugin-installed-preview-card img');
    expect(previewImg?.getAttribute('src')).toBe(iconUrl);
    fireEvent.load(previewImg!);

    rerender(
      <InstalledPluginDisclosure
        expanded={false}
        controlsId="installed-overflow"
        totalCount={4}
        previewItems={[{ ...item, iconDataUrl: undefined }]}
        onToggle={vi.fn()}
      />,
    );
    expect(container.querySelector('.plugin-installed-preview-card img')).toBeNull();
    expect(container.querySelector('.plugin-installed-preview-card svg')).not.toBeNull();
  });

  it('keeps collapsed overflow hidden and inert until expanded', () => {
    const { rerender, container } = render(
      <InstalledPluginOverflow id="installed-overflow" expanded={false}>
        <button type="button">Hidden plugin</button>
      </InstalledPluginOverflow>,
    );

    const collapsedOverflow = container.querySelector('#installed-overflow');
    expect(collapsedOverflow?.getAttribute('aria-hidden')).toBe('true');
    expect(collapsedOverflow?.hasAttribute('inert')).toBe(true);
    expect(collapsedOverflow?.getAttribute('data-expanded')).toBe('false');

    rerender(
      <InstalledPluginOverflow id="installed-overflow" expanded>
        <button type="button">Hidden plugin</button>
      </InstalledPluginOverflow>,
    );
    const expandedOverflow = container.querySelector('#installed-overflow');
    expect(expandedOverflow?.getAttribute('aria-hidden')).toBe('false');
    expect(expandedOverflow?.hasAttribute('inert')).toBe(false);
    expect(expandedOverflow?.getAttribute('data-expanded')).toBe('true');
  });
});

describe('LegacyGhostRecoveryNotice', () => {
  it('shows a retry action for deferred recovery', () => {
    const onRetry = vi.fn();
    render(
      <LegacyGhostRecoveryNotice
        status={{ state: 'deferred', legacyPluginCount: 2, canRetry: true }}
        retrying={false}
        onRetry={onRetry}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.legacyRecovery.retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByText('settings.ghosts.legacyRecovery.partial')).toBeTruthy();
  });

  it('renders nothing for the none state', () => {
    const { container } = render(
      <LegacyGhostRecoveryNotice
        status={{ state: 'none', legacyPluginCount: 0, canRetry: false }}
        retrying={false}
        onRetry={vi.fn()}
      />,
    );

    expect(container.firstChild).toBeNull();
  });

  it('does not offer retry for data claimed by another owner', () => {
    render(
      <LegacyGhostRecoveryNotice
        status={{ state: 'claimed-by-other-owner', legacyPluginCount: 1, canRetry: false }}
        retrying={false}
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText('settings.ghosts.legacyRecovery.claimedByOtherOwner')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('does not offer retry when every legacy plugin has a destination conflict', () => {
    render(
      <LegacyGhostRecoveryNotice
        status={{ state: 'partial', legacyPluginCount: 2, canRetry: false }}
        retrying={false}
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText('settings.ghosts.legacyRecovery.partialBlocked')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
