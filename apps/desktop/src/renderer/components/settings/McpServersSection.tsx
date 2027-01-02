import { Fragment, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Pencil, Plus, Trash2 } from 'lucide-react';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import { mcpEditRequest } from '@/lib/mcpEditRequest';
import {
  authorizeCustomMcpServer,
  deleteCustomMcpServer,
  disconnectCustomMcpServer,
  listCustomMcpServers,
} from '@/lib/customMcpServers';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { SettingsCard, SettingsSection } from '@/components/ui/settings-rows';
import { McpServerDialog } from './McpServerDialog';
import { McpDuplicateNotice } from './McpDuplicateNotice';

import { MCP_TOOL_SCHEMA_INVALID, type CustomMcpConfig } from '@/../shared/customMcp';
import type { CustomMcpServerEntry } from '@/lib/customMcpServers';

type DialogState = { mode: 'create' } | { mode: 'edit'; config: CustomMcpConfig } | null;

function RowIconButton({
  icon,
  label,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
    >
      {icon}
    </button>
  );
}

function Divider() {
  return <div className="border-t" style={{ borderColor: 'var(--settings-theme-card-border)' }} />;
}

export function McpRow({
  config,
  description,
  oauthBusy = false,
  onAuthorize,
  onDisconnect,
  onEdit,
  onDelete,
  actions,
}: {
  config: CustomMcpServerEntry;
  description?: string;
  oauthBusy?: boolean;
  onAuthorize?: () => void;
  onDisconnect?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  actions?: React.ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-3 px-5 py-4">
      <div
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-11 font-semibold uppercase"
        style={{
          backgroundColor: 'var(--surface)',
          border: '1px solid var(--settings-btn-secondary-border)',
          color: 'var(--settings-section-desc)',
        }}
      >
        {config.transport}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span
          className="truncate text-14 font-medium leading-tight"
          style={{ color: 'var(--settings-section-title)' }}
        >
          {config.name}
        </span>
        <span
          className="truncate text-13 leading-tight"
          style={{ color: 'var(--settings-integration-subtitle)' }}
        >
          {config.url}
        </span>
        {description && <span className="text-13 text-[var(--text-secondary)]">{description}</span>}
        {config.oauthState && onAuthorize && (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <span
              className="text-12 leading-tight"
              style={{
                color:
                  config.oauthState === 'connected'
                    ? 'var(--settings-integration-subtitle)'
                    : 'var(--text-tertiary)',
              }}
            >
              {t(
                config.oauthState === 'connected'
                  ? 'settings.mcp.oauthConnected'
                  : config.oauthState === 'needs_relogin'
                    ? 'settings.mcp.oauthNeedsRelogin'
                    : 'settings.mcp.oauthNotAuthorized',
              )}
            </span>
            <Button
              variant="secondary"
              size="sm"
              loading={oauthBusy}
              disabled={oauthBusy}
              data-settings-search-action="Start OAuth sign-in for the selected MCP server"
              onClick={onAuthorize}
            >
              {t(
                config.oauthState === 'available'
                  ? 'settings.mcp.oauthAuthorize'
                  : 'settings.mcp.oauthRelogin',
              )}
            </Button>
            {config.oauthState !== 'available' && onDisconnect && (
              <Button
                variant="secondary"
                size="sm"
                disabled={oauthBusy}
                data-settings-search-action="Disconnect OAuth authorization for the selected MCP server"
                onClick={onDisconnect}
              >
                {t('settings.mcp.oauthDisconnect')}
              </Button>
            )}
          </div>
        )}
        {config.headersUnreadable && (
          <span role="status" className="text-13 text-[var(--text-danger)]">
            {t('settings.mcp.headersUnreadable')}
          </span>
        )}
        {!config.headersUnreadable && config.initializeIssue && (
          <span role="status" className="text-13 text-[var(--text-danger)]">
            {config.initializeIssue.httpStatus && `HTTP ${config.initializeIssue.httpStatus} · `}
            {t(`settings.mcp.initialize.${config.initializeIssue.category}`)}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {onEdit && (
          <RowIconButton icon={<Pencil size={16} />} label={t('settings.mcp.editAria')} onClick={onEdit} />
        )}
        {onDelete && (
          <RowIconButton icon={<Trash2 size={16} />} label={t('settings.mcp.deleteAria')} onClick={onDelete} />
        )}
        {actions}
      </div>
    </div>
  );
}

export function McpAddRow({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-3 px-5 py-4 text-left transition-colors hover:bg-[var(--settings-menu-bg-hover)]"
    >
      <div
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
        style={{
          backgroundColor: 'var(--surface)',
          border: '1px solid var(--settings-btn-secondary-border)',
          color: 'var(--settings-section-desc)',
        }}
      >
        <Plus size={18} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-14 font-medium leading-tight" style={{ color: 'var(--settings-section-title)' }}>
          {t('settings.mcp.addCustom.title')}
        </span>
        <span
          className="truncate text-13 leading-tight"
          style={{ color: 'var(--settings-integration-subtitle)' }}
        >
          {t('settings.mcp.addCustom.subtitle')}
        </span>
      </div>
      <ChevronRight size={18} style={{ color: 'var(--text-tertiary)' }} />
    </button>
  );
}

const mcpServersCache = createOwnerScopedLruCache<string, CustomMcpServerEntry[]>(4);
const MCP_SERVERS_CACHE_KEY = 'local';

export function McpServersSection() {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const [state, setState] = useState<{ owner: DataOwnerGeneration; servers: CustomMcpServerEntry[] | null; failed?: boolean }>(() => ({
    owner,
    servers: mcpServersCache.get(MCP_SERVERS_CACHE_KEY, owner) ?? null,
  }));
  const [oauthBusy, setOauthBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const ownerState = state.owner === owner ? state.servers : null;
  const servers = ownerState ?? mcpServersCache.get(MCP_SERVERS_CACHE_KEY, owner) ?? [];
  const unread = ownerState === null && mcpServersCache.get(MCP_SERVERS_CACHE_KEY, owner) === undefined;
  const failed = unread && state.owner === owner && state.failed === true;
  const loading = unread && !failed;

  const request = useRef(0);
  const refetch = useCallback(async () => {
    const sequence = ++request.current;
    const reqOwner = getDataOwnerGeneration();
    try {
      const list = await listCustomMcpServers();
      if (sequence !== request.current || !isDataOwnerGenerationCurrent(reqOwner)) return;
      mcpServersCache.set(MCP_SERVERS_CACHE_KEY, list.map(({ initializeIssue: _, ...config }) => config), reqOwner);
      setState({ owner: reqOwner, servers: list });
    } catch {
      if (sequence !== request.current || !isDataOwnerGenerationCurrent(reqOwner)) return;
      setState((prev) => (
        prev.owner === reqOwner && prev.servers !== null
          ? prev
          : { owner: reqOwner, servers: mcpServersCache.get(MCP_SERVERS_CACHE_KEY, reqOwner) ?? null, failed: true }
      ));
    }
  }, []);

  useEffect(() => {
    void refetch();
    const off = window.electronAPI.maker.onMcpChanged(() => void refetch());
    return () => {
      request.current++;
      off();
    };
  }, [refetch, owner]);

  const editRequest = useSyncExternalStore(mcpEditRequest.subscribe, mcpEditRequest.read);
  const loadedServers = state.owner === owner ? state.servers : null;
  useEffect(() => {
    if (!editRequest || loadedServers === null) return;
    const config = dialog ? undefined : loadedServers.find((server) => server.id === editRequest.id);
    if (config) setDialog({ mode: 'edit', config });
    editRequest.settle(config !== undefined);
  }, [dialog, editRequest, loadedServers]);

  const handleAuthorize = useCallback(
    async (config: CustomMcpConfig) => {
      if (oauthBusy) return;
      setOauthBusy(config.id);
      try {
        const result = await authorizeCustomMcpServer({
          id: config.id,
          url: config.url,
          transport: config.transport,
        });
        if (result === MCP_TOOL_SCHEMA_INVALID) toast.error(t('settings.builtinTools.loadFailed'));
        else if (!result) toast.error(t('settings.mcp.oauthActionFailed'));
      } finally {
        setOauthBusy(null);
        void refetch();
      }
    },
    [oauthBusy, refetch, t],
  );

  const handleDisconnect = useCallback(
    async (config: CustomMcpConfig) => {
      if (oauthBusy) return;
      setOauthBusy(config.id);
      try {
        await disconnectCustomMcpServer(config.id);
        toast.success(t('settings.mcp.oauthDisconnected'));
      } catch {
        toast.error(t('settings.mcp.oauthActionFailed'));
      } finally {
        setOauthBusy(null);
        void refetch();
      }
    },
    [oauthBusy, refetch, t],
  );

  const handleDelete = useCallback(
    async (config: CustomMcpConfig) => {
      const ok = await confirm({
        title: t('settings.mcp.deleteConfirm.title', { name: config.name }),
        description: t('settings.mcp.deleteConfirm.message'),
        confirmText: t('settings.mcp.deleteConfirm.confirm'),
        cancelText: t('settings.mcp.cancel'),
        confirmVariant: 'destructive',
      });
      if (!ok) return;
      try {
        await deleteCustomMcpServer(config.id);
        toast.success(t('settings.mcp.toast.deleted'));
      } catch {
        toast.error(t('settings.mcp.toast.deleteFailed'));
      }
    },
    [confirm, t],
  );

  return (
    <SettingsSection title={t('settings.mcp.title')} description={t('settings.mcp.subtitle')}>
      <McpDuplicateNotice />
      {failed && (
        <ErrorNotice
          role="alert"
          message={t('bots.capabilities.mcpLoadFailed')}
          actions={
            <Button variant="secondary" size="sm" data-settings-search-action="Retry loading the MCP server list after a failed read" onClick={() => void refetch()}>
              {t('bots.retry')}
            </Button>
          }
        />
      )}
      {!loading && (
        <SettingsCard className="flex flex-col">
          {servers.map((s, i) => (
            <Fragment key={s.id}>
              {i > 0 && <Divider />}
              <McpRow
                config={s}
                onEdit={() => setDialog({ mode: 'edit', config: s })}
                onDelete={() => void handleDelete(s)}
                oauthBusy={oauthBusy === s.id}
                onAuthorize={s.oauthState ? () => void handleAuthorize(s) : undefined}
                onDisconnect={s.oauthState ? () => void handleDisconnect(s) : undefined}
              />
            </Fragment>
          ))}
          {servers.length > 0 && <Divider />}
          <McpAddRow onClick={() => setDialog({ mode: 'create' })} />
        </SettingsCard>
      )}

      {dialog && (
        <McpServerDialog
          initial={dialog.mode === 'edit' ? dialog.config : undefined}
          existingIds={servers.map((s) => s.id)}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            void refetch();
          }}
        />
      )}
    </SettingsSection>
  );
}
