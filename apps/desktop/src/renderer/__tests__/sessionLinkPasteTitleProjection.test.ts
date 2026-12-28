// @vitest-environment jsdom
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { sharedTaskHostPeer } from '@cindy/device-link';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import type { Session } from '@/lib/ccAgent.types';
import { buildSessionDeepLink } from '@/lib/deepLink';
import { MentionChipNode } from '../components/new-chat/MentionChipNode';
import { serializeEditorContent } from '../components/new-chat/composerContentSerialization';
import { segmentPastedContent } from '../components/new-chat/pastePipeline';

const UNNAMED = '未命名任务';

const sessionGet = vi.fn();
vi.mock('@/lib/sessionService', () => ({
  get: (...args: unknown[]) => sessionGet(...args),
}));

vi.mock('@/i18n', () => ({
  i18n: {
    t: (key: string) => (key === 'ccAgent.common.unnamedSession' ? UNNAMED : key),
  },
}));

import {
  pastedSessionChipAttrs,
  resolvePastedSessionTitle,
  resolveSessionChipTitles,
} from '../components/new-chat/sessionLinkPaste';

const SESSION_ID = 'ee59672a-5591-48a7-a44d-aa97e3808c64';

function mirror(deviceId: string, title: string, source?: Session['source']): void {
  remoteProjectsStore.setDeviceSessions(deviceId, deviceId, [{ id: SESSION_ID, title, source } as Session]);
}

afterEach(() => {
  sessionGet.mockReset();
  setCurrentAuthDeviceId(null);
  remoteProjectsStore.clear();
});

describe('pasted session title origin', () => {
  it('keeps unresolved links bare and only patches matching untitled chips in the same draft', async ({ onTestFinished }) => {
    setCurrentAuthDeviceId('self');
    sessionGet.mockResolvedValue({ title: 'Local' });
    mirror('other', 'Other');
    mirror('target', 'Target');
    const missing = buildSessionDeepLink(SESSION_ID, { deviceId: 'missing' });
    const target = buildSessionDeepLink(SESSION_ID, { deviceId: 'target' });
    const input = `${missing} ${target} ${target} [Custom](${target})`;
    const editor = new Editor({ extensions: [Document, Paragraph, Text, MentionChipNode] });
    onTestFinished(() => editor.destroy());
    for (const segment of segmentPastedContent(input) ?? []) {
      if (segment.kind === 'text') editor.commands.insertContent(segment.text);
      if (segment.kind === 'session') {
        editor.commands.insertContent({ type: 'mentionChip', attrs: pastedSessionChipAttrs(segment) });
      }
    }

    resolveSessionChipTitles(editor);
    await vi.dynamicImportSettled();

    expect(sessionGet).not.toHaveBeenCalled();
    expect(editor.state.doc.firstChild?.firstChild?.attrs).toMatchObject({
      label: 'ee59672a…8c64',
      titled: false,
    });
    const { text, agentReferences } = serializeEditorContent(editor);
    expect(text).toBe(`${missing} [Target](${target}) [Target](${target}) [Custom](${target})`);
    expect(agentReferences[0]).not.toHaveProperty('title');

    mirror('missing', 'Recovered');
    resolveSessionChipTitles(editor);
    await vi.dynamicImportSettled();
    expect(serializeEditorContent(editor).text).toBe(
      `[Recovered](${missing}) [Target](${target}) [Target](${target}) [Custom](${target})`,
    );
    expect(sessionGet).not.toHaveBeenCalled();
  });

  it('does not assume a device is local before the auth identity is available', async () => {
    sessionGet.mockResolvedValue({ title: 'Local' });
    mirror('hidden', 'Hidden', 'cindy-make');
    await expect(resolvePastedSessionTitle(SESSION_ID, 'hidden')).resolves.toBeNull();
    await expect(resolvePastedSessionTitle(SESSION_ID, 'unknown')).resolves.toBeNull();
    expect(sessionGet).not.toHaveBeenCalled();
  });

  it.each(['self', 'local'])('only reads local titles for %s', async (deviceId) => {
    setCurrentAuthDeviceId('self');
    sessionGet.mockResolvedValueOnce({ title: 'Local' }).mockRejectedValueOnce(new Error('NOT_FOUND'));
    mirror('other', 'Other');

    await expect(resolvePastedSessionTitle(SESSION_ID, deviceId)).resolves.toBe('Local');
    await expect(resolvePastedSessionTitle(SESSION_ID, deviceId)).resolves.toBeNull();
  });

  it('keeps shared links scoped to their own peer', async () => {
    const peer = sharedTaskHostPeer('shared-task', 'other');
    mirror('other', 'Other');
    mirror(peer, 'Shared');

    await expect(resolvePastedSessionTitle(SESSION_ID, peer)).resolves.toBe('Shared');
    remoteProjectsStore.setDeviceSessions(peer, 'Shared', []);
    await expect(resolvePastedSessionTitle(SESSION_ID, peer)).resolves.toBeNull();
    expect(sessionGet).not.toHaveBeenCalled();
  });
});

describe('resolvePastedSessionTitle — 哨兵投影', () => {
  it('本地库返回哨兵 → 解析结果是本地化兜底文案,不是内部英文串', async () => {
    sessionGet.mockResolvedValue({ title: DEFAULT_DRAFT_SESSION_TITLE });

    await expect(resolvePastedSessionTitle(SESSION_ID)).resolves.toBe(UNNAMED);
  });

  it('普通标题原样返回', async () => {
    sessionGet.mockResolvedValue({ title: '修复白屏' });
    mirror('other', 'Other');

    await expect(resolvePastedSessionTitle(SESSION_ID)).resolves.toBe('修复白屏');
  });

  it('本地库没有、走远程镜像降级时同样投影', async () => {
    sessionGet.mockRejectedValue(new Error('NOT_FOUND'));
    mirror('other', DEFAULT_DRAFT_SESSION_TITLE);

    await expect(resolvePastedSessionTitle(SESSION_ID)).resolves.toBe(UNNAMED);
    await expect(resolvePastedSessionTitle(SESSION_ID, 'other')).resolves.toBe(UNNAMED);
  });

  it('远程镜像也查不到 → 保持 null(chip 停在短 ID,序列化走裸 href)', async () => {
    sessionGet.mockRejectedValue(new Error('NOT_FOUND'));

    await expect(resolvePastedSessionTitle(SESSION_ID)).resolves.toBeNull();
  });
});
