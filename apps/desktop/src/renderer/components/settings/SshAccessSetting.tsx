import { useId, useState } from 'react';
import { ChevronRight, Copy } from 'lucide-react';
import { Trans, useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { remoteControlSettings } from './RemoteControlSection.settings-search';
import {
  MAC_REMOTE_LOGIN_SETTINGS_URL,
  SSHD_INSTALL_COMMAND,
  copyText,
  formatWhen,
  shortFingerprint,
  useSshAccess,
} from './useSshAccess';

function KeyRow({ name, meta, inactive, onRemove, busy }: {
  name: string;
  meta: string;
  inactive: boolean;
  onRemove: () => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  return (
    <li className="flex items-center justify-between gap-3 py-1.5">
      <div className="flex min-w-0 flex-col">
        <span className="truncate text-12 text-[var(--text-primary)]" title={name}>{name}</span>
        <span className="break-words text-11 text-[var(--text-tertiary)]">
          {meta}
          {inactive ? ` · ${t('settings.remoteControl.sshAccess.inactive')}` : ''}
        </span>
      </div>
      <Button
        data-settings-search-action="Remove this device or public key from SSH access to this computer"
        variant="secondary"
        size="sm"
        compact
        type="button"
        disabled={busy}
        onClick={onRemove}
      >
        {t('settings.remoteControl.sshAccess.remove')}
      </Button>
    </li>
  );
}

export function SshAccessSetting({ selfName, selfDeviceId, deviceNames }: {
  selfName?: string;
  selfDeviceId?: string;
  deviceNames?: ReadonlyMap<string, string>;
}) {
  const { t } = useTranslation();
  const [listOpen, setListOpen] = useState(false);
  const listId = useId();
  const access = useSshAccess({ selfName, selfDeviceId, deviceNames, onKeyAdded: () => setListOpen(true) });
  if (!access) return null;
  const { state, busy, alias } = access;
  const title = t('settings.remoteControl.sshAccess.title');
  const rows = state.devices.length + state.manualKeys.length;

  return (
    <section
      id={remoteControlSettings.sshAccess.targetId}
      aria-label={title}
      className="flex flex-col gap-3 rounded-lg bg-[var(--settings-input-bg)] p-3"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-13 font-medium text-[var(--text-primary)]">{title}</p>
          <p className="text-12 text-[var(--text-tertiary)]">
            {t('settings.remoteControl.sshAccess.descriptionWithDefault', {
              description: t('settings.remoteControl.sshAccess.description'),
              defaultNote: t(state.defaultSetting ? 'settings.remoteControl.sshAccess.defaultOn' : 'settings.remoteControl.sshAccess.defaultOff'),
            })}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <DefaultOverrideControls
            isCustomized={state.customized}
            disabled={busy}
            onReset={access.restoreDefault}
          />
          <Switch
            data-setting-id={remoteControlSettings.sshAccess.id}
            aria-label={title}
            checked={state.setting}
            disabled={busy || state.recordUnreadable}
            onCheckedChange={access.setEnabled}
          />
        </div>
      </div>

      {state.recordUnreadable && (
        <p role="alert" className="text-12 text-[var(--text-primary)]">
          {t('settings.remoteControl.sshAccess.recordUnreadable')}
        </p>
      )}

      {state.setting && state.blocked && state.blocked !== 'PLATFORM_UNSUPPORTED' && (
        <div role="status" className="flex flex-col gap-2 rounded-lg bg-[var(--warning-bg-soft)] px-3 py-2.5">
          <p className="text-12 leading-[1.5] text-[var(--text-primary)]">
            {t(`settings.remoteControl.sshAccess.blocked.${state.blocked}`)}
          </p>
          {state.blocked === 'REMOTE_LOGIN_OFF' && (
            <div>
              <Button
                data-settings-search-action="Open the macOS Sharing settings to turn on Remote Login"
                variant="secondary"
                size="sm"
                compact
                type="button"
                onClick={() => void window.electronAPI.openExternal(MAC_REMOTE_LOGIN_SETTINGS_URL)}
              >
                {t('settings.remoteControl.sshAccess.openSharingSettings')}
              </Button>
            </div>
          )}
          {state.blocked === 'SSHD_UNREACHABLE' && (
            <>
              <div className="flex items-start gap-2">
                <code
                  // design: intrinsic-geometry — 行内代码，与 Markdown 行内代码同为 6px（DESIGN.md §5 内容排版）
                  className="min-w-0 flex-1 select-text break-all rounded-[6px] bg-[var(--surface-elevated)] px-2 py-1 font-mono text-11 text-[var(--text-primary)]"
                >
                  {SSHD_INSTALL_COMMAND}
                </code>
                <Button
                  data-settings-search-action="Copy the command that installs and starts the SSH server"
                  variant="secondary"
                  size="sm"
                  compact
                  type="button"
                  onClick={() => void copyText(SSHD_INSTALL_COMMAND, t)}
                >
                  <Copy size={12} aria-hidden />
                  {t('settings.remoteControl.sshAccess.copyCommand')}
                </Button>
              </div>
              <p className="text-11 text-[var(--text-secondary)]">{t('settings.remoteControl.sshAccess.otherDistributions')}</p>
            </>
          )}
        </div>
      )}

      {state.setting && (
        <>
          {alias && state.enabled && !state.blocked && (
            <div className="flex items-center gap-1.5">
              <p className="min-w-0 text-12 text-[var(--text-secondary)]">
                <Trans
                  i18nKey="settings.remoteControl.sshAccess.aliasIntro"
                  values={{ command: `ssh ${alias}` }}
                  components={{ command: <code className="select-text font-mono text-[var(--text-primary)]" /> }}
                />
              </p>
              <Tip text={t('settings.remoteControl.sshAccess.device.copy')}>
                <Button
                  data-settings-search-action="Copy the terminal command that opens SSH to this computer"
                  variant="secondary"
                  tone="quiet"
                  size="sm"
                  type="button"
                  aria-label={t('settings.remoteControl.sshAccess.device.copy')}
                  className="w-7 shrink-0 px-0"
                  onClick={() => void copyText(`ssh ${alias}`, t)}
                >
                  <Copy size={13} aria-hidden />
                </Button>
              </Tip>
            </div>
          )}
          <div className="flex flex-col border-t border-[var(--border-default)] pt-2">
            <Button
              type="button"
              variant="secondary"
              tone="quiet"
              size="xs"
              data-settings-search-action="Expand or collapse the list of devices and public keys allowed to SSH into this computer"
              aria-expanded={listOpen}
              aria-controls={listId}
              onClick={() => setListOpen((open) => !open)}
              className="-ml-1 self-start gap-1 px-1 text-left text-11 font-normal"
            >
              <ChevronRight
                size={12}
                aria-hidden
                className={cn(
                  'shrink-0 transition-transform motion-reduce:transition-none',
                  listOpen && 'rotate-90',
                )}
              />
              <span>{t('settings.remoteControl.sshAccess.listHeading', { count: rows })}</span>
            </Button>
            <div id={listId} inert={!listOpen}>
              <Collapse open={listOpen}>
                {rows === 0 ? (
                  <p className="py-1.5 text-12 text-[var(--text-tertiary)]">{t('settings.remoteControl.sshAccess.listEmpty')}</p>
                ) : (
                  <ul className="flex flex-col">
                    {state.devices.map((row) => (
                      <KeyRow
                        key={`device:${row.deviceId}`}
                        name={access.deviceName(row)}
                        meta={t('settings.remoteControl.sshAccess.deviceMeta', { time: formatWhen(row.enrolledAt, t) })}
                        inactive={!row.active}
                        busy={busy}
                        onRemove={() => access.askRemoveDevice(row)}
                      />
                    ))}
                    {state.manualKeys.map((row) => (
                      <KeyRow
                        key={`key:${row.fingerprint}`}
                        name={row.label || t('settings.remoteControl.sshAccess.unnamedKey')}
                        meta={t('settings.remoteControl.sshAccess.manualMeta', { fingerprint: shortFingerprint(row.fingerprint) })}
                        inactive={!row.active}
                        busy={busy}
                        onRemove={() => access.removeKey(row)}
                      />
                    ))}
                  </ul>
                )}
              </Collapse>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              data-settings-search-action="Open the dialog to paste a public key allowed to SSH into this computer"
              variant="secondary"
              size="sm"
              type="button"
              disabled={busy || state.recordUnreadable}
              onClick={access.openAddKey}
            >
              {t('settings.remoteControl.sshAccess.addKey')}
            </Button>
            <Button
              data-settings-search-action="Confirm ending every SSH session of this computer's user"
              variant="secondary"
              size="sm"
              type="button"
              disabled={busy}
              onClick={access.askEndSessions}
            >
              {t('settings.remoteControl.sshAccess.endSessions')}
            </Button>
          </div>
        </>
      )}

      {access.dialogs}
    </section>
  );
}
