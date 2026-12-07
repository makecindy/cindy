import { FileTypeTile } from '@/components/ui/file-type-tile';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
/**
 * GhostGrantConfirmCard
 * ---------------------------------------------------------------------------
 * ghost_call 过户 workdir 外文件的确认卡片(kind='ghost_grant_confirm')。
 * 两层策略(2026-07-14 定案):workdir 内自动放行;workdir 外由 main 侧
 * GhostGrantConfirmBridge 推清单到这里,用户看清「哪个意识、哪些文件、
 * 什么路径」后点允许,main 才继续过户——决定权在点击上,模型点不了按钮。
 *
 * 展示要素:目标意识名 + 通道语义说明 + 逐条文件(图片带真实字节缩略预览,
 * 目录带文件数/总体积),完整绝对路径必须可见(知情授权的前提)。
 *
 * 视觉对齐 RenameSessionsConfirmCard(替换 ChatInput 的占位卡片)。
 *
 * Keyboard shortcuts:
 *   Ctrl/Cmd+Enter → 允许
 *   Esc            → 拒绝
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Folder, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { shouldCardShortcutYield } from '@/lib/editableKeyboardTarget';
import { useSplitPaneFocus } from '@/features/cc-agent/splitPaneFocus';
import { cn } from '@/lib/utils';
import type { PendingGhostGrantConfirm } from '@/lib/makerChatStore';
import { Checkbox } from '@/components/ui/checkbox';

interface GhostGrantConfirmCardProps {
  pending: PendingGhostGrantConfirm;
  onRespond: (
    requestId: string,
    result: { confirmed: true; allowDirs?: boolean } | { confirmed: false },
  ) => void;
  /** SplitGroup / 非可见窗格传入 false，避免后台窗格响应 window 快捷键。 */
  shortcutsEnabled?: boolean;
  /** 只读任务视图禁止点击或快捷键提交宿主文件授权。 */
  readOnly?: boolean;
}

export function GhostGrantConfirmCard({
  pending,
  onRespond,
  shortcutsEnabled = true,
  readOnly = false,
}: GhostGrantConfirmCardProps) {
  const { t } = useTranslation();
  const isPaneFocused = useSplitPaneFocus();
  const cardRef = useRef<HTMLFieldSetElement>(null);
  const actionsDisabled = readOnly || Boolean(pending.submitting);
  const showShortcutHint = !readOnly && shortcutsEnabled && isPaneFocused;
  // 目录级授权勾选(仅 attachments 通道展示):允许的同时把文件所在目录记入
  // 会话级记忆,同目录后续媒体文件免弹——跨调用批量任务只点一次。
  const [allowDirs, setAllowDirs] = useState(false);

  // 同会话连续两次确认(新 requestId)时重置勾选,不让上一单的选择泄漏到下一单。
  useEffect(() => {
    setAllowDirs(false);
  }, [pending.requestId]);

  const handleAllow = useCallback(() => {
    if (actionsDisabled) return;
    onRespond(pending.requestId, { confirmed: true, ...(allowDirs ? { allowDirs: true } : {}) });
  }, [onRespond, pending.requestId, allowDirs, actionsDisabled]);

  const handleDeny = useCallback(() => {
    if (actionsDisabled) return;
    onRespond(pending.requestId, { confirmed: false });
  }, [onRespond, pending.requestId, actionsDisabled]);

  useEffect(() => {
    if (!showShortcutHint || actionsDisabled) return;
    const handler = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (e.key !== 'Enter' && e.key !== 'Escape') return;
      if (e.key === 'Enter' && !(e.ctrlKey || e.metaKey)) return;
      const shortcutKind = e.key === 'Escape' ? 'dismiss' : 'modifiedActivate';
      if (shouldCardShortcutYield(e, shortcutKind, cardRef.current)) return;
      e.preventDefault();
      if (e.key === 'Escape') handleDeny();
      else handleAllow();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [showShortcutHint, actionsDisabled, handleAllow, handleDeny]);

  const descriptionKey =
    pending.lane === 'attachments'
      ? 'ghostGrant.confirm.descriptionAttachments'
      : pending.lane === 'dir'
        ? 'ghostGrant.confirm.descriptionDir'
        : pending.lane === 'reveal_path'
          ? 'ghostGrant.confirm.descriptionRevealPath'
          : pending.lane === 'fs_write'
            ? 'ghostGrant.confirm.descriptionFsWrite'
            : pending.lane === 'workspace'
              ? 'ghostGrant.confirm.descriptionWorkspace'
              : pending.lane === 'forge_source'
                ? pending.sourceTool === 'ghost_forge_install'
                  ? 'ghostGrant.confirm.descriptionForgeInstall'
                  : pending.sourceTool === 'ghost_forge_scaffold'
                    ? 'ghostGrant.confirm.descriptionForgeScaffold'
                    : pending.sourceTool === 'ghost_forge_pack'
                      ? 'ghostGrant.confirm.descriptionForgePack'
                      : 'ghostGrant.confirm.descriptionForgeSource'
                : pending.lane === 'outside_workdir'
                  ? pending.operation === 'read'
                    ? 'ghostGrant.confirm.descriptionOutsideRead'
                    : pending.operation === 'write'
                      ? 'ghostGrant.confirm.descriptionOutsideWrite'
                      : 'ghostGrant.confirm.descriptionOutsideWorkdir'
                  : pending.lane === 'handoff'
                    ? 'ghostGrant.confirm.descriptionHandoff'
                    : 'ghostGrant.confirm.descriptionSaveDir';

  return (
    <fieldset
      ref={cardRef}
      disabled={actionsDisabled}
      aria-busy={pending.submitting}
      className={cn(
        'w-full max-w-[914px] rounded-xl border p-4',
        'border-[var(--chat-input-border)] bg-[var(--chat-input-bg)]',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-15 font-medium leading-tight text-[var(--chat-input-text)]">
            {t(
              pending.lane === 'reveal_path'
                ? 'ghostGrant.confirm.titleRevealPath'
                : 'ghostGrant.confirm.title',
              { name: pending.ghostName },
            )}
          </p>
          <p className="mt-1 text-12 leading-relaxed text-[var(--status-bar-meta)]">
            {t(descriptionKey)}
          </p>
        </div>
        <Badge tone="outline" size="md">
          {t('ghostGrant.confirm.count', { count: pending.items.length })}
        </Badge>
      </div>

      {/* 文件清单:自适应高度,超出封顶滚动。上限 = 4 整行 + 半行(行高 ≈65px:
          48px 缩略图 + py-2 + 分隔线)——刻意露出第 5 条的半截,让"还能往下滚"
          一眼可见(整 4 条收边会看起来像全部内容)。 */}
      <div className="mt-3 max-h-[296px] overflow-y-auto rounded-lg border border-[var(--perm-code-border)] bg-[var(--perm-code-bg)]">
        {pending.items.map((item, idx) => (
          <div
            key={`${item.absPath}#${idx}`}
            className="flex items-center gap-3 border-b border-[var(--chat-input-border)] px-3 py-2 last:border-b-0"
          >
            {item.previewDataUrl ? (
              <img
                src={item.previewDataUrl}
                alt={item.name}
                className="size-12 shrink-0 rounded-lg border border-[var(--chat-input-border)] object-cover"
              />
            ) : (
              <span className="flex size-12 shrink-0 items-center justify-center rounded-lg border border-[var(--chat-input-border)] text-[var(--status-bar-meta)]">
                {item.isDirectory ? <Folder className="size-5" /> : <FileTypeTile name={item.name} mimeType={item.mimeType} />}
              </span>
            )}
            <div className="min-w-0">
              <p className="truncate text-13 font-medium text-[var(--chat-input-text)]">{item.name}</p>
              <p className="mt-0.5 truncate text-11 text-[var(--status-bar-meta)]" title={item.absPath}>
                {item.absPath}
              </p>
              <p className="mt-0.5 text-11 text-[var(--status-bar-meta)]">
                {item.isDirectory && typeof item.fileCount === 'number'
                  ? t('ghostGrant.confirm.dirMeta', {
                      count: item.fileCount,
                      size: formatBytes(item.size),
                    })
                  : item.isDirectory
                    ? t('ghostGrant.confirm.directory')
                    : formatBytes(item.size)}
              </p>
            </div>
          </div>
        ))}
      </div>

      {pending.lane === 'attachments' ? (
        <label className="mt-3 flex cursor-pointer items-center gap-2 text-12 text-[var(--status-bar-meta)]">
          <Checkbox
            checked={allowDirs}
            disabled={actionsDisabled}
            onChange={(e) => setAllowDirs(e.target.checked)}
          />
          <span>{t('ghostGrant.confirm.allowDirs')}</span>
        </label>
      ) : null}

      <div className="mt-4 flex items-center justify-end gap-2">
        <Button
          variant="secondary"
          size="md"
          compact
          type="button"
          disabled={actionsDisabled}
          onClick={handleDeny}
        >
          <X className="size-4" />
          <span>{t('ghostGrant.confirm.deny')}</span>
        </Button>
        <Button
          variant="cta"
          palette="permission"
          size="md"
          compact
          type="button"
          disabled={actionsDisabled}
          aria-busy={pending.submitting}
          onClick={handleAllow}
        >
          <Check className="size-4" />
          <span>
            {pending.submitting
              ? t('newChat.permissionPrompt.submitting')
              : t('ghostGrant.confirm.allow')}
          </span>
          {showShortcutHint ? (
            <Kbd tone="onSolid">
              {window.electronAPI?.platform === 'darwin' ? '⌘↵' : 'Ctrl+Enter'}
            </Kbd>
          ) : null}
        </Button>
      </div>
    </fieldset>
  );
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes;
  let unit = '';
  for (const u of units) {
    value /= 1024;
    unit = u;
    if (value < 1024) break;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}
