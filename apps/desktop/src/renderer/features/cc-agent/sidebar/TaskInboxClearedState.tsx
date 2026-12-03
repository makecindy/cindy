import { Armchair, Coffee, Headphones, MoonStar, Sprout, Sun, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/**
 * 待处理清空后的鼓励（task-inbox.md「清空待处理」）：一个安静的线性图标加两行文案，
 * 每次清空随机挑一套，让用户知道事情都处理完了、可以歇一会儿。只用中性色，不加动画。
 */
const CLEARED_MOODS = [
  { id: 'coffee', Icon: Coffee },
  { id: 'sun', Icon: Sun },
  { id: 'moon', Icon: MoonStar },
  { id: 'sprout', Icon: Sprout },
  { id: 'armchair', Icon: Armchair },
  { id: 'music', Icon: Headphones },
] as const satisfies readonly { id: string; Icon: LucideIcon }[];

export function randomClearedMood(random = Math.random, exclude?: string): string {
  const pool = exclude ? CLEARED_MOODS.filter(item => item.id !== exclude) : CLEARED_MOODS;
  const list = pool.length > 0 ? pool : CLEARED_MOODS;
  return list[Math.floor(random() * list.length) % list.length].id;
}

export function TaskInboxClearedState({ moodId }: { moodId: string }) {
  const { t } = useTranslation();
  const mood = CLEARED_MOODS.find(item => item.id === moodId) ?? CLEARED_MOODS[0];
  const { Icon } = mood;
  return (
    <div data-inbox-cleared={mood.id} className="flex flex-col items-center gap-2 px-4 pt-4 pb-5 text-center">
      <div className="flex size-12 items-center justify-center rounded-full bg-sidebar-item-hover">
        <Icon size={22} strokeWidth={1.5} className="text-[var(--sidebar-list-muted)]" aria-hidden />
      </div>
      <p className="mt-1 text-sm font-medium text-foreground">{t(`ccAgent.sidebar.inbox.cleared.${mood.id}.title`)}</p>
      <p className="max-w-[220px] text-xs leading-relaxed text-[var(--sidebar-list-muted)]">
        {t(`ccAgent.sidebar.inbox.cleared.${mood.id}.body`)}
      </p>
    </div>
  );
}
