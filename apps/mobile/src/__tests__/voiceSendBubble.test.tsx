// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { textComposerDocument } from '@/session/composerDocument';
import { buildPendingSendItems } from '@/session/pendingSendItems';
import { buildOutboxItem, outboxDisplayItem } from '@/session/sessionOutbox';
import { useVoiceSendBubble } from '@/session/useVoiceSendBubble';
import { composeVoiceOverlayText } from '@/session/voiceDraftText';
import { buildVoiceSendPreviewItem, withVoiceSendPreview } from '@/session/voiceSendPreviewItem';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

const at = (text: string, start = text.length, end = start) => ({
  initialDraft: text, initialSelection: { start, end }, initialDocument: textComposerDocument(text),
});

const preview = (transcript: string, snapshot = at('整理周报，')) => buildVoiceSendPreviewItem({
  clientId: 'voice', sessionId: 'session', sentAt: 1_000, transcript, snapshot,
});

function projected(clientId: string, text: string) {
  const item = buildOutboxItem({
    clientId, sessionId: 'session', text, quotesEncoded: false, permissionModeAtSend: 'ask',
    readyAttachments: [], readyPreviews: [], claimedUploads: [],
  });
  return buildPendingSendItems({
    queue: [], settling: [], outbox: [{ ...outboxDisplayItem(item), sentAt: 1_000, canCancel: false }],
    hiddenClientIds: new Set(), sendingClientIds: new Set(), steeringClientIds: new Set(),
    editingClientId: null, presentationByClientId: new Map(),
  });
}

it('shows the draft and the live words as one message, keeping existing text settled', () => {
  const live = { settled: '附上', pending: '测试结果' };
  expect(composeVoiceOverlayText(live, at('整理周报，'))).toEqual({ settled: '整理周报，附上', pending: '测试结果' });
  expect(composeVoiceOverlayText(live, at('整理周报', 2))).toEqual({ settled: '整理附上测试结果周报', pending: '' });
  expect(composeVoiceOverlayText(live, at(''))).toEqual(live);
  expect(composeVoiceOverlayText({ settled: '', pending: '' }, at('整理周报，'))).toEqual({ settled: '整理周报，', pending: '' });
});

it('previews exactly the bubble the outbox renders and hands over to it without a duplicate', () => {
  const bubble = preview('附上测试结果');
  const [sent] = projected('voice', '整理周报，附上测试结果');
  expect(bubble).toEqual(sent);
  const others = projected('earlier', '上一条');
  expect(withVoiceSendPreview(others, bubble).map((item) => item.text)).toEqual(['上一条', '整理周报，附上测试结果']);
  expect(withVoiceSendPreview([...others, sent!], bubble)).toHaveLength(2);
  expect(preview('')?.text).toBe('整理周报，');
  expect(preview('', at('  '))).toBeNull();
});

function mountBubble() {
  const shown = vi.fn();
  const state: { current: ReturnType<typeof useVoiceSendBubble> | null } = { current: null };
  function Probe({ scope }: { scope: string }) {
    state.current = useVoiceSendBubble({
      scope,
      buildItem: ({ clientId, sentAt, transcript }) => buildVoiceSendPreviewItem({
        clientId, sentAt, transcript, sessionId: scope, snapshot: at(''),
      }),
      onShown: shown,
    });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  const render = (scope: string) => act(() => root.render(createElement(Probe, { scope })));
  render('a');
  cleanups.push(() => act(() => root.unmount()));
  return { state, shown, render };
}

it('keeps one bubble from release until the send settles, then lets the real message stand alone', async () => {
  const { state, shown } = mountBubble();
  act(() => state.current!.update(''));
  expect(state.current!.item).toBeNull();
  act(() => state.current!.update('发给我'));
  const clientId = state.current!.item!.clientId;
  expect(state.current!.readClientId()).toBe(clientId);
  let settle!: () => void;
  const run = vi.fn((_clientId?: string) => new Promise<void>((resolve) => { settle = resolve; }));
  act(() => state.current!.send('发给我看。', run));
  act(() => state.current!.update(null));
  expect(run).toHaveBeenCalledWith(clientId);
  expect(state.current!.item).toMatchObject({ clientId, text: '发给我看。' });
  expect(shown).toHaveBeenCalledTimes(1);
  await act(async () => settle());
  expect(state.current!.item).toBeNull();
  expect(state.current!.readClientId()).toBeUndefined();
});

it('drops the bubble when the words go back to the composer or the task changes', () => {
  const { state, render } = mountBubble();
  act(() => state.current!.update('发给我'));
  act(() => state.current!.update(null));
  expect(state.current!.item).toBeNull();
  act(() => state.current!.update('发给我'));
  render('b');
  expect(state.current!.item).toBeNull();
});

it('only lets the builder refuse a first, unconfirmed preview', () => {
  const calls: Array<{ initial: boolean; confirmed: boolean }> = [];
  const state: { current: ReturnType<typeof useVoiceSendBubble> | null } = { current: null };
  function Probe() {
    state.current = useVoiceSendBubble({
      scope: 'a',
      buildItem: (input) => {
        calls.push({ initial: input.initial, confirmed: input.confirmed });
        return input.initial && !input.confirmed && input.transcript === 'refused' ? null : buildVoiceSendPreviewItem({
          clientId: input.clientId, sentAt: input.sentAt, transcript: input.transcript, sessionId: 'a', snapshot: at(''),
        });
      },
    });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  act(() => root.render(createElement(Probe)));
  cleanups.push(() => act(() => root.unmount()));
  act(() => state.current!.update('refused'));
  expect(state.current!.item).toBeNull();
  act(() => state.current!.update('refused', true));
  expect(state.current!.item).toMatchObject({ text: 'refused' });
  act(() => state.current!.update('发给我看'));
  expect(calls).toEqual([
    { initial: true, confirmed: false },
    { initial: true, confirmed: true },
    { initial: false, confirmed: false },
  ]);
  expect(state.current!.item).toMatchObject({ text: '发给我看' });
});
