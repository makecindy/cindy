import type { ReactNode } from 'react';
import { BookOpen, Brain } from 'lucide-react';
import { useInRouterContext, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  botLearningRows,
  readBotLearningReceipts,
  type BotLearningReceipt,
} from '@cindy/maker-shared/bot-learning';
import { CHAT_BUBBLE_COLUMN_CLASS } from '@/components/chat/ChatBubble';
import { useMemoryEntryInspector } from '@/components/memory/memoryEntryInspectorContext';
import { memoryEntriesRoute } from '@/components/settings/memoryEntriesRoute';
import { cn } from '@/lib/utils';
import type { MakerMemoryTaskLocation } from '../../../shared/makerMemoryEntries';

export type LearningFooterSurface = 'teammate' | 'task' | 'task-readonly';

const ROW_CLASS = 'flex min-h-7 max-w-full items-center gap-2 text-left text-12 text-[var(--text-tertiary)]';

interface FooterEntry {
  rowKey: string;
  item: BotLearningReceipt;
  makerMemory: boolean;
}

function buildFooterEntries(receipts: unknown, surface: LearningFooterSurface): FooterEntry[] {
  const raw = readBotLearningReceipts(receipts);
  if (!raw.length) return [];
  if (surface !== 'teammate') {
    return raw
      .filter((item) => item.kind === 'memory')
      .map((item) => ({
        rowKey: `memory:${item.scope ?? ''}:${item.key}`,
        item,
        makerMemory: true,
      }));
  }
  const userMemories = raw.filter((item) => item.kind === 'memory' && item.scope === 'user');
  const companionOnly = raw.filter((item) => !(item.kind === 'memory' && item.scope === 'user'));
  const companionRows = botLearningRows(companionOnly);
  return [
    ...companionRows
      .filter((item) => item.kind === 'memory')
      .map((item) => ({
        rowKey: `companion:${item.kind}:${item.key}`,
        item,
        makerMemory: false,
      })),
    ...userMemories.map((item) => ({
      rowKey: `user-memory:${item.key}`,
      item,
      makerMemory: true,
    })),
    ...companionRows
      .filter((item) => item.kind === 'skill')
      .map((item) => ({
        rowKey: `companion:${item.kind}:${item.key}`,
        item,
        makerMemory: false,
      })),
  ];
}

export function BotLearningFooter({
  receipts,
  surface = 'teammate',
  task,
  remoteDeviceId = null,
}: {
  receipts: unknown;
  surface?: LearningFooterSurface;
  task?: MakerMemoryTaskLocation;
  remoteDeviceId?: string | null;
}) {
  const { t } = useTranslation();
  const inRouter = useInRouterContext();
  const inspector = useMemoryEntryInspector();
  const entries = buildFooterEntries(receipts, surface);
  if (!entries.length) return null;
  return (
    <div className={cn('mt-2 flex w-full min-w-0 flex-col items-start gap-1', CHAT_BUBBLE_COLUMN_CLASS)} data-bot-learning-footer>
      {entries.map(({ rowKey, item, makerMemory }) => {
        const Icon = item.kind === 'memory' ? Brain : BookOpen;
        const label = t(
          `bots.learning.${item.kind === 'memory' ? 'memory' : item.action === 'created' ? 'skillCreated' : 'skillUpdated'}`,
          { title: item.title },
        );
        const icon = <Icon size={13} className="shrink-0" aria-hidden />;
        const canInspect = Boolean(inspector && item.scope);
        const canOpen = surface !== 'task-readonly' && (
          makerMemory
            ? (remoteDeviceId ? canInspect : canInspect || inRouter)
            : inRouter
        );
        return canOpen ? (
          <OpenRow
            key={rowKey}
            item={item}
            makerMemory={makerMemory}
            task={task}
            remoteDeviceId={remoteDeviceId}
            inRouter={inRouter}
          >
            {icon}
            <span className="min-w-0 truncate underline underline-offset-4" title={label}>
              {label}
            </span>
          </OpenRow>
        ) : (
          <p key={rowKey} className={ROW_CLASS}>
            {icon}
            <span className="min-w-0 truncate" title={label}>
              {label}
            </span>
          </p>
        );
      })}
    </div>
  );
}

function OpenRow({
  item,
  makerMemory,
  task,
  remoteDeviceId,
  inRouter,
  children,
}: {
  item: BotLearningReceipt;
  makerMemory: boolean;
  task?: MakerMemoryTaskLocation;
  remoteDeviceId?: string | null;
  inRouter: boolean;
  children: ReactNode;
}) {
  const inspector = useMemoryEntryInspector();
  if (inRouter) {
    return (
      <RoutedOpenRow
        item={item}
        makerMemory={makerMemory}
        task={task}
        remoteDeviceId={remoteDeviceId}
      >
        {children}
      </RoutedOpenRow>
    );
  }
  return (
    <button
      type="button"
      className={cn(ROW_CLASS, 'hover:text-[var(--text-secondary)]')}
      onClick={() => {
        if (!inspector || !makerMemory || !item.scope) return;
        inspector.open({
          deviceId: remoteDeviceId,
          scope: item.scope,
          task: item.scope === 'project' ? task : null,
          filename: item.key,
          title: item.title,
        });
      }}
    >
      {children}
    </button>
  );
}

function RoutedOpenRow({
  item,
  makerMemory,
  task,
  remoteDeviceId,
  children,
}: {
  item: BotLearningReceipt;
  makerMemory: boolean;
  task?: MakerMemoryTaskLocation;
  remoteDeviceId?: string | null;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const [, setSearchParams] = useSearchParams();
  const inspector = useMemoryEntryInspector();
  return (
    <button
      type="button"
      className={cn(ROW_CLASS, 'hover:text-[var(--text-secondary)]')}
      onClick={() => {
        if (makerMemory) {
          if (inspector && item.scope) {
            inspector.open({
              deviceId: remoteDeviceId,
              scope: item.scope,
              task: item.scope === 'project' ? task : null,
              filename: item.key,
              title: item.title,
            });
            return;
          }
          if (!remoteDeviceId) {
            navigate(
              memoryEntriesRoute(
                item.scope === 'project' ? task : null,
                item.scope ? item.key : null,
              ),
            );
          }
          return;
        }
        setSearchParams((current) => {
          const next = new URLSearchParams(current);
          next.set('settings', '1');
          next.set('settingsPage', item.kind === 'memory' ? 'memory' : 'capabilities');
          return next;
        });
      }}
    >
      {children}
    </button>
  );
}
