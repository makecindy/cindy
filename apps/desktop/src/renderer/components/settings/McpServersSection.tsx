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
import { deleteCustomMcpServer, listCustomMcpServers } from '@/lib/customMcpServers';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { SettingsCard, SettingsSection } from '@/components/ui/settings-rows';
import { McpServerDialog } from './McpServerDialog';
import { McpDuplicateNotice } from './McpDuplicateNotice';

import type { CustomMcpConfig, CustomMcpListEntry } from '@/../shared/customMcp';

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
  onEdit,
  onDelete,
  actions,
}: {
  config: CustomMcpListEntry & { oauthState?: 'connected' | 'available' };
  description?: string;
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
          className={cn('text-13 leading-tight', config.readError ? 'break-words' : 'truncate')}
          style={{ color: 'var(--settings-integration-subtitle)' }}
        >
          {config.readError ? t('settings.mcp.errors.localUnreadable')
            : config.transport === 'stdio' ? t('settings.mcp.fields.localConfig') : config.url}
        </span>
        {description && <span className="text-13 text-[var(--text-secondary)]">{description}</span>}
        {config.oauthState && onEdit && (
          <button
            type="button"
            data-settings-search-action="Open the selected MCP server editor to manage OAuth sign-in"
            onClick={onEdit}
            className="self-start text-13 text-[var(--text-secondary)] underline"
          >
            {config.oauthState === 'connected' ? t('settings.mcp.oauthConnected') : t('settings.mcp.oauthSignIn')}
          </button>
        )}
        {config.initializeIssue && (
          <span role="status" className="text-13 text-[var(--text-danger)]">
            {config.initializeIssue.httpStatus && `HTTP ${config.initializeIssue.httpStatus} · `}
            {t(`settings.mcp.initialize.${config.initializeIssue.category}`)}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {!config.readError && onEdit && (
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

const mcpServersCache = createOwnerScopedLruCache<string, CustomMcpConfig[]>(4);
const MCP_SERVERS_CACHE_KEY = 'local';

export function McpServersSection() {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const [state, setState] = useState<{ owner: DataOwnerGeneration; servers: CustomMcpListEntry[] | null; failed?: boolean }>(() => ({
    owner,
    servers: mcpServersCache.get(MCP_SERVERS_CACHE_KEY, owner) ?? null,
  }));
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
    <SettingsSection
      id="settings-mcp-servers"
      title={t('settings.mcp.title')}
      description={t('settings.mcp.subtitle')}
    >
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
