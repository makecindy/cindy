import { useSyncExternalStore, useCallback, useState } from 'react';
import { ArrowUpCircle, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Spinner } from '@/components/ui/spinner';
import {
  subscribeCcMgrUpgradeStore,
  getCcMgrUpgradeSnapshot,
  forceUpgradeCcMgr,
  dismissCcMgrUpgrade,
} from '@/state/ccMgrUpgradeStore';
import { makerChatStore } from '@/lib/makerChatStore';
import * as sessionService from '@/lib/sessionService';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { AttachedFile, MentionedResource } from '@/lib/fileTypes';

interface UpgradeBannerProps {
  hostId: string;
  agent: 'cc' | 'pi';
  sessionId?: string;
  className?: string;
  style?: React.CSSProperties;
}

interface RetryCandidate {
  sessionId: string;
  text: string;
  model: string;
  effort: string;
  permissionMode: string;
  workingDir: string;
  files?: AttachedFile[];
  mentions?: MentionedResource[];
}

function extFromName(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx).toLowerCase() : '';
}

function fallbackFilesFromMessage(message: ChatMessage): AttachedFile[] | undefined {
  const files: AttachedFile[] = [];
  for (const img of message.images ?? []) {
    if ('url' in img) {
      const name = img.originalName;
      files.push({
        id: crypto.randomUUID(),
        name,
        path: img.url,
        ext: extFromName(name),
        size: 0,
        category: 'image',
        mimeType: img.mimeType,
        url: img.url,
        originalName: name,
      });
    }
  }
  for (const f of message.files ?? []) {
    const ext = extFromName(f.name);
    files.push({
      id: crypto.randomUUID(),
      name: f.name,
      path: f.path,
      ext,
      size: 0,
      category: 'text',
      mimeType: 'application/octet-stream',
    });
  }
  return files.length > 0 ? files : undefined;
}

export async function snapshotRetryCandidate(sessionId: string): Promise<RetryCandidate | null> {
  const snap = makerChatStore.getSnapshot(sessionId);
  if (!snap.isStreaming && !snap.agentStatus.isRunning) {
    return null;
  }
  const lastUser = [...snap.messages].reverse().find((m) => m.role === 'user');
  if (!lastUser) return null;
  const text = (() => {
    if (typeof lastUser.content === 'string' && lastUser.content.length > 0) return lastUser.content;
    const persisted = (lastUser as { persistedContent?: string }).persistedContent;
    if (typeof persisted !== 'string') return null;
    if (persisted.startsWith('{')) {
      try {
        const parsed = JSON.parse(persisted) as { text?: string };
        return typeof parsed.text === 'string' ? parsed.text : null;
      } catch {
        return null;
      }
    }
    return persisted;
  })();
  const files = lastUser.retryFiles ?? fallbackFilesFromMessage(lastUser);
  const mentions = lastUser.retryMentions;
  if (!text && (!files || files.length === 0) && (!mentions || mentions.length === 0)) return null;
  try {
    const row = await sessionService.get(sessionId);
    if (!row.workingDir || !row.model || row.effort == null || !row.permissionMode) {
      return null;
    }
    return {
      sessionId,
      text: text ?? '',
      model: row.model,
      effort: row.effort,
      permissionMode: row.permissionMode,
      workingDir: row.workingDir,
      files,
      mentions,
    };
  } catch {
    return null;
  }
}

function useCcMgrUpgrade(hostId: string, agent: 'cc' | 'pi'): { currentVersion: string; availableVersion: string; agent: 'cc' | 'pi' } | null {
  const getSnapshot = useCallback(() => getCcMgrUpgradeSnapshot(hostId, agent), [hostId, agent]);
  return useSyncExternalStore(subscribeCcMgrUpgradeStore, getSnapshot, getSnapshot);
}

export function UpgradeBanner({ hostId, agent, sessionId, className, style }: UpgradeBannerProps) {
  const { t } = useTranslation();
  const pending = useCcMgrUpgrade(hostId, agent);
  const [upgrading, setUpgrading] = useState(false);

  if (!pending) return null;

  const handleUpgrade = async (): Promise<void> => {
    if (upgrading) return;
    setUpgrading(true);
    const retry = sessionId ? await snapshotRetryCandidate(sessionId) : null;
    try {
      const { daemonReady } = await forceUpgradeCcMgr(hostId, sessionId ?? undefined, pending.agent);
      if (retry && daemonReady) {
        makerChatStore.sendMessage(
          retry.sessionId,
          retry.text,
          retry.model,
          retry.effort,
          retry.permissionMode,
          retry.workingDir,
          retry.files,
          retry.mentions,
        );
      } else if (retry && !daemonReady) {
        toast.error(t('chat.upgradeBanner.daemonNotReady', { manager: mgrName }), { duration: 8000 });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(t('chat.upgradeBanner.failed', { message: msg }), { duration: 8000 });
      setUpgrading(false);
    }
  };

  const handleDismiss = async (): Promise<void> => {
    if (upgrading) return;
    try {
      await dismissCcMgrUpgrade(hostId, agent);
    } catch {
    }
  };

  const mgrName = pending.agent === 'pi' ? 'pi-manager' : 'cc-manager';
  return (
    <div
      className={cn(
        'mx-auto flex select-none items-start gap-2 rounded-xl px-3 py-2',
        'border bg-[var(--upgrade-banner-bg)] border-[var(--upgrade-banner-border)]',
        className,
      )}
      style={style}
    >
      {upgrading ? (
        <Spinner size={14} className="mt-0.5 text-[var(--upgrade-banner-fg)]" />
      ) : (
        <ArrowUpCircle size={14} className="shrink-0 mt-0.5 text-[var(--upgrade-banner-fg)]" />
      )}
      <span className="text-xs text-[var(--upgrade-banner-fg)] flex-1 break-all">
        {upgrading
          ? t('chat.upgradeBanner.upgrading', { hostId, manager: mgrName })
          : t('chat.upgradeBanner.description', { hostId, manager: mgrName })}
      </span>
      {!upgrading && (
        <button
          type="button"
          onClick={() => void handleUpgrade()}
          className={cn(
            'shrink-0 flex items-center gap-1 text-xs font-medium',
            'text-[var(--upgrade-banner-fg)]',
            'hover:opacity-70 transition-opacity',
          )}
          title={t('chat.upgradeBanner.upgradeTitle', { manager: mgrName })}
        >
          <ArrowUpCircle size={12} />
          {t('chat.upgradeBanner.upgrade')}
        </button>
      )}
      {!upgrading && (
        <button
          type="button"
          onClick={() => void handleDismiss()}
          className="shrink-0 text-[var(--upgrade-banner-fg)] opacity-60 hover:opacity-100 transition-opacity"
          title={t('chat.upgradeBanner.dismissTitle')}
        >
          <X size={14} />
        </button>
      )}
    </div>
  );
}
