/**
 * 后台命令查看视图的共用小部件:状态栏「后台命令」浮层与右栏「后台任务」命令详情共用,
 * 保证两处的命令块、输出块、复制、服务地址与停止行为一致。
 */

import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, ExternalLink, Square } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { stopBackgroundTask } from '@/lib/backgroundTaskStop';
import { reportBackgroundTaskStopFailure } from '@/lib/backgroundTaskStopFailure';
import { openUrlInSidebarBrowser } from '@/features/right-sidebar/lib/openInSidebarBrowser';
import type { BackgroundTaskOutputTailResult } from '../../../shared/backgroundTaskOutput';

const ICON_BUTTON_CLASS =
  'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-default disabled:opacity-50';

/** 复制按钮:点击后图标短暂换成对勾,文案换成「已复制」。 */
export function CopyTextButton({ text, label }: { text: string; label: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timerRef.current), []);
  const handleCopy = useCallback(
    (event: MouseEvent) => {
      event.stopPropagation();
      void navigator.clipboard
        .writeText(text)
        .then(() => {
          setCopied(true);
          clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => setCopied(false), 1500);
        })
        .catch(() => {
          // 剪贴板不可用时保持原样,不打断查看。
        });
    },
    [text],
  );
  const tip = copied ? t('chat.backgroundCommands.copied') : label;
  return (
    <Tip text={tip} side="bottom">
      <button type="button" onClick={handleCopy} aria-label={label} className={ICON_BUTTON_CLASS}>
        {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      </button>
    </Tip>
  );
}

/** 单条后台命令的停止按钮:在飞防连点,状态翻转交给任务事件流收口(不改本地状态)。 */
export function BackgroundCommandStopButton({
  sessionId,
  taskId,
  label,
  withText = false,
}: {
  sessionId: string;
  taskId: string;
  label: string;
  /** 带文字的次级按钮(详情页头部);缺省为图标按钮。 */
  withText?: boolean;
}) {
  const { t } = useTranslation();
  const [stopping, setStopping] = useState(false);
  const handleStop = useCallback(
    (event: MouseEvent) => {
      event.stopPropagation();
      if (stopping) return;
      setStopping(true);
      void stopBackgroundTask(sessionId, taskId)
        .catch((error: unknown) => reportBackgroundTaskStopFailure(error, t))
        .finally(() => setStopping(false));
    },
    [sessionId, taskId, stopping, t],
  );
  if (withText) {
    return (
      <Button variant="secondary" size="sm" compact loading={stopping} onClick={handleStop}>
        <Square size={11} aria-hidden="true" />
        {label}
      </Button>
    );
  }
  return (
    <Tip text={stopping ? t('rightSidebar.backgroundTasks.stopping') : label} side="bottom">
      <button
        type="button"
        onClick={handleStop}
        aria-label={label}
        aria-disabled={stopping || undefined}
        className={cn(ICON_BUTTON_CLASS, stopping && 'cursor-default opacity-50')}
      >
        <Square size={11} aria-hidden="true" />
      </button>
    </Tip>
  );
}

function formatHostPort(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return url;
  }
}

/**
 * 服务地址胶囊:点击在侧栏浏览器里打开。命令跑在另一台电脑上(device-link 远程会话)时,
 * 地址指向那台电脑,侧栏浏览器在这台电脑上打开会连错机器 —— 只展示地址并说明,不给打开。
 */
export function ServiceUrlChip({
  sessionId,
  url,
  onOtherComputer = false,
}: {
  sessionId: string;
  url: string;
  onOtherComputer?: boolean;
}) {
  const { t } = useTranslation();
  if (onOtherComputer) {
    const note = t('chat.backgroundCommands.serviceOnOtherComputer');
    return (
      <Tip text={note} side="bottom">
        <span
          data-service-url-remote="true"
          className="inline-flex h-5 min-w-0 shrink items-center rounded-full bg-[var(--surface-chip)] px-1.5 font-mono text-11 text-[var(--text-secondary)]"
        >
          <span className="truncate">{formatHostPort(url)}</span>
          <span className="sr-only">{note}</span>
        </span>
      </Tip>
    );
  }
  const label = t('chat.backgroundCommands.openService', { url });
  return (
    <Tip text={label} side="bottom">
      <button
        type="button"
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          void openUrlInSidebarBrowser(sessionId, url);
        }}
        className="inline-flex h-5 min-w-0 shrink items-center gap-1 rounded-full bg-[var(--surface-chip)] px-1.5 font-mono text-11 text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <span className="truncate">{formatHostPort(url)}</span>
        <ExternalLink size={11} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden="true" />
      </button>
    </Tip>
  );
}

/** 命令原文(保留换行,过长可滚动)。 */
export function CommandBlock({ command, className }: { command: string; className?: string }) {
  return (
    <pre
      data-background-command-text="true"
      className={cn(
        'max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[var(--surface-chip)] px-2 py-1.5 font-mono text-12 leading-[1.333] text-[var(--text-primary)]',
        className,
      )}
    >
      {command}
    </pre>
  );
}

/** 输出末尾若干行,每行单独截断(浮层宽度有限,不折行)。 */
export function OutputLinesBlock({ lines }: { lines: readonly string[] }) {
  return (
    <div
      data-background-command-output="true"
      className="overflow-hidden rounded-lg bg-[var(--surface-chip)] px-2 py-1.5 font-mono text-11 leading-[1.455] text-[var(--text-secondary)]"
    >
      {lines.map((line, index) => (
        <div key={index} title={line} className="min-h-4 truncate whitespace-pre">
          {line}
        </div>
      ))}
    </div>
  );
}

/** 读不到输出时的说明:按原因与会话来源给出用户能理解的一句话。 */
export function outputUnavailableMessageKey(
  result: Extract<BackgroundTaskOutputTailResult, { ok: false }>,
  context: { remote: boolean; running: boolean },
): string {
  if (result.reason === 'not_found') return 'chat.backgroundCommands.outputCleaned';
  if (context.remote) return 'chat.backgroundCommands.outputUnavailableRemote';
  if (!context.running) return 'chat.backgroundCommands.outputUnavailableEnded';
  return 'chat.backgroundCommands.outputUnavailable';
}
