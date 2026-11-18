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
  createCustomMcpServer,
  readCustomMcpToken,
  updateCustomMcpServer,
} from '@/lib/customMcpServers';

import { customMcpSettings } from './McpServerDialog.settings-search';
import { StdioMcpFields, type McpEnvRow, type McpArgRow } from './StdioMcpFields';

import type { McpSetupProposal } from '@/../shared/mcpSetup';
import { MCP_TRANSPORTS, type CustomMcpRemoteConfig, type CustomMcpInput, type CustomMcpListEntry, type McpTransport } from '@/../shared/customMcp';

export interface McpServerPersistence {
  create(config: CustomMcpRemoteConfig): Promise<void>;
  update(config: CustomMcpRemoteConfig): Promise<void>;
  credentialsNote?: ReactNode;
}

interface McpServerDialogProps {
  initial?: CustomMcpListEntry;
  proposal?: McpSetupProposal;
  embedded?: boolean;
  teammate?: boolean;
  existingIds?: string[];
  onSaved: (serverId: string) => void;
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

export function McpServerDialog({ initial, proposal, embedded, teammate, existingIds, onSaved, onClose, persistence }: McpServerDialogProps) {
  const { t } = useTranslation();
  const editing = !!initial;

  const [name, setName] = useState(initial?.name ?? proposal?.name ?? '');
  const [transport, setTransport] = useState<McpTransport>(initial?.transport ?? proposal?.transport ?? 'http');
  const remoteInitial = initial?.transport !== 'stdio' ? initial : undefined;
  const stdioInitial = initial?.transport === 'stdio' ? initial : undefined;
  const [url, setUrl] = useState(remoteInitial?.url ?? proposal?.url ?? '');
  const [command, setCommand] = useState(stdioInitial?.command ?? proposal?.command ?? '');
  const [cwd, setCwd] = useState(stdioInitial?.cwd ?? proposal?.cwd ?? '');
  const [args, setArgs] = useState<McpArgRow[]>(() => (stdioInitial?.args ?? proposal?.args ?? []).map((value, key) => ({ value, key })));
  const [env, setEnv] = useState<McpEnvRow[]>(() => (stdioInitial?.envKeys ?? proposal?.envKeys ?? []).map((name, key) => ({
    name, key, value: '', saved: !!stdioInitial, changed: false,
  })));
  const [storedToken, setStoredToken] = useState<string | null>(null);
  const [tokenDraft, setTokenDraft] = useState<string | null>(null);
  const hasToken = storedToken != null;
  const headerKeyRef = useRef(0);
  const [headers, setHeaders] = useState<HeaderRow[]>(() => {
    const initRows =
      remoteInitial && Object.keys(remoteInitial.headers).length > 0
        ? Object.entries(remoteInitial.headers).map(([n, v]) => ({ name: n, value: v }))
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
  const [errors, setErrors] = useState<{ name?: string; url?: string; command?: string; env?: string; cwd?: string; args?: string }>({});
  const close = () => {
    if (!savingRef.current) onClose();
  };

  useEffect(() => {
    if (!editing || !initial || initial.transport === 'stdio' || persistence) return;
    let cancelled = false;
    void (async () => {
      const k = await readCustomMcpToken(initial.id);
      if (cancelled) return;
      setStoredToken(k);
    })();
    return () => {
      cancelled = true;
    };
  }, [editing, initial, persistence]);

  const handleSave = useCallback(async () => {
    if (savingRef.current) return;
    const trimmedName = name.trim();
    const trimmedUrl = url.trim();
    const nextErrors: typeof errors = {};
    if (!trimmedName) nextErrors.name = t('settings.mcp.errors.nameRequired');
    const keepStoredUrl = !!persistence && editing && !remoteInitial?.url && !trimmedUrl;
    if (transport === 'stdio') {
      if (!command.trim() || command.includes('\0')) nextErrors.command = t('settings.mcp.errors.commandRequired');
      if (args.some(arg => arg.value.includes('\0'))) nextErrors.args = t('settings.mcp.errors.argsInvalid');
      if (cwd.includes('\0')) nextErrors.cwd = t('settings.mcp.errors.cwdInvalid');
      const names = new Set<string>();
      for (const row of env) {
        const name = row.name.trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || names.has(name) || row.value.includes('\0')) {
          nextErrors.env = t('settings.mcp.errors.envInvalid');
          break;
        }
        names.add(name);
      }
    } else if (!keepStoredUrl) {
      try {
        const u = new URL(trimmedUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') nextErrors.url = t('settings.mcp.errors.urlInvalid');
      } catch { nextErrors.url = t('settings.mcp.errors.urlInvalid'); }
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length) {
      const invalid = document.getElementById(`${id}-${Object.keys(nextErrors)[0]}`);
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
      editing && initial ? initial.id : uniqueId(trimmedName, new Set(existingIds ?? []));
    const config: CustomMcpInput = transport === 'stdio' ? {
      id: configId, name: trimmedName, transport,
      command: command.trim(), args: args.map(arg => arg.value),
      ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
      envChanges: {
        set: Object.fromEntries(env.filter(row => !row.saved || row.changed).map(row => [row.name.trim(), row.value])),
        remove: (stdioInitial?.envKeys ?? []).filter(name => !env.some(row => row.name.trim() === name)),
      },
    } : { id: configId, name: trimmedName, transport, url: trimmedUrl, headers: headerMap };
    savingRef.current = true;
    setSaving(true);
    try {
      const token = tokenDraft ?? '';
      if (persistence) {
        if (config.transport === 'stdio') throw new Error(t('settings.mcp.toast.saveFailed'));
        if (editing) await persistence.update(config);
        else await persistence.create(config);
        toast.success(t(editing ? 'settings.mcp.toast.updated' : 'settings.mcp.toast.created'));
      } else if (editing) {
        const clearToken = hasToken && tokenDraft != null && !token.trim();
        await updateCustomMcpServer(config, token, clearToken);
        toast.success(t('settings.mcp.toast.updated'));
      } else {
        await createCustomMcpServer(config, token);
        toast.success(t('settings.mcp.toast.created'));
      }
      onSaved(configId);
    } catch (e) {
      const ipc = extractIpcError(e);
      toast.error(ipc?.message ?? t('settings.mcp.toast.saveFailed'));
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
    headers,
    command, cwd, args, env, stdioInitial, remoteInitial,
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
          <div className={cn("min-h-0", !embedded && "overflow-y-auto [scrollbar-gutter:stable]")}>
            <div className={cn("flex flex-col gap-4 pb-2 pt-1", embedded ? "px-4" : "pl-4 pr-1")}>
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
                  data-setting-id={customMcpSettings.name.id}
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
                  data-setting-id={customMcpSettings.transport.id}
                  aria-label={t('settings.mcp.fields.transport')}
                  value={transport}
                  onValueChange={(value) => { setTransport(value); setErrors({}); }}
                  options={MCP_TRANSPORTS.filter(tp => !persistence || tp !== 'stdio').map((tp) => ({
                    value: tp,
                    label: <span className="uppercase">{tp}</span>,
                  }))}
                />
              </div>
            </fieldset>
            <div className="flex flex-col gap-4 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--surface)] p-4">
              {transport === 'stdio' ? <StdioMcpFields id={id} command={command} setCommand={setCommand}
                cwd={cwd} setCwd={setCwd} args={args} setArgs={setArgs} env={env} setEnv={setEnv} errors={errors} /> : <>
              <FormField
                id={`${id}-url`}
                label={t('settings.mcp.fields.url')}
                required
                error={errors.url}
                reserveFeedback
              >
                {(control) => (
                  <SettingsTextInput
                    data-setting-id={customMcpSettings.url.id}
                    {...control}
                    surface="ivory"
                    value={url}
                    onChange={(value) => {
                      setUrl(value);
                      setErrors((prev) => ({ ...prev, url: undefined }));
                    }}
                    placeholder={t('settings.mcp.fields.urlPlaceholder')}
                  />
                )}
              </FormField>
              {persistence ? persistence.credentialsNote : <>
              <McpTokenField
                id={`${id}-token`}
                value={tokenDraft ?? storedToken ?? ''}
                onChange={setTokenDraft}
                hasToken={hasToken}
                placeholder={tokenPlaceholder}
              />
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
                          data-setting-id={customMcpSettings.headers.id}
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
                          data-setting-id={customMcpSettings.headers.id}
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
                        data-settings-search-action="Remove this custom MCP header"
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
                  data-settings-search-action="Add a custom MCP header"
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
              </>}
            </div>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-2.5 p-4">
            <Button
              data-settings-search-action="Cancel the MCP configuration form"
              variant="secondary"
              size="lg"
              disabled={saving}
              onClick={close}
              palette="confirmation"
            >
              {t('settings.mcp.cancel')}
            </Button>
            <Button
              data-settings-search-action="Save the MCP configuration form"
              variant="primary"
              size="lg"
              loading={saving}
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
