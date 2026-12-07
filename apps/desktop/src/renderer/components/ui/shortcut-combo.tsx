/**
 * ShortcutCombo — 快捷键独立物理键帽原语（DESIGN.md 等宽快捷键规范）。
 *
 * 将组合键拆分为逐键 <kbd> 单元（如 ⌘ K、Ctrl Shift P），供设置页与快捷键速查表共用；
 * 圆角沿用 DESIGN.md §5 键帽 4px 规范，配色全部走语义 Token。
 */

import * as React from 'react';

import {
  formatAppShortcutCombo,
  tokenizeAppShortcutCombo,
  tokenizeAppShortcutModifiers,
  type AppShortcutCombo,
  type AppShortcutModifiers,
  type ShortcutKeyToken,
} from '../../../shared/appShortcuts';
import { cn } from '@/lib/utils';

type KeycapTone = 'default' | 'muted' | 'active';
type KeycapSize = 'sm' | 'md';

const TONE_CLASS: Record<KeycapTone, string> = {
  default: 'border-[var(--border-default)] bg-[var(--surface-chip)] text-[var(--text-primary)]',
  muted:
    'border-[var(--settings-theme-card-border)] bg-[var(--perm-code-bg)] text-[var(--text-tertiary)]',
  active: 'border-[var(--focus-ring)] bg-[var(--accent-cta-bg)] text-[var(--surface-on-card)]',
};

const SIZE_CLASS: Record<KeycapSize, string> = {
  sm: 'h-5 min-w-5 px-1.5 text-11',
  md: 'h-6 min-w-6 px-1.5 text-11',
};

interface KeycapGroup {
  key: string;
  ariaLabel?: string;
  tokens: readonly ShortcutKeyToken[];
}

function KeycapGroups({
  groups,
  tone = 'default',
  size = 'md',
  separator = '/',
  dimSecondary = false,
  className,
}: {
  groups: readonly KeycapGroup[];
  tone?: KeycapTone;
  size?: KeycapSize;
  separator?: '/' | '–';
  dimSecondary?: boolean;
  className?: string;
}) {
  if (groups.length === 0) return null;
  return (
    <span className={cn('inline-flex flex-wrap items-center justify-end gap-1', className)}>
      {groups.map((group, groupIndex) => {
        const isSecondary = dimSecondary && groupIndex > 0;
        const effectiveTone: KeycapTone = isSecondary ? 'muted' : tone;
        return (
          <React.Fragment key={group.key}>
            {groupIndex > 0 && (
              <span aria-hidden="true" className="px-0.5 text-11 text-[var(--text-tertiary)]">
                {separator}
              </span>
            )}
            <span aria-label={group.ariaLabel} className="inline-flex items-center gap-0.5">
              {group.tokens.map((token, tokenIndex) => (
                <kbd
                  key={`${token.label}-${tokenIndex}`}
                  aria-hidden={group.ariaLabel ? true : undefined}
                  className={cn(
                    'inline-flex shrink-0 select-none items-center justify-center rounded-[4px] border font-mono font-medium leading-none transition-colors duration-[var(--motion-fast)]',
                    SIZE_CLASS[size],
                    token.isSymbol && size === 'md' && 'px-1 text-12',
                    TONE_CLASS[effectiveTone],
                    isSecondary &&
                      'group-hover/keycap:border-[var(--border-default)] group-hover/keycap:bg-[var(--surface-chip)] group-hover/keycap:text-[var(--text-primary)]',
                  )}
                >
                  {token.label}
                </kbd>
              ))}
            </span>
          </React.Fragment>
        );
      })}
    </span>
  );
}

export function ShortcutCombo({
  combos,
  platform,
  tone = 'default',
  size = 'md',
  separator = '/',
  className,
}: {
  combos: readonly AppShortcutCombo[];
  platform: string;
  tone?: KeycapTone;
  size?: KeycapSize;
  separator?: '/' | '–';
  className?: string;
}) {
  const groups: KeycapGroup[] = combos.map((combo, index) => ({
    key: `${combo.code}-${combo.meta ? 1 : 0}${combo.ctrl ? 1 : 0}${combo.alt ? 1 : 0}${combo.shift ? 1 : 0}-${index}`,
    ariaLabel: formatAppShortcutCombo(combo, platform),
    tokens: tokenizeAppShortcutCombo(combo, platform),
  }));
  return (
    <KeycapGroups
      groups={groups}
      tone={tone}
      size={size}
      separator={separator}
      dimSecondary={separator === '/'}
      className={className}
    />
  );
}

export function ShortcutModifierPreview({
  modifiers,
  platform,
  size = 'md',
}: {
  modifiers: AppShortcutModifiers;
  platform: string;
  size?: KeycapSize;
}) {
  const tokens = tokenizeAppShortcutModifiers(modifiers, platform);
  if (tokens.length === 0) return null;
  return <KeycapGroups groups={[{ key: 'live', tokens }]} tone="active" size={size} />;
}

/** 直接从结构化键帽单元渲染只读组合键（如语音输入、消息发送），避免反向解析文本丢失 `/`、`+` 等标点主键。 */
export function ShortcutTokenGroups({
  groups,
  tone = 'muted',
  size = 'sm',
  separator = '/',
  className,
}: {
  groups: readonly (readonly ShortcutKeyToken[])[];
  tone?: KeycapTone;
  size?: KeycapSize;
  separator?: '/' | '–';
  className?: string;
}) {
  const normalizedGroups: KeycapGroup[] = groups
    .filter((tokens) => tokens.length > 0)
    .map((tokens, index) => ({
      key: `${tokens.map((t) => t.label).join('-')}-${index}`,
      tokens,
    }));
  return (
    <KeycapGroups
      groups={normalizedGroups}
      tone={tone}
      size={size}
      separator={separator}
      className={className}
    />
  );
}
