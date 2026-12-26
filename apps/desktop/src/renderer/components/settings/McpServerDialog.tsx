import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Sparkles, Trash2 } from 'lucide-react';
import * as Dialog from '@radix-ui/react-dialog';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Tip } from '@/components/ui/tooltip';
import { McpTokenField } from './McpTokenField';
import { SettingsTextInput } from './SettingsTextInput';
import { SegmentedControl } from '@/components/ui/segmented-control';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import {
  McpTokenRecoveryError,
  McpListReadError,
  McpTokenReadError,
  createCustomMcpServer,
  readCustomMcpToken,
  updateCustomMcpServer,
} from '@/lib/customMcpServers';

import type { McpSetupProposal } from '@/../shared/mcpSetup';
import { MCP_TRANSPORTS, type CustomMcpConfig, type McpTransport } from '@/../shared/customMcp';

export interface McpServerPersistence {
  create(config: CustomMcpConfig): Promise<void>;
  update(config: CustomMcpConfig): Promise<void>;
  credentialsNote?: ReactNode;
}

interface McpServerDialogProps {
  initial?: CustomMcpConfig;
  proposal?: McpSetupProposal;
  embedded?: boolean;
  teammate?: boolean;
  existingIds?: string[];
  onSaved: (serverId: string) => void;
  onRefresh?: () => void;
  onClose: () => void;
  persistence?: McpServerPersistence;
}

interface HeaderRow {
  name: string;
  value: string;
  _key: number;
}

const CUSTOM_ID_PREFIX = 'custom_';
const MAX_SLUG_LEN = 40 - CUSTOM_ID_PREFIX.length - 3;

function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');
  return s || 'mcp';
}
function uniqueId(name: string, existing: ReadonlySet<string>): string {
  const base = `${CUSTOM_ID_PREFIX}${slugify(name).slice(0, MAX_SLUG_LEN)}`;
  if (!existing.has(base)) return base;
  let i = 2;
  while (existing.has(`${base}-${i}`)) i += 1;
  return `${base}-${i}`;
}

export function McpServerDialog({ initial, proposal, embedded, teammate, existingIds, onSaved, onRefresh, onClose, persistence }: McpServerDialogProps) {
  const { t } = useTranslation();
  const editing = !!initial;

  const [name, setName] = useState(initial?.name ?? proposal?.name ?? '');
  const [transport, setTransport] = useState<McpTransport>(initial?.transport ?? proposal?.transport ?? 'http');
  const [url, setUrl] = useState(initial?.url ?? proposal?.url ?? '');
  const [tokenReadFailed, setTokenReadFailed] = useState(false);
  const [storedToken, setStoredToken] = useState<string | null>();
  const [tokenDraft, setTokenDraft] = useState<string | null>(null);
  const [withoutToken, setWithoutToken] = useState(false);
  const moved = !!initial && !persistence && url.trim() !== initial.url;
  const hasToken = !moved && storedToken != null;
  const needsChoice = moved && storedToken !== null && !withoutToken
    && (!tokenDraft?.trim() || tokenDraft.trim() === storedToken);
  const headerKeyRef = useRef(0);
  const [headers, setHeaders] = useState<HeaderRow[]>(() => {
    const initRows =
      initial && Object.keys(initial.headers).length > 0
        ? Object.entries(initial.headers).map(([n, v]) => ({ name: n, value: v }))
        : [{ name: '', value: '' }];
    return initRows.map((r) => ({ ...r, _key: headerKeyRef.current++ }));
  });
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const id = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const addHeaderRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const [errors, setErrors] = useState<{ name?: string; url?: string }>({});
  const close = () => {
    if (!savingRef.current) onClose();
  };

  useEffect(() => {
    if (!editing || !initial || persistence) return;
    let cancelled = false;
    void readCustomMcpToken(initial.id).then(
      value => { if (!cancelled) setStoredToken(value); },
      () => { if (!cancelled) setTokenReadFailed(true); },
    );
    return () => {
      cancelled = true;
    };
  }, [editing, initial, persistence]);

  const handleSave = useCallback(async (authorize = false) => {
    if (savingRef.current || needsChoice) return;
    const trimmedName = name.trim();
    const trimmedUrl = url.trim();
    const nextErrors: { name?: string; url?: string } = {};
    if (!trimmedName) nextErrors.name = t('settings.mcp.errors.nameRequired');
    const keepStoredUrl = !!persistence && editing && !initial?.url && !trimmedUrl;
    if (!keepStoredUrl)
      try {
        const u = new URL(trimmedUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:')
          nextErrors.url = t('settings.mcp.errors.urlInvalid');
      } catch {
        nextErrors.url = t('settings.mcp.errors.urlInvalid');
      }
    setErrors(nextErrors);
    if (nextErrors.name || nextErrors.url) {
      const invalid = document.getElementById(`${id}-${nextErrors.name ? 'name' : 'url'}`);
      invalid?.focus();
      invalid?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    const headerMap: Record<string, string> = {};
    for (const h of headers) {
      const n = h.name.trim();
      if (n) headerMap[n] = h.value.trim();
    }
    const configId =
      initial ? initial.id : uniqueId(trimmedName, new Set(existingIds ?? []));
    const config: CustomMcpConfig = {
      id: configId,
      name: trimmedName,
      transport,
      url: trimmedUrl,
      headers: headerMap,
    };
    savingRef.current = true;
    setSaving(true);
    try {
      const token = tokenDraft ?? '';
      if (persistence) {
        if (editing) await persistence.update(config);
        else await persistence.create(config);
        toast.success(t(editing ? 'settings.mcp.toast.updated' : 'settings.mcp.toast.created'));
      } else if (initial) {
        const clearToken = moved ? withoutToken : hasToken && tokenDraft != null && !token.trim();
        await updateCustomMcpServer(config, token, clearToken, initial.url, storedToken);
        toast.success(t('settings.mcp.toast.updated'));
      } else {
        await createCustomMcpServer(config, token);
        toast.success(t('settings.mcp.toast.created'));
      }
      if (authorize && !persistence) {
        const ok = await window.electronAPI.maker.authorizeCustomMcp({
          id: configId, url: trimmedUrl, transport,
        }).catch(() => false);
        if (!ok) toast.error(t('settings.mcp.oauthFailed'));
      }
      onSaved(configId);
    } catch (e) {
      if (e instanceof McpTokenReadError) {
        toast.error(t('settings.mcp.toast.tokenReadFailed'));
      } else if (e instanceof McpListReadError) {
        toast.error(t('settings.mcp.toast.listReadFailed'));
      } else if (e instanceof McpTokenRecoveryError) {
        onRefresh?.();
        toast.error(t('settings.mcp.toast.tokenRecoveryFailed'));
        onClose();
      } else {
        const ipc = extractIpcError(e);
        toast.error(ipc?.message ?? t('settings.agentResource.saveFailed'));
      }
      savingRef.current = false;
      setSaving(false);
    }
  }, [
    id,
    name,
    url,
    transport,
    tokenDraft,
    hasToken,
    needsChoice,
    moved,
    withoutToken,
    onRefresh,
    onClose,
    storedToken,
    headers,
    editing,
    initial,
    existingIds,
    onSaved,
    persistence,
    t,
  ]);

  const tokenPlaceholder = hasToken
    ? t('settings.mcp.fields.tokenEditPlaceholder')
    : t('settings.mcp.fields.tokenPlaceholder');

  const Title = embedded ? 'h3' : Dialog.Title;
  const Description = embedded ? 'p' : Dialog.Description;
  const content = <>
          <div className="flex shrink-0 items-center gap-2.5 p-4">
            <Sparkles size={20} className="shrink-0 text-[var(--settings-section-title)]" />
            <Title className="text-18 font-medium text-[var(--settings-section-title)]">
              {editing ? t('settings.mcp.dialog.editTitle') : t('settings.mcp.dialog.createTitle')}
            </Title>
          </div>
          <div className={cn("flex min-h-0 flex-col gap-4 px-4 pb-2 pt-1", !embedded && "overflow-y-auto")}>
            {embedded && (
              <p className="text-13 leading-relaxed text-[var(--settings-section-desc)]">
                {t('settings.mcp.dialog.embeddedGuide')}
              </p>
            )}
            <Description className="text-13 leading-relaxed text-[var(--settings-section-desc)]">
              {t(teammate ? 'settings.mcp.dialog.teammateDesc' : 'settings.mcp.dialog.desc')}
            </Description>
            <FormField
              id={`${id}-name`}
              label={t('settings.mcp.fields.name')}
              required
              error={errors.name}
              reserveFeedback
            >
              {(control) => (
                <SettingsTextInput
                  {...control}
                  inputRef={nameRef}
                  surface="ivory"
                  value={name}
                  onChange={(value) => {
                    setName(value);
                    setErrors((prev) => ({ ...prev, name: undefined }));
                  }}
                  placeholder={t('settings.mcp.fields.namePlaceholder')}
                />
              )}
            </FormField>
            <fieldset className="flex min-w-0 flex-col gap-2">
              <legend className="mb-2 text-13 font-medium text-[var(--settings-section-title)]">
                {t('settings.mcp.fields.transport')}
              </legend>
              <div className="flex flex-wrap gap-2">
                <SegmentedControl
                  aria-label={t('settings.mcp.fields.transport')}
                  value={transport}
                  onValueChange={setTransport}
                  options={MCP_TRANSPORTS.map((tp) => ({
                    value: tp,
                    label: <span className="uppercase">{tp}</span>,
                  }))}
                />
              </div>
            </fieldset>
            <div className="flex flex-col gap-4 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--surface)] p-4">
              <FormField
                id={`${id}-url`}
                label={t('settings.mcp.fields.url')}
                required
                error={errors.url}
                reserveFeedback
              >
                {(control) => (
                  <SettingsTextInput
                    {...control}
                    surface="ivory"
                    data-settings-search-action="Edit the address of this MCP server"
                    value={url}
                    onChange={(value) => {
                      setUrl(value);
                      setWithoutToken(false);
                      setErrors((prev) => ({ ...prev, url: undefined }));
                    }}
                    placeholder={t('settings.mcp.fields.urlPlaceholder')}
                  />
                )}
              </FormField>
              {persistence ? persistence.credentialsNote : <>
              <McpTokenField
                id={`${id}-token`}
                value={tokenDraft ?? (moved ? '' : storedToken) ?? ''}
                onChange={(value) => { setTokenDraft(value); setWithoutToken(false); }}
                hasToken={hasToken}
                placeholder={tokenPlaceholder}
              />
              {tokenReadFailed && <span role="alert">{t('settings.mcp.toast.tokenReadFailed')}</span>}
              {moved && storedToken !== null && (
                <Button variant={withoutToken ? 'primary' : 'secondary'} aria-pressed={withoutToken} disabled={saving}
                  data-settings-search-action="Use the new MCP server address without a token"
                  onClick={() => { setWithoutToken(!withoutToken); setTokenDraft(null); }}>
                  {t('settings.providers.custom.authMode.none')}
                </Button>
              )}
              {!(tokenDraft ?? (moved ? null : storedToken))?.trim() && !headers.some(h => h.name.trim().toLowerCase() === 'authorization') && (
                <Button
                  variant="secondary"
                  disabled={saving || needsChoice}
                  data-settings-search-action="Save the MCP server being edited and start OAuth sign-in"
                  onClick={() => void handleSave(true)}
                >
                  {t('settings.mcp.oauthSave')}
                </Button>
              )}
              <fieldset className="flex min-w-0 flex-col gap-2">
                <legend className="mb-2 text-13 font-medium text-[var(--settings-section-title)]">
                  {t('settings.mcp.fields.headers')}
                </legend>
                {headers.map((h, i) => (
                  <div key={h._key} className="flex min-w-0 items-center gap-2">
                    <FormField
                      id={`${id}-header-${h._key}-name`}
                      label={`${t('settings.mcp.fields.headerNamePlaceholder')} ${i + 1}`}
                      hideLabel
                      className="flex-1"
                    >
                      {(control) => (
                        <SettingsTextInput
                          {...control}
                          surface="ivory"
                          value={h.name}
                          onChange={(value) =>
                            setHeaders((prev) =>
                              prev.map((row) =>
                                row._key === h._key ? { ...row, name: value } : row,
                              ),
                            )
                          }
                          placeholder={t('settings.mcp.fields.headerNamePlaceholder')}
                        />
                      )}
                    </FormField>
                    <FormField
                      id={`${id}-header-${h._key}-value`}
                      label={`${t('settings.mcp.fields.headerValuePlaceholder')} ${i + 1}`}
                      hideLabel
                      className="flex-1"
                    >
                      {(control) => (
                        <SettingsTextInput
                          {...control}
                          surface="ivory"
                          value={h.value}
                          onChange={(value) =>
                            setHeaders((prev) =>
                              prev.map((row) => (row._key === h._key ? { ...row, value } : row)),
                            )
                          }
                          placeholder={t('settings.mcp.fields.headerValuePlaceholder')}
                        />
                      )}
                    </FormField>
                    <Tip
                      text={t('settings.mcp.fields.removeRow')}
                    >
                      <Button
                        variant="secondary"
                        className="w-9 px-0"
                        size="lg"
                        aria-label={`${t('settings.mcp.fields.removeRow')} ${i + 1}`}
                        onClick={() => {
                          const next = headers[i + 1] ?? headers[i - 1];
                          setHeaders((prev) => prev.filter((row) => row._key !== h._key));
                          requestAnimationFrame(() => {
                            (next
                              ? document.getElementById(`${id}-header-${next._key}-name`)
                              : addHeaderRef.current
                            )?.focus();
                          });
                        }}
                      >
                        <Trash2 size={16} />
                      </Button>
                    </Tip>
                  </div>
                ))}
                <Button
                  ref={addHeaderRef}
                  variant="secondary"
                  className="gap-1.5 self-start"
                  onClick={() => {
                    const key = headerKeyRef.current++;
                    setHeaders((prev) => [...prev, { name: '', value: '', _key: key }]);
                    requestAnimationFrame(() =>
                      document.getElementById(`${id}-header-${key}-name`)?.focus(),
                    );
                  }}
                >
                  <Plus size={14} />
                  {t('settings.mcp.fields.addHeader')}
                </Button>
              </fieldset>
              </>}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-2.5 p-4">
            <Button
              variant="secondary"
              size="lg"
              disabled={saving}
              onClick={close}
              palette="confirmation"
            >
              {t('settings.mcp.cancel')}
            </Button>
            <Button
              variant="primary"
              size="lg"
              disabled={needsChoice}
              loading={saving}
              data-settings-search-action="Save the MCP server being edited"
              onClick={() => void handleSave()}
              palette="confirmation"
              className="min-w-[96px]"
            >
              {t('settings.mcp.save')}
            </Button>
          </div>
  </>;
  if (embedded) return (
    <section aria-label={t('settings.mcp.dialog.createTitle')}
      className="w-full min-w-0 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
      {content}
    </section>
  );

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          className={cn(
            'modal-panel fixed inset-0 z-modal m-auto flex h-fit max-h-[88vh] w-[min(600px,calc(100vw-32px))] flex-col outline-none',
            '[&_button:focus-visible]:outline-none [&_button:focus-visible]:ring-2 [&_button:focus-visible]:ring-[var(--focus-ring)]',
          )}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            nameRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (returnFocusRef.current?.isConnected) returnFocusRef.current.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (savingRef.current || event.isComposing || event.keyCode === 229)
              event.preventDefault();
          }}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          {content}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
