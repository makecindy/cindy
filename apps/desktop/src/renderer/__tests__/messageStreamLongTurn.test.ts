import { projectWorkActivities } from '@cindy/maker-shared/work-activity-projection';
import { describe, expect, it } from 'vitest';
import {
  botProcessItems,
  buildRenderItems,
  collectDeleteAnchorClientIds,
  collectTaskImageGallery,
  groupWorkRuns,
  type RenderItem,
} from '../components/chat/MessageStream';
import type { ChatMessage } from '@/lib/makerChatStore';

const STEP_COUNT = 150_000;

const at = (index: number) => new Date(Date.UTC(2026, 0, 1) + index).toISOString();
const prompt: ChatMessage = { clientId: 'prompt', role: 'user', content: 'go', createdAt: at(0) };
const tool = (index: number): ChatMessage => ({
  clientId: `tool-${index}`,
  role: 'tool_use',
  content: '',
  toolName: 'Bash',
  toolUseId: `use-${index}`,
  toolInput: { command: 'pwd' },
  createdAt: at(index),
});
const thinking = (index: number): ChatMessage => ({
  clientId: `thinking-${index}`,
  role: 'thinking',
  content: 'next',
  createdAt: at(index),
});
const commentary = (index: number): ChatMessage => ({
  clientId: `note-${index}`,
  role: 'assistant',
  content: 'note',
  assistantPhase: 'commentary',
  createdAt: at(index),
});
const turnOf = (step: (index: number) => ChatMessage) => [
  prompt,
  ...Array.from({ length: STEP_COUNT }, (_, index) => step(index + 1)),
];
const project = (messages: ChatMessage[]): RenderItem[] =>
  groupWorkRuns(buildRenderItems(messages).items, false);

describe('a single turn with more steps than a call can take as arguments', () => {
  it('keeps every step of one tool run addressable and projectable', () => {
    const messages = turnOf(tool);
    const items = project(messages);
    const ids = collectDeleteAnchorClientIds(items, true);
    expect(ids).toHaveLength(messages.length);
    expect(ids[0]).toBe('prompt');
    expect(ids.at(-1)).toBe(`tool-${STEP_COUNT}`);

    const segments = items
      .flatMap((item): readonly RenderItem[] => (item.type === 'work_group' ? item.children : [item]))
      .filter((item) => item.type === 'tool_segment');
    expect(segments).toHaveLength(1);
    const { activities } = projectWorkActivities(
      segments.map((segment) => ({ ...segment, kind: 'tools' as const })),
      false,
    );
    expect(activities).toHaveLength(STEP_COUNT);
  });

  it('keeps every step when thinking and tools alternate', () => {
    const messages = turnOf((index) => (index % 2 === 0 ? tool(index) : thinking(index)));
    const ids = collectDeleteAnchorClientIds(project(messages), true);
    expect(ids).toEqual(messages.map((message) => message.clientId));
  });

  it('keeps every image of one item in the task gallery, fresh and cached', () => {
    const [item] = project([prompt]);
    const images = Array.from({ length: STEP_COUNT }, (_, index) => ({ src: `xdt-image://image-${index}` }));
    const cache = { context: undefined, entries: new Map() };
    const collect = () => collectTaskImageGallery([item!], () => images, { cache: new Map() } as never, undefined, cache);
    const fresh = collect();
    expect(fresh.map((image) => image.src)).toEqual(images.map((image) => image.src));
    expect(collect()).toEqual(fresh);
  });

  it('keeps every progress note of a companion turn', () => {
    const messages = turnOf(commentary);
    const items = botProcessItems(project(messages), false);
    expect(collectDeleteAnchorClientIds(items, true)).toEqual(messages.map((message) => message.clientId));
  });
});
