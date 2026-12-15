import { Users } from 'lucide-react';
import { useId } from 'react';

import { cn } from '@/lib/utils';
import type { BotGroupMemberView } from '../../../shared/botGroupChat';
import { BotAvatar } from './BotAvatar';

type AvatarMember = Pick<BotGroupMemberView, 'botId' | 'name' | 'avatar' | 'avatarColor'>;
type GroupPicture = { name: string; avatarUrl?: string | null };

function AvatarCutout({ id, holes }: { id: string; holes: readonly { x: number; y: number; radius: number }[] }) {
  return <svg aria-hidden width="0" height="0" className="absolute pointer-events-none">
    <defs>
      <mask id={id} maskUnits="objectBoundingBox" maskContentUnits="objectBoundingBox" x="0" y="0" width="1" height="1" style={{ maskType: 'luminance' }}>
        <rect width="1" height="1" fill="white" />
        {holes.map((hole, index) => <circle key={index} cx={hole.x} cy={hole.y} r={hole.radius} fill="black" />)}
      </mask>
    </defs>
  </svg>;
}

export function BotGroupSidebarAvatar({
  members,
  group,
  compact = false,
}: {
  members: readonly AvatarMember[];
  group?: GroupPicture;
  compact?: boolean;
}) {
  const maskId = useId();
  const frameClass = compact ? 'h-9 w-9' : 'h-11 w-11';
  const [first, second] = members;
  if (group?.avatarUrl) return <BotAvatar bot={group} size={compact ? 'strip' : 'row'} />;
  if (!first) {
    return (
      <span
        aria-hidden
        className={cn(
          'flex shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-tertiary)]',
          frameClass,
        )}
      >
        <Users size={16} />
      </span>
    );
  }
  if (!second) return <BotAvatar bot={first} size={compact ? 'strip' : 'row'} />;
  if (members.length >= 3) {
    const visible = members.slice(0, 5).reverse();
    const diameter = visible.length === 3 ? 60 : visible.length === 4 ? 55 : 50;
    const radius = (100 - diameter) / 2;
    const positions = visible.map((_, index) => {
      const angle = (-3 * Math.PI) / 4 + (index * 2 * Math.PI) / visible.length;
      return { x: radius * (1 + Math.cos(angle)), y: radius * (1 + Math.sin(angle)) };
    });
    return (
      <span aria-hidden className={cn('relative flex shrink-0', frameClass)}>
        {visible.map((member, index) => {
          const position = positions[index];
          const id = `${maskId}-${index}`;
          const holes = positions.slice(index + 1).map(front => ({
            x: (front.x - position.x) / diameter + 0.5,
            y: (front.y - position.y) / diameter + 0.5,
            radius: 0.5,
          }));
          return (
            <span
              key={member.botId}
              className={cn('absolute flex rounded-full', compact && visible.length === 5 ? 'p-px' : 'p-0.5')}
              style={{
                width: `${diameter}%`,
                height: `${diameter}%`,
                left: `${position.x}%`,
                top: `${position.y}%`,
                maskImage: holes.length ? `url("#${id}")` : undefined,
              }}
            >
              {holes.length > 0 && <AvatarCutout id={id} holes={holes} />}
              <BotAvatar bot={member} size="xs" className="h-full w-full text-11" />
            </span>
          );
        })}
      </span>
    );
  }
  const backSize = compact ? 26 : 30;
  const frontSize = backSize + 4;
  const frameSize = compact ? 36 : 44;
  const frontCenter = (frameSize - frontSize / 2) / backSize;
  return (
    <span aria-hidden className={cn('relative flex shrink-0', frameClass)}>
      <span className={cn('absolute left-0 top-0 flex', compact ? 'size-[26px]' : 'size-[30px]')}
        style={{ maskImage: `url("#${maskId}")` }}>
        <AvatarCutout id={maskId} holes={[{ x: frontCenter, y: frontCenter, radius: frontSize / (2 * backSize) }]} />
        <BotAvatar
          bot={second}
          size="xs"
          className={compact ? 'size-[26px] text-12' : 'size-[30px] text-14'}
        />
      </span>
      <span className="absolute bottom-0 right-0 flex rounded-full p-0.5">
        <BotAvatar
          bot={first}
          size="xs"
          className={compact ? 'size-[26px] text-12' : 'size-[30px] text-14'}
        />
      </span>
    </span>
  );
}

export function BotGroupAvatarStack({
  members,
  group,
  size = 'xs',
  max = 3,
  className,
}: {
  members: readonly AvatarMember[];
  group?: GroupPicture;
  size?: 'xs' | 'md';
  max?: number;
  className?: string;
}) {
  if (group?.avatarUrl) return <span aria-hidden className={cn('flex shrink-0 items-center', className)}><BotAvatar bot={group} size={size} /></span>;
  const visible = members.slice(0, max);
  return (
    <span aria-hidden className={cn('flex shrink-0 items-center', className)}>
      {visible.map((member, index) => (
        <span
          key={member.botId}
          className={cn(
            'flex rounded-full border-2 border-[var(--surface)]',
            index > 0 && (size === 'xs' ? '-ml-2' : '-ml-3'),
          )}
        >
          <BotAvatar bot={member} size={size} />
        </span>
      ))}
    </span>
  );
}
