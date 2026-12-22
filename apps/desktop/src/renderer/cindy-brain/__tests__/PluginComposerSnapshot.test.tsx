// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import type { GhostComposerRuntimeConfig, GhostComposerState } from '@cindy/plugin-protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { AttachedFile } from '@/lib/fileTypes';
import { PluginComposerSnapshot } from '../PluginComposerSnapshot';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('observes only while subscribed and debounces draft, attachment, runtime, and context updates', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  setDataOwnerGeneration('owner-1', 1);
  const invoke = vi.fn(async (_sessionId: string, _input: { snapshot: Omit<GhostComposerState, 'sessionId'> | null }) => ({}));
  window.electronAPI = { maker: { mcpApps: invoke } } as unknown as typeof window.electronAPI;
  const editor = new Editor({ extensions: [Document, Paragraph, Text], content: '<p>Initial draft</p>' });
  const owner = getDataOwnerGeneration();
  const on = vi.spyOn(editor, 'on');
  const off = vi.spyOn(editor, 'off');
  const files: AttachedFile[] = [{ id: '1', name: 'image.png', originalName: '/private/picture.png',
    ext: '.png', path: '/private/image.png', category: 'image', mimeType: 'image/png',
    size: 512, base64: 'fake-bytes', url: 'file:///private/image.png' }];
  const config = { agentKind: 'codex', model: 'old', effort: 'medium', fastMode: false, permissionMode: 'default' };
  const scene = (subscribers: string, sessionId = 'first', attachments: AttachedFile[] = [], contextTokens = 11, runtimeConfig = config) =>
    <PluginComposerSnapshot editor={editor} sessionId={sessionId} owner={owner} subscribers={subscribers}
      attachments={attachments} contextTokens={contextTokens} runtimeConfig={runtimeConfig} />;
  const view = render(scene(''));
  try {
    act(() => { vi.advanceTimersByTime(1000); });
    expect(on).not.toHaveBeenCalledWith('transaction', expect.any(Function));
    expect(invoke).not.toHaveBeenCalled();

    view.rerender(scene('subscriber-1'));
    act(() => { vi.advanceTimersByTime(250); });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenLastCalledWith('first', expect.objectContaining({
      snapshot: { draftText: 'Initial draft', draftRevision: expect.any(Number), attachments: [],
        contextTokens: 11, runtimeConfig: config },
    }));

    act(() => {
      editor.commands.setContent('<p>In progress</p>');
      vi.advanceTimersByTime(200);
      editor.commands.setContent('<p>Latest</p>');
    });
    view.rerender(scene('subscriber-1', 'first', files, 42, { ...config, model: 'pending', fastMode: true }));
    act(() => { vi.advanceTimersByTime(249); });
    expect(invoke).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(1); });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith('first', expect.objectContaining({
      snapshot: { draftText: 'Latest', draftRevision: expect.any(Number),
        attachments: [{ kind: 'image', name: 'picture.png', mimeType: 'image/png', sizeBytes: 512 }],
        contextTokens: 42, runtimeConfig: { ...config, model: 'pending', fastMode: true } },
    }));
    const previousRevision = invoke.mock.calls[1]![1].snapshot!.draftRevision;
    expect(previousRevision).toBeGreaterThan(invoke.mock.calls[0]![1].snapshot!.draftRevision);

    view.rerender(scene('subscriber-1', 'first', files, 43, { ...config, model: 'pending', fastMode: true }));
    act(() => { vi.advanceTimersByTime(250); });
    expect(invoke.mock.calls[2]![1].snapshot!.draftRevision).toBe(previousRevision);

    act(() => { editor.commands.setContent('<p>Never sent in first</p>'); });
    view.rerender(scene('subscriber-1', 'second'));
    act(() => { editor.commands.setContent('<p>Second draft</p>'); vi.advanceTimersByTime(250); });
    expect(invoke.mock.calls[3]).toEqual(['first', expect.objectContaining({ snapshot: null })]);
    expect(invoke.mock.calls[4]).toEqual(['second', expect.objectContaining({
      snapshot: expect.objectContaining({ draftText: 'Second draft', attachments: [] }),
    })]);

    setDataOwnerGeneration('owner-2', 2);
    act(() => { editor.commands.setContent('<p>New owner draft</p>'); vi.advanceTimersByTime(250); });
    expect(invoke).toHaveBeenCalledTimes(5);
    view.rerender(scene(''));
    expect(off).toHaveBeenCalledTimes(2);
    act(() => { editor.commands.setContent('<p>Unsubscribed</p>'); vi.advanceTimersByTime(250); });
    expect(invoke).toHaveBeenCalledTimes(6);
    expect(invoke.mock.calls[5]).toEqual(['second', expect.objectContaining({ snapshot: null })]);
  } finally {
    view.unmount();
    editor.destroy();
  }
});

it('revises same-text inputs when the provider, Fast mode or pending files change', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  setDataOwnerGeneration('owner-1', 1);
  type Snapshot = Omit<GhostComposerState, 'sessionId'>;
  const invoke = vi.fn(async (_sessionId: string, _input: { snapshot: Snapshot | null }) => ({}));
  window.electronAPI = { maker: { mcpApps: invoke } } as unknown as typeof window.electronAPI;
  const editor = new Editor({ extensions: [Document, Paragraph, Text], content: '<p>Same draft</p>' });
  const owner = getDataOwnerGeneration();
  const config: GhostComposerRuntimeConfig = { agentKind: 'codex', model: 'same-model', providerId: 'openai',
    effort: null, fastMode: false, permissionMode: 'default' };
  const file: AttachedFile = { id: 'first-image', name: 'image.png', ext: '.png', path: '/private/first/image.png',
    category: 'image', mimeType: 'image/png', size: 512 };
  const scene = (runtimeConfig: GhostComposerRuntimeConfig, attachments: AttachedFile[] = [], contextTokens = 11) =>
    <PluginComposerSnapshot editor={editor} sessionId="task" owner={owner} subscribers="subscriber"
      attachments={attachments} contextTokens={contextTokens} runtimeConfig={runtimeConfig} />;
  const view = render(scene(config));
  const flush = () => {
    act(() => { vi.advanceTimersByTime(250); });
    return invoke.mock.lastCall?.[1].snapshot;
  };
  try {
    const initial = flush()!;
    expect(initial.runtimeConfig.providerId).toBe('openai');
    const next = { ...config, providerId: 'gateway-x' };
    view.rerender(scene(next));
    const provider = flush()!;
    expect(provider.runtimeConfig.providerId).toBe('gateway-x');
    expect(provider.draftRevision).toBeGreaterThan(initial.draftRevision);
    const fast = { ...next, fastMode: 'ultrafast' } as const;
    view.rerender(scene(fast));
    const ultrafast = flush()!;
    expect(ultrafast.runtimeConfig.fastMode).toBe('ultrafast');
    expect(ultrafast.draftRevision).toBeGreaterThan(provider.draftRevision);
    view.rerender(scene(fast, [file]));
    const attached = flush()!;
    expect(attached.draftRevision).toBeGreaterThan(ultrafast.draftRevision);
    const replacement = { ...file, id: 'second-image', path: '/private/second/image.png' };
    view.rerender(scene(fast, [replacement]));
    const replaced = flush()!;
    expect(replaced.attachments).toEqual(attached.attachments);
    expect(replaced.draftText).toBe(initial.draftText);
    expect(replaced.draftRevision).toBeGreaterThan(attached.draftRevision);
    view.rerender(scene(fast, [replacement], 42));
    expect(flush()).toMatchObject({ draftRevision: replaced.draftRevision, contextTokens: 42 });
    view.rerender(scene({ ...fast }, [{ ...replacement }], 42));
    flush();
    expect(invoke).toHaveBeenCalledTimes(6);
  } finally {
    view.unmount();
    editor.destroy();
  }
});
