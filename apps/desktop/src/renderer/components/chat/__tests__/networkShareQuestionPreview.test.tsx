// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test-owner' } }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../ImageLightbox', () => ({
  ImageLightbox: ({ src, onClose }: { src: string; onClose: () => void }) => (
    <button data-testid="preview" data-src={src} onClick={onClose}>close image</button>
  ),
}));
vi.mock('../ModelLightbox', () => ({
  ModelLightbox: ({ onClose }: { onClose: () => void }) => <button data-testid="preview" onClick={onClose}>close model</button>,
}));
vi.mock('../lazyPreviewLightboxes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lazyPreviewLightboxes')>()),
  TextLightbox: ({ onClose }: { onClose: () => void }) => <button data-testid="preview" onClick={onClose}>close file</button>,
}));
vi.mock('@/components/new-chat/useAskUserDictation', () => ({
  useAskUserDictation: () => ({
    state: 'idle', captureReady: true, isBusy: false, liveText: null, lastError: null, canRetryRecognition: false,
    handleUndoKeyDown: () => false, start: () => false, stop: async () => true, cancel: async () => {}, retryRecognition: async () => false,
  }),
}));

import { AskUserQuestionPrompt } from '@/components/new-chat/AskUserQuestionPrompt';
import type { VoiceQuestionBridge } from '@/components/new-chat/voiceQuestionSelection';
import type { AskUserQuestionItem } from '@/lib/makerChatStore';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';
import { _clearSmartResolveCache } from '@/lib/localPathResolver';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { MarkdownRenderer, QuestionReferenceText } from '../MarkdownRenderer';

const LOCAL: SessionFileOrigin = { kind: 'local' };
const resolvePathBatch = vi.fn(async () => ({}));

const withFiles = (children: ReactNode, origin: SessionFileOrigin = LOCAL) => (
  <ChatSessionFileProvider value={{ sessionId: 's1', workingDir: 'C:\\proj', origin, localConfirmed: origin.kind === 'local' }}>
    {children}
  </ChatSessionFileProvider>
);
const xdt = (path: string, scheme = 'xdt-file') => `${scheme}://local/?path=${encodeURIComponent(path)}`;
const click = (target: HTMLElement) => act(async () => { fireEvent.click(target); });
const openShare = (name: string) => click(screen.getByRole('link', { name: `//nas/share/${name}` }));
const close = (kind = 'image') => click(screen.getByText(`close ${kind}`));
const loaded = () => [...document.querySelectorAll('img[src], audio[src], video[src]')];

beforeEach(() => {
  vi.stubGlobal('electronAPI', {
    platform: 'win32',
    networkFileKey: 'issued-key',
    resolvePathBatch,
    resolvePath: vi.fn(async ({ href }: { href: string }) => ({ status: 'unique', candidates: [href], kind: 'file' })),
  });
});

afterEach(() => {
  cleanup();
  _clearSmartResolveCache();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('voice answers while a share file from a question is open', () => {
  const question = (preview: string, text = 'Pick one', label = 'First'): AskUserQuestionItem => ({
    question: text, options: [{ label, preview }, { label: 'Second' }],
  });

  function ask(first: AskUserQuestionItem, ...rest: AskUserQuestionItem[]) {
    const voiceBridge: VoiceQuestionBridge = { current: null };
    const onAnswer = vi.fn();
    const element = (item: AskUserQuestionItem, requestId: string) => withFiles(
      <AskUserQuestionPrompt
        sessionId="s1"
        pending={{ requestId, questions: [item, ...rest] }}
        onAnswer={onAnswer}
        viewerState="expanded"
        onViewerStateChange={() => {}}
        draft={null}
        onDraftChange={() => {}}
        voiceBridge={voiceBridge}
      />,
    );
    const view = render(element(first, 'q1'));
    return {
      voiceBridge, onAnswer, view,
      update: (item: AskUserQuestionItem, requestId = 'q1') => act(async () => view.rerender(element(item, requestId))),
    };
  }

  it.each([
    ['an image', '![a](//nas/share/a.png)', 'a.png', 'image'],
    ['a video', `![a](${xdt('//nas/share/a.mp4')})`, 'a.mp4', 'file'],
    ['an audio file', `[a](${xdt('//nas/share/a.mp3', 'xdt-audio')})`, 'a.mp3', 'file'],
    ['a model', '![a](//nas/share/a.glb)', 'a.glb', 'model'],
  ])('pause for %s and resume once it is closed', async (_label, preview, name, kind) => {
    const { voiceBridge, onAnswer } = ask(question(preview));
    const target = voiceBridge.current!;
    expect(target).not.toBeNull();
    expect(loaded()).toEqual([]);
    await openShare(name);
    expect(screen.getByTestId('preview')).toBeTruthy();
    expect(voiceBridge.current).toBeNull();
    act(() => target.receive('option 1'));
    expect(onAnswer).not.toHaveBeenCalled();
    await close(kind);
    act(() => voiceBridge.current!.receive('option 1'));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith('q1', { 'Pick one': 'First' });
  });

  it('stay paused while the open preview is rendered again', async () => {
    const { voiceBridge, update } = ask(question('![a](//nas/share/a.png)'));
    await openShare('a.png');
    await update(question('![a](//nas/share/a.png)'));
    expect(screen.getByTestId('preview')).toBeTruthy();
    expect(voiceBridge.current).toBeNull();
    await close();
    expect(voiceBridge.current).not.toBeNull();
  });

  it.each([
    ['another request', question('text', 'Next'), 'q2'],
    ['another option', question('text', 'Next', 'Other label'), 'q1'],
    ['no preview', question('', 'Next'), 'q1'],
  ])('resume when the open preview is replaced by %s', async (_label, next, requestId) => {
    const { voiceBridge, update } = ask(question('![a](//nas/share/a.png)'));
    await openShare('a.png');
    expect(voiceBridge.current).toBeNull();
    await update(next, requestId);
    expect(screen.queryByTestId('preview')).toBeNull();
    expect(voiceBridge.current).not.toBeNull();
  });

  it('resume on the next question when it is answered with the preview open', async () => {
    const { voiceBridge } = ask(question('![a](//nas/share/a.png)'), question('text', 'Then'));
    await openShare('a.png');
    expect(voiceBridge.current).toBeNull();
    await click(screen.getByRole('button', { name: /First/ }));
    await screen.findByText('Then');
    expect(screen.queryByTestId('preview')).toBeNull();
    await waitFor(() => expect(voiceBridge.current).not.toBeNull());
  });

  it('pause for an ordinary image as before', async () => {
    const { voiceBridge } = ask(question('![a](C:/proj/a.png)'));
    await click(screen.getByRole('button', { name: 'a' }));
    expect(voiceBridge.current).toBeNull();
    await close();
    expect(voiceBridge.current).not.toBeNull();
  });
});

describe('open previews reported by a message', () => {
  const content = '![a](//nas/share/a.png)\n\n![b](//nas/share/b.png)\n\n![c](C:/proj/c.png)';

  it('stay reported until the last one is closed', async () => {
    const onChange = vi.fn();
    render(withFiles(<MarkdownRenderer workingDir="C:\proj" currentSessionId="s1" content={content} onPreviewOpenChange={onChange} />));
    await openShare('a.png');
    await click(screen.getByRole('button', { name: 'c' }));
    expect(screen.getAllByTestId('preview')).toHaveLength(2);
    await click(screen.getAllByTestId('preview')[0]!);
    expect(onChange).toHaveBeenLastCalledWith(true);
    await close();
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it('stay reported when another file leaves the message', async () => {
    const onChange = vi.fn();
    const element = (text: string) => withFiles(
      <MarkdownRenderer workingDir="C:\proj" currentSessionId="s1" content={text} onPreviewOpenChange={onChange} />,
    );
    const view = render(element(content));
    await openShare('a.png');
    await act(async () => view.rerender(element('![a](//nas/share/a.png)')));
    expect(screen.getByTestId('preview')).toBeTruthy();
    expect(onChange).toHaveBeenLastCalledWith(true);
    view.unmount();
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it('move to a new listener without a gap in its state', async () => {
    const before = vi.fn();
    const after = vi.fn();
    const element = (onChange: (open: boolean) => void) => withFiles(
      <MarkdownRenderer workingDir="C:\proj" currentSessionId="s1" content={content} onPreviewOpenChange={onChange} />,
    );
    const view = render(element(before));
    await openShare('a.png');
    await act(async () => view.rerender(element(after)));
    if (!screen.queryByTestId('preview')) await openShare('a.png');
    expect(before).toHaveBeenLastCalledWith(false);
    expect(after).toHaveBeenLastCalledWith(true);
    await close();
    expect(after).toHaveBeenLastCalledWith(false);
  });

  it.each<[string, string, string, string, SessionFileOrigin]>([
    ['a carousel', '```carousel\n![a](//nas/share/a.png)\n<!-- slide -->\n![b](C:/proj/b.png)\n```', '//nas/share/a.png', 'image', LOCAL],
    ['a rich answer', '```cindy-ui\n' + JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'm', kind: 'video', props: { src: xdt('//nas/share/a.mp4') } }) + '\n```', '//nas/share/a.mp4', 'file', LOCAL],
    ['a task on another device', '![a](file://nas/share/a.png)', '\\\\nas\\share\\a.png', 'image', { kind: 'device', deviceId: 'dev-1' }],
  ])('include a share file in %s', async (_label, text, name, kind, origin) => {
    const onChange = vi.fn();
    render(withFiles(
      <MarkdownRenderer workingDir="C:\proj" currentSessionId="s1" renderRichAnswers content={text} onPreviewOpenChange={onChange} />, origin,
    ));
    await click(screen.getByRole('link', { name }));
    expect(onChange).toHaveBeenLastCalledWith(true);
    await close(kind);
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it('include a share path written in the question', async () => {
    const onChange = vi.fn();
    render(withFiles(<QuestionReferenceText text="See //nas/share/a.png first" onPreviewOpenChange={onChange} />));
    await click(screen.getByRole('link'));
    expect(resolvePathBatch).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenLastCalledWith(true);
    await close();
    expect(onChange).toHaveBeenLastCalledWith(false);
  });
});
