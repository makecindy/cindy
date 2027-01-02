import { expect, it, vi } from 'vitest';
import { createSilentTurnGate } from '@cindy/maker-shared/silent-turn-fold';
import {
  silentTurnSceneAt,
  silentTurnsLiveStages,
  silentTurnsLiveVisualMessages,
  silentTurnsTopicSummaries,
  silentTurnsTopicVisualMessages,
  silentTurnsVisualMessages,
} from '@/debug/silentTurnsVisualFixture';
import { projectCompanionSilentTurns, unfoldSilentTurns } from '@/session/companionSilentTurns';
import { companionProcessItems } from '@/session/companionConversationPresentation';
import { buildMobileMessageRenderItems } from '@/session/messageRenderModel';
import type { RemoteMessage } from '@/session/types';

vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));

const NOW = Date.UTC(2026, 11, 20, 4);

function fold(messages: RemoteMessage[]) {
  const hidden = new Set<string>();
  const unfolded = companionProcessItems(
    buildMobileMessageRenderItems(messages, { retainSyntheticTriggers: true, keepHiddenTurnBoundaries: true }),
    false, first => hidden.add(first.key));
  return { unfolded, items: projectCompanionSilentTurns(unfolded, createSilentTurnGate(), hidden).items };
}

it('offers a long companion conversation whose silent turns fold around every visible kind', () => {
  const messages = silentTurnsVisualMessages(NOW);
  expect(messages.length).toBeGreaterThan(1_900);
  expect(messages.length).toBeLessThan(2_200);
  expect(new Set(messages.map(message => message.id)).size).toBe(messages.length);
  const { items, unfolded } = fold(messages);
  const folded = items.flatMap(item => item.type === 'silent_turns' ? item.turns.map(turn => turn.turnId) : []);
  const expected = Array.from({ length: 50 }, (_, turn) => turn)
    .filter(turn => ['silent', 'no-closing', 'handoff'].includes(silentTurnSceneAt(turn)))
    .map(turn => `silent-turn-${turn}`);
  expect(folded).toEqual(expected);
  expect(items.filter(item => item.type === 'silent_turns')).toHaveLength(10);
  expect(unfoldSilentTurns(items)).toEqual(unfolded);
});

it('offers a conversation where answers live in topics', () => {
  const topics = new Map(silentTurnsTopicSummaries(NOW).map(topic => [topic.rootClientId as string, topic]));
  const unfolded = companionProcessItems(
    buildMobileMessageRenderItems(silentTurnsTopicVisualMessages(NOW), { retainSyntheticTriggers: true, keepHiddenTurnBoundaries: true }), false);
  const { items } = projectCompanionSilentTurns(unfolded, createSilentTurnGate(), new Set(), topics);
  expect(items.map(item => item.type === 'message' ? item.message.source.clientId : item.type)).toEqual([
    'topic-hello', 'topic-hello-reply', 'topic-ask', 'silent_turns', 'topic-plan', 'bot-topic-anchor:visual', 'silent_turns',
    'topic-question', 'topic-question-reply']);
});

it('marks a live turn as silent only once its closing text exists', () => {
  const stages = silentTurnsLiveStages();
  expect([...stages].sort((a, b) => a - b)).toEqual(stages);
  const turns = (stage: number) => fold(silentTurnsLiveVisualMessages(NOW, stage)).items
    .flatMap(item => item.type === 'silent_turns' ? item.turns.map(turn => turn.turnId) : []);
  expect(turns(0)).toEqual([]);
  expect(turns(2)).toEqual([]);
  expect(turns(3)).toEqual(['live-turn-0']);
  expect(turns(6)).toEqual(['live-turn-0', 'live-turn-1']);
});
