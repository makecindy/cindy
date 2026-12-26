import { decideMcpAppRetention, finishMcpAppRetention, type McpAppRetentionEntry, type McpAppRetentionVisibility } from '../shared/mcpAppRetention';

export type { McpAppRetentionVisibility } from '../shared/mcpAppRetention';

export interface McpAppRetentionTag {
  readonly owner: string;
  readonly caller: string;
  readonly viewId: string;
  readonly mount: object;
  readonly generation: number;
}

export interface McpAppRetentionObservation {
  readonly visible: boolean;
  readonly entry?: McpAppRetentionEntry;
  readonly suspend?: boolean;
}

export type McpAppRetentionClose = (tag: McpAppRetentionTag, kind: 'ordinary' | 'retained') => void;
export type McpAppRetentionCompletion = 'host-eviction' | 'host-unavailable' | 'hidden-activity';

export interface McpAppRetentionScheduler {
  observe(tag: McpAppRetentionTag, visibility: McpAppRetentionVisibility, lastInteractionAt: number): McpAppRetentionObservation;
  cancelRetention(tag: McpAppRetentionTag): void;
  finishRetention(tag: McpAppRetentionTag, event: McpAppRetentionCompletion): void;
}

export type CreateMcpAppRetentionScheduler = (onClose: McpAppRetentionClose) => McpAppRetentionScheduler;

interface RetentionRecord {
  tag: McpAppRetentionTag;
  entry: McpAppRetentionEntry;
}

function sameRetentionRound(first: McpAppRetentionTag, second: McpAppRetentionTag): boolean {
  return first.mount === second.mount && first.owner === second.owner && first.caller === second.caller &&
    first.viewId === second.viewId && first.generation === second.generation;
}

export const createMcpAppRetentionScheduler: CreateMcpAppRetentionScheduler = onClose => {
  const active = new Map<object, RetentionRecord>();
  const latest = new WeakMap<object, { tag: McpAppRetentionTag; ended: boolean }>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function end(tag: McpAppRetentionTag): void {
    active.delete(tag.mount);
    latest.set(tag.mount, { tag, ended: true });
  }

  function schedule(): void {
    clearTimeout(timer);
    const expiresAt = Math.min(...Array.from(active.values(), item => item.entry.expiresAt));
    timer = Number.isFinite(expiresAt) ? setTimeout(expire, Math.max(0, expiresAt - Date.now())) : undefined;
  }

  function expire(): void {
    const now = Date.now();
    const closed = [...active.values()].filter(item => item.entry.expiresAt <= now);
    for (const { tag } of closed) end(tag);
    schedule();
    for (const { tag, entry } of closed) onClose(tag, entry.windowHidden ? 'retained' : 'ordinary');
  }

  return {
    observe(tag, visibility, lastInteractionAt) {
      const visible = visibility.windowVisible && visibility.regionVisible && visibility.intersecting;
      const previous = latest.get(tag.mount);
      if (previous && (tag.generation < previous.tag.generation ||
        (tag.generation === previous.tag.generation && (previous.ended || !sameRetentionRound(tag, previous.tag))))) return { visible };

      if (previous && tag.generation > previous.tag.generation) active.delete(tag.mount);
      latest.set(tag.mount, { tag, ended: false });
      const current = active.get(tag.mount);
      const now = Date.now();
      const decision = decideMcpAppRetention(Array.from(active.values(), item => item.entry), { ...tag, lastInteractionAt }, {
        layer: 'window', ...visibility, now,
      });
      const entry = decision.retained.find(item => item.mount === tag.mount);
      if (entry) {
        active.set(tag.mount, { tag, entry });
      } else if (current) {
        end(tag);
      }

      const closed = decision.evicted.flatMap(evicted => {
        const evictedTag = evicted.mount === tag.mount ? tag : evicted.mount && active.get(evicted.mount)?.tag;
        if (!evictedTag) return [];
        end(evictedTag);
        return [{ tag: evictedTag, entry: evicted }];
      });
      schedule();
      for (const item of closed) onClose(item.tag, item.entry.windowHidden ? 'retained' : 'ordinary');
      return { visible: decision.visible, entry, suspend: decision.suspend };
    },
    cancelRetention(tag) {
      const previous = latest.get(tag.mount);
      if (previous && !sameRetentionRound(previous.tag, tag)) return;
      end(tag);
      schedule();
    },
    finishRetention(tag, event) {
      const item = active.get(tag.mount);
      if (!item || !sameRetentionRound(item.tag, tag)) return;
      const { close } = finishMcpAppRetention([item.entry], { ...tag, now: Date.now(), event });
      if (!close) return;
      end(tag);
      schedule();
      onClose(tag, close.retainedHandshake ? 'retained' : 'ordinary');
    },
  };
};
