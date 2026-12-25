import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ENGINE_MCP_AUTH_DISMISS_CHANNEL,
  ENGINE_MCP_AUTH_LIST_CHANNEL,
  ENGINE_MCP_AUTH_LOGIN_CHANNEL,
  engineMcpAuthTextKey,
  parseEngineMcpAuthNotices,
  type EngineMcpAuthLoginStatus,
  type EngineMcpAuthNotice as Notice,
} from '@cindy/maker-shared/engine-mcp-auth';
import { ErrorNotice, ErrorNoticeAction } from '@/components/ErrorNotice';
import { subscribeRemoteEngineMcpAuthChanged } from '@/device-link/DeviceLinkContext';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { spacing } from '@/theme/tokens';
import { isWorktreeChannelNotAllowedError } from './newSessionWorktree';

const ENGINE_NAMES = { codex: 'Codex', 'claude-code': 'Claude Code' } as const;

export interface EngineMcpAuthNoticeProps {
  deviceId: string;
  deviceName: string;
  sessionId: string;
  online: boolean;
}

export function EngineMcpAuthNotice({ deviceId, deviceName, sessionId, online }: EngineMcpAuthNoticeProps) {
  const { t } = useTranslation();
  const { invoke } = useDeviceLinkActions();
  const [notices, setNotices] = useState<Notice[]>([]);
  const [busy, setBusy] = useState(false);
  const [requestFailed, setRequestFailed] = useState(false);
  const generationRef = useRef(0);
  const refreshRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    let disposed = false;
    let revision = 0;
    generationRef.current += 1;
    setNotices([]);
    setBusy(false);
    setRequestFailed(false);
    refreshRef.current = async () => {};
    if (!online) return;
    const refresh = async () => {
      const current = ++revision;
      try {
        const raw = await invoke<unknown>(deviceId, ENGINE_MCP_AUTH_LIST_CHANNEL, []);
        if (disposed || current !== revision) return;
        setNotices(parseEngineMcpAuthNotices(raw).filter(notice => notice.sessionIds.includes(sessionId)));
      } catch (error) {
        if (!disposed && current === revision && isWorktreeChannelNotAllowedError(error)) setNotices([]);
      }
    };
    refreshRef.current = refresh;
    void refresh();
    const unsubscribe = subscribeRemoteEngineMcpAuthChanged(source => {
      if (source !== deviceId) return;
      setRequestFailed(false);
      void refresh();
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [deviceId, invoke, online, sessionId]);

  const run = useCallback(async (channel: string, input: { id: string; sessionId?: string }) => {
    const generation = generationRef.current;
    setBusy(true);
    setRequestFailed(false);
    let failed = false;
    try {
      const result = await invoke<{ status?: EngineMcpAuthLoginStatus }>(deviceId, channel, [input]);
      failed = result?.status === 'open-failed' || result?.status === 'unavailable';
    } catch {
      failed = true;
    }
    if (generation !== generationRef.current) return;
    await refreshRef.current();
    if (generation !== generationRef.current) return;
    setRequestFailed(failed);
    setBusy(false);
  }, [deviceId, invoke]);

  const notice = notices[0];
  if (!online || !notice) return null;
  const title = notice.state === 'reopen-task' ? 'reopenTitle'
    : notice.reason === 'expired' ? 'expiredTitle' : 'requiredTitle';
  const computer = notice.computer ?? (notice.overSsh ? null : deviceName);
  const text = requestFailed && notice.state === 'needs-login' ? 'requestFailed'
    : computer === null ? 'otherComputer' : `${engineMcpAuthTextKey(notice)}On`;
  const description = [
    t(`session.engineMcpAuth.${text}`, { engine: ENGINE_NAMES[notice.engine], computer }),
    ...(notices.length > 1 ? [t('session.engineMcpAuth.more', { count: notices.length - 1 })] : []),
  ].join('\n');

  return (
    <ErrorNotice
      testID="session.engineMcpAuthNotice"
      tone="warning"
      style={{ marginTop: spacing.sm }}
      message={t(`session.engineMcpAuth.${title}`, { service: notice.service })}
      description={description}
      dismissLabel={t('session.engineMcpAuth.dismiss')}
      dismissTestID="session.engineMcpAuthNotice.dismiss"
      dismissDisabled={busy}
      onDismiss={() => void run(ENGINE_MCP_AUTH_DISMISS_CHANNEL, { id: notice.id })}
      actions={notice.action === 'login' ? (
        <ErrorNoticeAction
          primary
          label={t('session.engineMcpAuth.button')}
          busy={busy}
          disabled={busy}
          onPress={() => void run(ENGINE_MCP_AUTH_LOGIN_CHANNEL, { id: notice.id, sessionId })}
          testID="session.engineMcpAuthNotice.login"
        />
      ) : undefined}
    />
  );
}
