import { readQueueMerge } from '../maker-ipc/inputQueueEditCore.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { buildTaskDeepLink } from '@cindy/maker-shared/brand-identity';
import { ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX } from '@cindy/maker-shared/interaction';
import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';
import {
  REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX,
  UI_ACTION_TRIGGER_PREFIX,
} from '@cindy/maker-shared/synthetic-trigger';
import {
  HOST_ONLY_AGENT_PREFIX,
  ANNOTATED_IMAGE_NOTE,
  ANNOTATED_IMAGE_REGIONS_PREFIX,
  buildMakerUserMessage,
  canEditQueuedMessage,
  extractSessionRefDevices,
  getAgentFacingText,
  MAX_SESSION_REFERENCES,
  reconcileSessionRefsForText,
  sanitizeQueuedMessageForPersistence,
  sanitizeSessionRefDevices,
  selectSessionRefsForHydration,
  USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
  updateQueuedMessageContent,
  updateQueuedMessageText,
} from '../../shared/agentInputQueue.js';

function queuedMessage(files: AgentInputQueuedMessage['files']): AgentInputQueuedMessage {
  return {
    clientId: 'client-1',
    text: 'inspect attachment',
    persistedContent: 'inspect attachment',
    model: 'claude-opus-4-7',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/repo',
    files,
    chatMessage: {
      clientId: 'client-1',
      role: 'user',
      content: 'inspect attachment',
      isStreaming: false,
      createdAt: '2026-06-18T00:00:00.000Z',
    },
    createOpts: {
      agentKind: 'claude-code',
      workingDir: '/repo',
      model: 'claude-opus-4-7',
      effort: 'medium',
      permissionMode: 'default',
      userPrompt: '',
      makerMemoryEnabled: true,
      displayReasoning: 'summarized',
    },
  };
}

describe('agentInputQueue', () => {
  it('requires a dense list of distinct IDs at the desktop merge boundary', () => {
    for (const ids of [['a', 'a'], ['a', , 'b'], [, 'b'], ['a', '']]) {
      expect(() => readQueueMerge('task', ids)).toThrow();
    }
    expect(readQueueMerge('task', ['b', 'a'])).toEqual({ sessionId: 'task', clientIds: ['b', 'a'] });
  });

  it('projects the send_to_session path only from the host-reconciled live session route', () => {
    const href = 'cindy://session/target';
    const queued = {
      ...queuedMessage([]),
      text: href,
      persistedContent: href,
      agentReferences: [{
        kind: 'session' as const,
        start: 0,
        end: href.length,
        href,
        sessionId: 'target',
        title: 'Target',
      }],
    };
    expect(buildMakerUserMessage(queued)).toMatchObject({ content: expect.not.stringContaining('send_to_session') });
    const local = { agentKind: 'claude-code' as const, supportsRemote: false };
    expect(buildMakerUserMessage(queued, [], { sendToSession: local }))
      .toMatchObject({ content: expect.stringContaining('cindy_helper\'s call_tool') });
    expect(getAgentFacingText(queued)).not.toContain('send_to_session');
    const remoteHref = 'cindy://session/target?device=studio';
    const remote = {
      ...queued,
      text: remoteHref,
      persistedContent: remoteHref,
      agentReferences: [{ ...queued.agentReferences[0], end: remoteHref.length, href: remoteHref }],
    };
    expect(buildMakerUserMessage(remote, [], { sendToSession: { ...local, supportsRemote: true } }))
      .toMatchObject({ content: expect.stringContaining('target_session_id="studio::target"') });
    expect(buildMakerUserMessage(remote, [], { sendToSession: local }))
      .toMatchObject({ content: expect.stringContaining('cannot send messages to it directly') });
    const remoteReadOnly = buildMakerUserMessage(remote, [], {
      sendToSession: local,
      sessionRead: { agentKind: 'claude-code', supportsRemote: true, supportsTaskDigest: true },
    });
    expect(remoteReadOnly).toMatchObject({
      content: expect.stringContaining('cannot send messages to it directly'),
    });
    expect(remoteReadOnly).toMatchObject({
      content: expect.stringContaining('name="get_task_digest" (session_id="studio::target") first'),
    });
    expect(remoteReadOnly).toMatchObject({
      content: expect.stringContaining('limit=20'),
    });
    const plainRemote = {
      ...queuedMessage([]),
      text: 'compare cindy://session/on-a and cindy://session/on-b',
      persistedContent: 'compare cindy://session/on-a and cindy://session/on-b',
      sessionRefDevices: { 'on-a': 'dev-a' },
    };
    const plainWire = buildMakerUserMessage(plainRemote, [], {
      sessionRead: { agentKind: 'acp', supportsRemote: true, supportsTaskDigest: true, selfDeviceId: 'dev-b' },
    });
    expect(plainWire).toMatchObject({
      content: expect.stringContaining('cindy://session/on-a?device=dev-a'),
    });
    expect(plainWire).toMatchObject({
      content: expect.stringContaining('[Session links note]'),
    });
    expect(plainWire).toMatchObject({
      content: expect.not.stringContaining('send_to_session'),
    });
    const tenAnchors = Array.from({ length: 10 }, (_, i) => `cindy://session/s-${i}?message=m-${i}`).join(' ');
    const tenWire = buildMakerUserMessage(
      { ...queuedMessage([]), text: tenAnchors, persistedContent: tenAnchors },
      [{
        sessionId: 's-0',
        messageClientId: 'm-0',
        source: 'local',
        messages: [{ role: 'user', content: 'anchor 0' }],
        range: 'around-anchor',
        messageCount: 1,
        truncated: false,
      }],
    );
    expect(JSON.stringify(tenWire)).toContain('contained 10 un-inlined message-anchor links; only the first 8 were pre-loaded');
  });

  it.each([false, true])('keeps synthetic text on disk and strips only host text-only model input (%s)', (toolsDisabled) => {
    const text = '[UI_ACTION_TRIGGER]Say hello with cached usage hints.';
    const queued = {
      ...queuedMessage([]), text, persistedContent: text, toolsDisabled,
    };
    const restored = JSON.parse(JSON.stringify(sanitizeQueuedMessageForPersistence(queued)));
    expect(restored.text).toBe(text);
    expect(restored.persistedContent).toBe(text);
    expect(getAgentFacingText(restored)).toBe(toolsDisabled ? 'Say hello with cached usage hints.' : text);
    expect(buildMakerUserMessage(restored)).toEqual({
      type: 'user', content: toolsDisabled ? 'Say hello with cached usage hints.' : text,
    });
    const rewritten = updateQueuedMessageText(restored, 'Updated welcome.');
    expect(rewritten.text).toBe(toolsDisabled ? '[UI_ACTION_TRIGGER]Updated welcome.' : 'Updated welcome.');
    expect(rewritten.persistedContent).toBe(rewritten.text);
    expect(getAgentFacingText(rewritten)).toBe('Updated welcome.');
  });

  it.each([false, true])('preserves host-owned peer hiding through rewrite and persistence (attachments=%s)', attachments => {
    const body = '[UI_ACTION_TRIGGER]Original peer message';
    const images = [{ url: 'cindy-media://fixture', mimeType: 'image/png' }];
    const entry = { ...queuedMessage([]), text: body,
      persistedContent: attachments ? JSON.stringify({ text: body, images }) : body,
      agentOmitsTriggerPrefix: true as const,
      [HOST_ONLY_AGENT_PREFIX]: '[Group source: fixture]\n' };
    const rewritten = updateQueuedMessageText(entry, 'Rewritten peer message');
    const hiddenText = '[UI_ACTION_TRIGGER]Rewritten peer message';
    expect(rewritten.text).toBe(hiddenText);
    expect(rewritten.chatMessage.content).toBe(hiddenText);
    if (attachments) expect(JSON.parse(rewritten.persistedContent)).toMatchObject({ text: hiddenText, images });
    else expect(rewritten.persistedContent).toBe(hiddenText);
    expect(buildMakerUserMessage(rewritten)).toEqual({ type: 'user', content: '[Group source: fixture]\nRewritten peer message' });
    const snapshot = JSON.parse(JSON.stringify(sanitizeQueuedMessageForPersistence(rewritten)));
    expect(snapshot.text).toBe(hiddenText);
    expect(JSON.stringify(snapshot)).not.toContain('Group source');
    expect(updateQueuedMessageText(rewritten, hiddenText).text).toBe(hiddenText);
    expect(buildMakerUserMessage(snapshot)).toEqual({ type: 'user', content: 'Rewritten peer message' });
  });

  it('keeps the hidden-row prefix on host receipts but omits it from the model input', () => {
    const body = '[任务回执] 后台任务已完成。task_id: d-1';
    const text = `[UI_ACTION_TRIGGER]${body}`;
    const queued = {
      ...queuedMessage([]), text, persistedContent: text, agentOmitsTriggerPrefix: true as const,
    };
    const restored = JSON.parse(JSON.stringify(sanitizeQueuedMessageForPersistence(queued)));
    expect(restored.text).toBe(text);
    expect(restored.persistedContent).toBe(text);
    expect(buildMakerUserMessage(restored)).toEqual({ type: 'user', content: body });
    expect(buildMakerUserMessage({ ...queued, agentOmitsTriggerPrefix: undefined })).toEqual({ type: 'user', content: text });
  });

  it('sends queued GIF attachments as file blocks', () => {
    expect(
      buildMakerUserMessage(
        queuedMessage([
          {
            id: 'gif-1',
            name: 'clip.gif',
            path: '/repo/clip.gif',
            ext: '.gif',
            size: 128,
            category: 'image',
            mimeType: 'image/gif',
            url: 'xdt-image://session/clip.gif',
          },
        ]),
      ),
    ).toEqual({
      type: 'user',
      content: [
        { type: 'text', text: 'inspect attachment' },
        { type: 'file', path: 'xdt-image://session/clip.gif', mimeType: 'image/gif' },
      ],
    });
  });

  it('keeps queued non-GIF image attachments as image blocks', () => {
    expect(
      buildMakerUserMessage(
        queuedMessage([
          {
            id: 'image-1',
            name: 'shot.png',
            path: '/repo/shot.png',
            ext: '.png',
            size: 128,
            category: 'image',
            mimeType: 'image/png',
            pathOrigin: 'desktop-host',
            url: 'xdt-image://session/shot.png',
          },
        ]),
      ),
    ).toEqual({
      type: 'user',
      content: [
        { type: 'text', text: 'inspect attachment' },
        {
          type: 'image',
          path: 'xdt-image://session/shot.png',
          mimeType: 'image/png',
          pathOrigin: 'desktop-host',
        },
      ],
    });
  });

  it('appends the hidden annotation note once after all blocks for annotated images', () => {
    expect(
      buildMakerUserMessage(
        queuedMessage([
          {
            id: 'image-1',
            name: 'shot.png',
            path: '/repo/shot.png',
            ext: '.png',
            size: 128,
            category: 'image',
            mimeType: 'image/png',
            url: 'xdt-image://session/shot.png',
            annotated: true,
          },
          {
            id: 'image-2',
            name: 'other.png',
            path: '/repo/other.png',
            ext: '.png',
            size: 64,
            category: 'image',
            mimeType: 'image/png',
            url: 'xdt-image://session/other.png',
            annotated: true,
          },
        ]),
      ),
    ).toEqual({
      type: 'user',
      content: [
        { type: 'text', text: 'inspect attachment' },
        { type: 'image', path: 'xdt-image://session/shot.png', mimeType: 'image/png' },
        { type: 'image', path: 'xdt-image://session/other.png', mimeType: 'image/png' },
        { type: 'text', text: ANNOTATED_IMAGE_NOTE },
      ],
    });
  });

  it('keeps the plain note byte-identical and pins its exact wording', () => {
    expect(ANNOTATED_IMAGE_NOTE).toBe(
      'Note: the outlined marks drawn on the attached image(s) (freehand strokes, shapes, arrows, ' +
        'numbers or text) are annotations added by the user to point out what they are referring to; ' +
        'they are not part of the original image.',
    );
    expect(ANNOTATED_IMAGE_REGIONS_PREFIX).toBe(
      'Marked regions (normalized image coordinates, origin top-left; ' +
        'images numbered in their order within this message): ',
    );
  });

  it('appends marked regions indexed by image order when annotated images carry them', () => {
    const image = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      name: `${id}.png`,
      path: `/repo/${id}.png`,
      ext: '.png',
      size: 64,
      category: 'image' as const,
      mimeType: 'image/png',
      url: `xdt-image://session/${id}.png`,
      ...extra,
    });
    const message = buildMakerUserMessage(
      queuedMessage([
        image('plain'),
        {
          id: 'gif',
          name: 'clip.gif',
          path: '/repo/clip.gif',
          ext: '.gif',
          size: 1,
          category: 'image',
          mimeType: 'image/gif',
          url: 'xdt-image://session/clip.gif',
        },
        image('marked', {
          annotated: true,
          annotationRegions: [
            { x0: 0.31, y0: 0.12, x1: 0.46, y1: 0.2 },
            { x0: 0.7, y0: 0.55, x1: 0.9, y1: 0.61 },
          ],
        }),
        image('legacy', { annotated: true }),
      ]),
    );
    expect(message).toEqual({
      type: 'user',
      content: [
        { type: 'text', text: 'inspect attachment' },
        { type: 'image', path: 'xdt-image://session/plain.png', mimeType: 'image/png' },
        { type: 'file', path: 'xdt-image://session/clip.gif', mimeType: 'image/gif' },
        { type: 'image', path: 'xdt-image://session/marked.png', mimeType: 'image/png' },
        { type: 'image', path: 'xdt-image://session/legacy.png', mimeType: 'image/png' },
        {
          type: 'text',
          text:
            `${ANNOTATED_IMAGE_NOTE}\n${ANNOTATED_IMAGE_REGIONS_PREFIX}` +
            'image 2: x 0.31–0.46, y 0.12–0.20; x 0.70–0.90, y 0.55–0.61.',
        },
      ],
    });
  });

  it('explains which part of the original a cropped image shows, before its marked regions', () => {
    const cropped = (annotationCrop: unknown) => ({
      id: 'image-1',
      name: 'shot.png',
      path: '/repo/shot.png',
      ext: '.png',
      size: 128,
      category: 'image' as const,
      mimeType: 'image/png',
      url: 'xdt-image://session/shot.png',
      annotated: true,
      annotationRegions: [{ x0: 0.25, y0: 0.3, x1: 0.5, y1: 0.6, labels: ['1'] }],
      annotationCrop: annotationCrop as never,
    });
    const note = (annotationCrop: unknown) => {
      const { content } = buildMakerUserMessage(queuedMessage([cropped(annotationCrop)])) as {
        content: Array<{ type: string; text?: string }>;
      };
      return content.at(-1)?.text?.split('\n');
    };
    const regions = `${ANNOTATED_IMAGE_REGIONS_PREFIX}image 1: x 0.25–0.50, y 0.30–0.60 (labeled "1").`;
    expect(note({ x0: 0.3, y0: 0.2, x1: 0.7, y1: 0.8 })).toEqual([
      ANNOTATED_IMAGE_NOTE,
      'Cropped by the user to the marked area, shown as normalized coordinates of the full original: ' +
        'image 1: x 0.30–0.70, y 0.20–0.80.',
      regions,
    ]);
    expect(note({ x0: 0.7, y0: 0.2, x1: 0.3, y1: 0.8 })).toEqual([ANNOTATED_IMAGE_NOTE, regions]);
  });

  it('falls back to the plain note when region data is missing or malformed', () => {
    const annotatedImage = (annotationRegions: unknown) => ({
      id: 'image-1',
      name: 'shot.png',
      path: '/repo/shot.png',
      ext: '.png',
      size: 128,
      category: 'image' as const,
      mimeType: 'image/png',
      url: 'xdt-image://session/shot.png',
      annotated: true,
      annotationRegions: annotationRegions as never,
    });
    for (const regions of [undefined, [], 'bad', [{ x0: 'a', y0: 0, x1: 1, y1: 1 }], [{ x0: 0.9, y0: 0, x1: 0.1, y1: 1 }]]) {
      const message = buildMakerUserMessage(queuedMessage([annotatedImage(regions)]));
      expect(message).toEqual({
        type: 'user',
        content: [
          { type: 'text', text: 'inspect attachment' },
          { type: 'image', path: 'xdt-image://session/shot.png', mimeType: 'image/png' },
          { type: 'text', text: ANNOTATED_IMAGE_NOTE },
        ],
      });
    }
  });

  it('ignores region data on images that are not annotated', () => {
    const message = buildMakerUserMessage(
      queuedMessage([
        {
          id: 'image-1',
          name: 'shot.png',
          path: '/repo/shot.png',
          ext: '.png',
          size: 128,
          category: 'image',
          mimeType: 'image/png',
          url: 'xdt-image://session/shot.png',
          annotationRegions: [{ x0: 0.1, y0: 0.1, x1: 0.2, y1: 0.2 }],
        },
      ]),
    );
    expect(message).toEqual({
      type: 'user',
      content: [
        { type: 'text', text: 'inspect attachment' },
        { type: 'image', path: 'xdt-image://session/shot.png', mimeType: 'image/png' },
      ],
    });
  });

  it('does not inject the annotation note for plain images or annotated GIF-as-file blocks', () => {
    expect(
      buildMakerUserMessage(
        queuedMessage([
          {
            id: 'image-1',
            name: 'shot.png',
            path: '/repo/shot.png',
            ext: '.png',
            size: 128,
            category: 'image',
            mimeType: 'image/png',
            url: 'xdt-image://session/shot.png',
          },
          {
            id: 'gif-1',
            name: 'clip.gif',
            path: '/repo/clip.gif',
            ext: '.gif',
            size: 128,
            category: 'image',
            mimeType: 'image/gif',
            url: 'xdt-image://session/clip.gif',
            annotated: true,
          },
        ]),
      ),
    ).toEqual({
      type: 'user',
      content: [
        { type: 'text', text: 'inspect attachment' },
        { type: 'image', path: 'xdt-image://session/shot.png', mimeType: 'image/png' },
        { type: 'file', path: 'xdt-image://session/clip.gif', mimeType: 'image/gif' },
      ],
    });
  });

  it('clears quote metadata when a queued quoted message is rewritten without markers', () => {
    const entry = queuedMessage(undefined);
    entry.text = '> <!-- cindy-composer-quote -->\n> quoted\n\nreply';
    entry.persistedContent = JSON.stringify({
      text: entry.text,
      images: [],
      files: [],
      quotesEncoded: true,
    });
    entry.chatMessage.content = entry.text;
    entry.chatMessage.quotesEncoded = true;

    const updated = updateQueuedMessageText(entry, '> quoted\n\nrevised reply');

    expect(JSON.parse(updated.persistedContent)).toEqual({
      text: '> quoted\n\nrevised reply',
      images: [],
      files: [],
      slashCommandRanges: [],
    });
    expect(updated.chatMessage.quotesEncoded).toBeUndefined();
  });

  it('preserves quote metadata when a queued rewrite still contains markers', () => {
    const entry = queuedMessage(undefined);
    entry.persistedContent = JSON.stringify({
      text: entry.text,
      quotesEncoded: true,
    });
    entry.chatMessage.quotesEncoded = true;
    const rewritten = '> <!-- cindy-composer-quote -->\n> revised quote\n\nreply';

    const updated = updateQueuedMessageText(entry, rewritten);

    expect(JSON.parse(updated.persistedContent)).toEqual({
      text: rewritten,
      quotesEncoded: true,
      slashCommandRanges: [],
    });
    expect(updated.chatMessage.quotesEncoded).toBe(true);
  });

  it('drops stale long-paste offsets when queued text is rewritten', () => {
    const entry = queuedMessage(undefined);
    entry.persistedContent = JSON.stringify({
      text: entry.text,
      images: [],
      files: [],
      pastedTextRanges: [{ start: 0, end: 7, display: 'Pasted text (1 line)' }],
    });
    entry.chatMessage.pastedTextRanges = [{ start: 0, end: 7, display: 'Pasted text (1 line)' }];

    const updated = updateQueuedMessageText(entry, 'rewritten');

    expect(JSON.parse(updated.persistedContent).pastedTextRanges).toBeUndefined();
    expect(updated.chatMessage.pastedTextRanges).toBeUndefined();
    expect(updated.sessionRefs).toBeUndefined();
    expect(updated.trustedSessionReferenceContexts).toBeUndefined();
    expect(updated.sessionReferencesRequireTrustedSnapshot).toBeUndefined();
  });

  it('drops stale agent-reference offsets from both queued message copies', () => {
    const entry = queuedMessage(undefined);
    const reference = {
      kind: 'project' as const,
      start: 0,
      end: 12,
      href: 'cindy://project/repo',
      name: 'repo',
      workingDir: '/repo',
    };
    entry.agentReferences = [reference];
    entry.chatMessage.agentReferences = [reference];

    const updated = updateQueuedMessageText(entry, 'rewritten');

    expect(updated.agentReferences).toBeUndefined();
    expect(updated.chatMessage.agentReferences).toBeUndefined();
  });

  it.each(['CindyCN', 'cindydev'])('preserves %s message references on send and queue edit', (scheme) => {
    const text = `see ${scheme}://session/Task?message=Msg&device=Host`;
    const refs = [{ sessionId: 'Task', messageClientId: 'Msg', deviceId: 'Host' }];
    expect(reconcileSessionRefsForText(text, undefined)).toEqual(refs);
    expect(updateQueuedMessageText(queuedMessage(undefined), text).sessionRefs).toEqual(refs);
  });

  it('uses complete edit hints without reviving prior origins for target-local or removed links', () => {
    const entry = queuedMessage(undefined);
    entry.sessionRefDevices = { removed: 'dev-a', kept: 'dev-b', local: 'dev-b' };
    const text = 'compare cindy://session/kept cindy://session/local cindy://session/added cindy://session/unknown';
    const updated = updateQueuedMessageText(entry, text, [], { kept: 'dev-b', added: 'dev-c', absent: 'dev-a' });

    expect(updated.chatMessage.content).toBe(text);
    expect(updated.sessionRefDevices).toEqual({ kept: 'dev-b', added: 'dev-c' });
    expect(updated.sessionRefs).toBeUndefined();
    expect(updateQueuedMessageText(entry, text, [], sanitizeSessionRefDevices({})).sessionRefDevices).toBeUndefined();
    expect(updateQueuedMessageText(entry, text, []).sessionRefDevices).toEqual({ kept: 'dev-b', local: 'dev-b' });
  });

  it('clears stale slash offsets but keeps the explicit no-legacy marker after a text rewrite', () => {
    const entry = queuedMessage(undefined);
    entry.persistedContent = JSON.stringify({
      text: '/git old',
      images: [],
      files: [],
      slashCommandRanges: [{ start: 0, end: 4 }],
    });
    entry.chatMessage.content = '/git old';
    entry.chatMessage.slashCommandRanges = [{ start: 0, end: 4 }];

    const updated = updateQueuedMessageText(entry, '/unknown rewritten');

    expect(JSON.parse(updated.persistedContent).slashCommandRanges).toEqual([]);
    expect(updated.chatMessage.slashCommandRanges).toEqual([]);
  });

  it('trims sentence punctuation from anchored session links', () => {
    expect(reconcileSessionRefsForText(
      '请查看 cindy://session/current?message=client-1.',
      undefined,
    )).toEqual([{ sessionId: 'current', messageClientId: 'client-1' }]);
  });

  it('strips trusted reference bodies from crash-recovery persistence', () => {
    const entry = queuedMessage(undefined);
    entry.sessionRefs = [{ sessionId: 'source', deviceId: 'source-device' }];
    entry.trustedSessionReferenceContexts = [{
      sessionId: 'source',
      source: 'device-link',
      deviceId: 'source-device',
      messages: [{ role: 'user', content: 'private referenced body' }],
      range: 'recent',
      messageCount: 1,
      truncated: false,
    }];

    const persisted = sanitizeQueuedMessageForPersistence(entry);

    expect(persisted.trustedSessionReferenceContexts).toBeUndefined();
    expect(persisted.sessionReferencesRequireTrustedSnapshot).toBe(true);
    expect(persisted.sessionRefs).toEqual(entry.sessionRefs);
    expect(JSON.stringify(persisted)).not.toContain('private referenced body');
    expect(entry.trustedSessionReferenceContexts).toHaveLength(1);
  });

  it('strips hydrated message-chip bodies from both queue reference copies', () => {
    const entry = queuedMessage(undefined);
    const href = 'cindy://session/source?message=message-1';
    const reference = {
      kind: 'message' as const,
      start: 0,
      end: href.length,
      href,
      sessionId: 'source',
      messageClientId: 'message-1',
      text: 'process-local referenced body',
      truncated: true,
    };
    entry.text = href;
    entry.agentReferences = [reference];
    entry.chatMessage.agentReferences = [reference];
    entry.persistedContent = JSON.stringify({
      text: href,
      agentReferences: [reference],
    });

    const persisted = sanitizeQueuedMessageForPersistence(entry);

    expect(persisted.agentReferences?.[0]).not.toHaveProperty('text');
    expect(persisted.agentReferences?.[0]).not.toHaveProperty('truncated');
    expect(persisted.chatMessage.agentReferences?.[0]).not.toHaveProperty('text');
    expect(persisted.chatMessage.agentReferences?.[0]).not.toHaveProperty('truncated');
    expect(JSON.parse(persisted.persistedContent).agentReferences[0])
      .not.toHaveProperty('text');
    expect(JSON.parse(persisted.persistedContent).agentReferences[0])
      .not.toHaveProperty('truncated');
    expect(JSON.stringify(persisted)).not.toContain('process-local referenced body');
    expect(entry.agentReferences?.[0]).toHaveProperty('text', 'process-local referenced body');
    expect(entry.chatMessage.agentReferences?.[0])
      .toHaveProperty('text', 'process-local referenced body');
  });

  it.each([false, true])('sanitizes quota activity while preserving hidden continuation metadata (hidden=%s)', hidden => {
    const entry = queuedMessage(undefined);
    entry.autoResume = hidden;
    entry.autoResumeInfo = {
      reason: USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
      attempt: 1,
      maxAttempts: 3,
      sessionTotal: 0,
    };
    const persisted = sanitizeQueuedMessageForPersistence(entry);
    expect(persisted.autoResumeInfo).toEqual(hidden ? entry.autoResumeInfo : undefined);
    expect(entry.autoResumeInfo.reason).toBe(USAGE_LIMIT_RESET_AUTO_RESUME_REASON);
  });

  it('strips transient Bot host state from crash-recovery snapshots', () => {
    const entry = queuedMessage(undefined);
    const href = 'cindy://bot/bot-b';
    const reference = {
      kind: 'bot' as const,
      start: 0,
      end: href.length,
      href,
      botId: 'bot-b',
      name: '小柴',
      hostSnapshot: {
        availability: 'ready' as const,
        activity: 'working' as const,
        activeDelegations: 1,
      },
    };
    entry.text = href;
    entry.agentReferences = [reference];
    entry.chatMessage.agentReferences = [reference];
    entry.persistedContent = JSON.stringify({ text: href, agentReferences: [reference] });

    const persisted = sanitizeQueuedMessageForPersistence(entry);

    expect(persisted.agentReferences?.[0]).not.toHaveProperty('hostSnapshot');
    expect(persisted.chatMessage.agentReferences?.[0]).not.toHaveProperty('hostSnapshot');
    expect(JSON.parse(persisted.persistedContent).agentReferences[0])
      .not.toHaveProperty('hostSnapshot');
    expect(entry.agentReferences?.[0]).toHaveProperty('hostSnapshot');
    expect(entry.chatMessage.agentReferences?.[0]).toHaveProperty('hostSnapshot');
  });

  it('reconciles both current and legacy session links on queue edits', () => {
    expect(
      reconcileSessionRefsForText(
        'cindy://session/current?message=client-1 and xdt-maker://session/legacy',
        undefined,
      ),
    ).toEqual([
      { sessionId: 'current', messageClientId: 'client-1' },
      { sessionId: 'legacy' },
    ]);
  });

  describe('plain session link origins through queue and projection', () => {
    const bare = 'cindy://session/A';
    const remote = bare + '?device=other';
    const sessionRead = {
      agentKind: 'pi' as const, supportsRemote: false, supportsTaskDigest: false, selfDeviceId: 'here',
    };

    function project(text: string, previous?: { sessionId: string; deviceId: string }[]) {
      const refs = reconcileSessionRefsForText(text, previous);
      const entry = { ...queuedMessage([]), text, sessionRefDevices: extractSessionRefDevices(refs) };
      return { devices: entry.sessionRefDevices, projected: getAgentFacingText(entry, { sessionRead }) };
    }

    it.each([true, false])('keeps same-ID targets distinct (remote first: %s)', (remoteFirst) => {
      const text = (remoteFirst ? [remote, bare] : [bare, remote]).join('\n');
      const { projected, devices } = project(text);
      expect(projected.startsWith(text + '\n\n')).toBe(true);
      expect(projected).toContain('"' + bare + '" -> local task (use session_id "A")');
      expect(projected).toContain('"' + remote + '" -> another computer (device "other", unavailable to read in this task)');
      expect(devices).toBeUndefined();
    });

    it('preserves the saved origin across regional schemes for the same session', () => {
      const text = 'CindyCN://session/A?device=other\ncindydev://session/A';
      const { devices, projected } = project(text, [{ sessionId: 'A', deviceId: 'known' }]);
      expect(devices).toEqual({ A: 'known' });
      expect(projected).toContain(text + '?device=known');
    });

    it('keeps single origins', () => {
      expect(project(bare).devices).toBeUndefined();
      expect(project(bare).projected.startsWith(bare + '\n')).toBe(true);
      expect(project(remote).devices).toEqual({ A: 'other' });
      expect(project(remote).projected).toContain('unavailable');
    });

    it('keeps the existing remote origin of a bare link', () => {
      const previous = [{ sessionId: 'A', deviceId: 'known' }];
      expect(project(bare, previous).projected).toContain(bare + '?device=known');
      const mixed = project(remote + '\n' + bare, previous);
      expect(mixed.devices).toEqual({ A: 'known' });
      expect(mixed.projected).toContain(remote + '\n' + bare + '?device=known');
    });

    it('looks up the bare origin once and preserves the saved origin on queue edits', () => {
      const text = [remote, bare, bare, remote].join('\n');
      let lookups = 0;
      const refs = reconcileSessionRefsForText(text, undefined, () => {
        lookups += 1;
        return 'known';
      });
      expect(lookups).toBe(1);
      expect(refs).toEqual([{ sessionId: 'A', deviceId: 'known' }]);
      const entry = updateQueuedMessageText({ ...queuedMessage([]), sessionRefDevices: { A: 'known' } }, text);
      expect(getAgentFacingText(entry, { sessionRead })).toContain(remote + '\n' + bare + '?device=known');
    });
  });

  it('binds the device frozen into the link even when the live lookup misses', () => {
    expect(
      reconcileSessionRefsForText(
        '看这个 cindy://session/remote-1?device=dev-studio',
        undefined,
        () => undefined,
      ),
    ).toEqual([{ sessionId: 'remote-1', deviceId: 'dev-studio' }]);
  });

  it('prefers the frozen link device over live lookup and previous hints', () => {
    expect(
      reconcileSessionRefsForText(
        'cindy://session/remote-1?message=client-1&device=dev-frozen.',
        [{ sessionId: 'remote-1', deviceId: 'dev-hint' }],
        () => 'dev-live',
      ),
    ).toEqual([
      { sessionId: 'remote-1', messageClientId: 'client-1', deviceId: 'dev-frozen' },
    ]);
  });

  it('falls back to live lookup then previous hints for links without a device parameter', () => {
    expect(
      reconcileSessionRefsForText('cindy://session/remote-1', undefined, () => 'dev-live'),
    ).toEqual([{ sessionId: 'remote-1', deviceId: 'dev-live' }]);
    expect(
      reconcileSessionRefsForText(
        'cindy://session/remote-1',
        [{ sessionId: 'remote-1', deviceId: 'dev-hint' }],
        () => undefined,
      ),
    ).toEqual([{ sessionId: 'remote-1', deviceId: 'dev-hint' }]);
  });

  it('treats an empty or malformed device parameter as absent', () => {
    expect(
      reconcileSessionRefsForText('cindy://session/remote-1?device=', undefined, () => undefined),
    ).toEqual([{ sessionId: 'remote-1' }]);
    expect(
      reconcileSessionRefsForText(
        'cindy://session/remote-1?device=%ZZ&message=client-1',
        undefined,
        () => undefined,
      ),
    ).toEqual([{ sessionId: 'remote-1', messageClientId: 'client-1' }]);
  });

  it('projects encoded quote markers for Agent use without changing queue or persistence wire', () => {
    const entry = queuedMessage(undefined);
    const text = '> <!-- cindy-composer-quote -->\n> selected\n\nreply';
    entry.text = text;
    entry.persistedContent = JSON.stringify({ text, quotesEncoded: true });
    entry.chatMessage.content = text;
    entry.chatMessage.quotesEncoded = true;

    expect(getAgentFacingText(entry)).toBe('> selected\n\nreply');
    expect(buildMakerUserMessage(entry)).toEqual({
      type: 'user',
      content: '> selected\n\nreply',
    });
    expect(entry.text).toBe(text);
    expect(entry.persistedContent).toBe(JSON.stringify({ text, quotesEncoded: true }));
    expect(entry.chatMessage).toMatchObject({ content: text, quotesEncoded: true });
  });

  it('keeps a hand-written marker when quotesEncoded is false', () => {
    const entry = queuedMessage(undefined);
    entry.text = '> <!-- cindy-composer-quote -->\n> hand written';
    entry.chatMessage.content = entry.text;

    expect(getAgentFacingText(entry)).toBe(entry.text);
  });

  it('keeps the copied guest link in model input when the composer presents it as a titled chip', () => {
    const entry = queuedMessage(undefined);
    const href = buildTaskDeepLink('task.1', sharedTaskHostPeer('shared', 'host (QA)'));
    const chip = `[Build](${href})`;
    entry.text = `查看进度 ${chip}`;
    entry.agentReferences = [{ kind: 'session', sessionId: 'task.1', title: 'Build',
      start: entry.text.indexOf(chip), end: entry.text.length, href }];
    expect(reconcileSessionRefsForText(entry.text, undefined, () => 'another-device')).toEqual([]);
    expect(buildMakerUserMessage(entry)).toMatchObject({ type: 'user', content: expect.stringContaining(href) });
  });

  it('expands a message chip to its full semantic body instead of sending only the deep link', () => {
    const entry = queuedMessage(undefined);
    const href = 'cindy://session/session-a?message=message-a';
    entry.text = `please inspect ${href}`;
    entry.chatMessage.content = entry.text;
    entry.agentReferences = [{
      kind: 'message',
      start: entry.text.indexOf(href),
      end: entry.text.length,
      href,
      sessionId: 'session-a',
      messageClientId: 'message-a',
      text: 'Complete target message body',
    }];

    const projected = getAgentFacingText(entry);
    expect(projected).toContain('Complete target message body');
    expect(projected).toContain('Session ID: "session-a"');
    expect(projected).toContain('Message ID: "message-a"');
    expect(projected).not.toContain(href);
  });

  it('selects only raw un-inlined message anchors for eager hydration and caps them at MAX_SESSION_REFERENCES', () => {
    const refs = [
      { sessionId: 'plain-1' },
      { sessionId: 'plain-2', deviceId: 'dev-1' },
      { sessionId: 'inlined', messageClientId: 'm-inline' },
      ...Array.from({ length: 10 }, (_, index) => ({
        sessionId: `anchor-${index}`,
        messageClientId: `m-${index}`,
        deviceId: 'dev-2',
      })),
    ];

    const selected = selectSessionRefsForHydration(refs, new Set(['inlined\u0000m-inline']));
    expect(selected).toHaveLength(MAX_SESSION_REFERENCES);
    expect(selected).toEqual(
      Array.from({ length: MAX_SESSION_REFERENCES }, (_, index) => ({
        sessionId: `anchor-${index}`,
        messageClientId: `m-${index}`,
        deviceId: 'dev-2',
      })),
    );
  });

  it('leaves slash, long-paste text and file mentions unchanged for Agent delivery', () => {
    const entry = queuedMessage(undefined);
    entry.text = '/learn\nfull pasted body\n@"docs/spec.md"';
    entry.chatMessage.content = entry.text;
    entry.chatMessage.pastedTextRanges = [{
      start: 7,
      end: 23,
      display: 'Pasted text (2 lines)',
    }];
    entry.chatMessage.slashCommandRanges = [{ start: 0, end: 6 }];
    entry.mentions = [{ type: 'file', name: 'spec.md', path: 'docs/spec.md' }];

    expect(buildMakerUserMessage(entry)).toEqual({
      type: 'user',
      content: [
        { type: 'text', text: entry.text },
        { type: 'mention', name: 'spec.md', path: 'docs/spec.md', kind: 'file' },
      ],
    });
  });

  it('replaces or clears structured reference offsets during queue content edits', () => {
    const old = queuedMessage(undefined);
    old.agentReferences = [{
      kind: 'session',
      start: 0,
      end: old.text.length,
      href: 'cindy://session/old',
      sessionId: 'old',
    }];
    const next = queuedMessage(undefined);
    next.text = 'plain replacement';
    next.persistedContent = JSON.stringify({
      text: next.text,
      images: [],
      files: [],
    });
    next.chatMessage.content = next.text;

    const updated = updateQueuedMessageContent(old, next);
    expect(updated.agentReferences).toBeUndefined();
    expect(updated.persistedContent).toBe(next.persistedContent);
  });

  it('adopts dictation that an edit adds to a typed queued row', () => {
    const typed = queuedMessage(undefined);
    const edited = queuedMessage(undefined);
    edited.text = 'typed text plus dictated words';
    edited.persistedContent = edited.text;
    edited.chatMessage.content = edited.text;
    edited.voiceDictation = true;

    const updated = updateQueuedMessageContent(typed, edited);
    expect(updated.text).toBe(edited.text);
    expect(updated.voiceDictation).toBe(true);
  });

  it('keeps the dictation marker a queued row already carried', () => {
    const dictated = queuedMessage(undefined);
    dictated.voiceDictation = true;
    const edited = queuedMessage(undefined);
    edited.text = 'rewritten by hand';
    edited.persistedContent = edited.text;
    edited.chatMessage.content = edited.text;

    const updated = updateQueuedMessageContent(dictated, edited);
    expect(updated.voiceDictation).toBe(true);
  });

  it('retains the original queued plan mode on chatMessage.retryPlanMode across edits', () => {
    const normalQueued = queuedMessage(undefined);
    normalQueued.createOpts.planMode = false;
    normalQueued.chatMessage.retryPlanMode = false;
    const normalEdit = queuedMessage(undefined);
    normalEdit.text = 'edited normal';
    normalEdit.persistedContent = normalEdit.text;
    normalEdit.chatMessage.content = normalEdit.text;
    normalEdit.createOpts.planMode = true;
    normalEdit.chatMessage.retryPlanMode = true;

    const updatedNormal = updateQueuedMessageContent(normalQueued, normalEdit);
    expect(updatedNormal.createOpts.planMode).toBe(false);
    expect(updatedNormal.chatMessage.retryPlanMode).toBe(false);

    const planQueued = queuedMessage(undefined);
    planQueued.createOpts.planMode = true;
    planQueued.chatMessage.retryPlanMode = true;
    const planEdit = queuedMessage(undefined);
    planEdit.text = 'edited plan';
    planEdit.persistedContent = planEdit.text;
    planEdit.chatMessage.content = planEdit.text;
    planEdit.createOpts.planMode = false;
    planEdit.chatMessage.retryPlanMode = false;

    const updatedPlan = updateQueuedMessageContent(planQueued, planEdit);
    expect(updatedPlan.createOpts.planMode).toBe(true);
    expect(updatedPlan.chatMessage.retryPlanMode).toBe(true);

    const legacyQueued = queuedMessage(undefined);
    delete legacyQueued.createOpts.planMode;
    delete legacyQueued.chatMessage.retryPlanMode;
    const legacyEdit = queuedMessage(undefined);
    legacyEdit.text = 'edited legacy';
    legacyEdit.persistedContent = legacyEdit.text;
    legacyEdit.chatMessage.content = legacyEdit.text;
    legacyEdit.chatMessage.retryPlanMode = true;

    const updatedLegacy = updateQueuedMessageContent(legacyQueued, legacyEdit);
    expect(updatedLegacy.chatMessage.retryPlanMode).toBeUndefined();
    expect('retryPlanMode' in updatedLegacy.chatMessage).toBe(false);
  });
});

describe('properties from fix history', () => {
  const idArb = fc.stringMatching(/^[A-Za-z0-9_-]{1,6}$/);
  const proseArb = fc.constantFrom(' ', ' 看这个 ', '，然后 ', '\n', ' and ', '! ', '（', '）');
  const paramArb = fc.record({
    key: fc.constantFrom('message', 'device', 'other'),
    value: fc.oneof(idArb, fc.constant(''), fc.constant('%ZZ'), idArb.map((id) => encodeURIComponent(`任务${id}`))),
  });
  const sessionIdArb = fc.oneof(idArb, idArb.map((id) => `%E4%BB%BB${id}`));
  const linkArb = fc.record({
    scheme: fc.constantFrom('cindy', 'xdt-maker'),
    sessionId: sessionIdArb,
    params: fc.array(paramArb, { maxLength: 4 }),
    trailing: fc.constantFrom('', '.', '..'),
  });
  type LinkSpec = { scheme: string; sessionId: string; params: Array<{ key: string; value: string }>; trailing: string };
  const renderLink = (link: LinkSpec) => {
    const query = link.params.map((p) => `${p.key}=${p.value}`).join('&');
    return `${link.scheme}://session/${link.sessionId}${query ? `?${query}` : ''}${link.trailing}`;
  };
  const safeDecode = (value: string): string | undefined => {
    try {
      return decodeURIComponent(value) || undefined;
    } catch {
      return undefined;
    }
  };

  it('reconciles session refs exactly like a first-valid-parameter reference model (76b0532330b)', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(proseArb, linkArb), { maxLength: 5 }),
        fc.dictionary(idArb, idArb, { maxKeys: 3 }),
        fc.dictionary(idArb, idArb, { maxKeys: 3 }),
        (segments, live, hints) => {
          const text = segments.map(([prose, link]) => `${prose}${renderLink(link)}`).join('') + ' ';
          const previous = Object.entries(hints).map(([sessionId, deviceId]) => ({ sessionId, deviceId }));
          const expected: Array<{ sessionId: string; messageClientId?: string; deviceId?: string }> = [];
          const seen = new Map<string, number>();
          for (const [, link] of segments) {
            const sessionId = safeDecode(link.sessionId);
            if (!sessionId) continue;
            let message: string | undefined;
            let device: string | undefined;
            for (const param of link.params) {
              if (param.key === 'message' && message === undefined) message = safeDecode(param.value);
              if (param.key === 'device' && device === undefined) device = safeDecode(param.value);
            }
            const key = `${sessionId}\u0000${message ?? ''}`;
            const index = seen.get(key) ?? expected.length;
            if (index < expected.length && (message || device)) continue;
            seen.set(key, index);
            const deviceId = device ?? (Object.hasOwn(live, sessionId) ? live[sessionId] : undefined)
              ?? (Object.hasOwn(hints, sessionId) ? hints[sessionId] : undefined);
            expected[index] = {
              sessionId,
              ...(message ? { messageClientId: message } : {}),
              ...(deviceId ? { deviceId } : {}),
            };
          }
          const actual = reconcileSessionRefsForText(
            text,
            previous,
            (sessionId) => (Object.hasOwn(live, sessionId) ? live[sessionId] : undefined),
          );
          expect(actual).toEqual(expected);
        },
      ),
      { seed: 0x5f01, numRuns: 300 },
    );
  });

  const referenceArb = fc.oneof(
    fc.record({
      kind: fc.constant('message' as const),
      href: fc.constant('cindy://session/s?message=m'),
      sessionId: fc.constant('s'),
      messageClientId: fc.constant('m'),
      text: fc.option(fc.string(), { nil: undefined }),
      truncated: fc.option(fc.boolean(), { nil: undefined }),
    }, { requiredKeys: ['kind', 'href', 'sessionId', 'messageClientId'] }),
    fc.record({
      kind: fc.constant('bot' as const),
      href: fc.constant('cindy://bot/b'),
      botId: fc.constant('b'),
      name: fc.constant('小柴'),
      hostSnapshot: fc.constant({ availability: 'ready', activity: 'working', activeDelegations: 1 }),
    }, { requiredKeys: ['kind', 'href', 'botId', 'name'] }),
    fc.constant({ kind: 'session', href: 'cindy://session/x', sessionId: 'x' }),
    fc.constantFrom(null, 'legacy-string', [1, 2]),
  ).chain((reference) => fc.record({ start: fc.nat(20), end: fc.nat(40) }).map((offsets) => (
    reference && typeof reference === 'object' && !Array.isArray(reference) ? { ...reference, ...offsets } : reference
  )));
  const referencesArb = fc.option(fc.array(referenceArb, { maxLength: 4 }), { nil: undefined });
  const queuedArb = fc.record({
    top: referencesArb,
    chat: referencesArb,
    persisted: fc.oneof(
      fc.constant('plain text payload'),
      fc.constant('{not json'),
      referencesArb.map((refs) => JSON.stringify({ text: 'payload', ...(refs ? { agentReferences: refs } : {}) })),
    ),
    trusted: fc.boolean(),
    hostOnlyPrefix: fc.option(fc.constantFrom('[host] ', ''), { nil: undefined }),
    autoResume: fc.option(fc.boolean(), { nil: undefined }),
    autoResumeReason: fc.option(fc.constantFrom(USAGE_LIMIT_RESET_AUTO_RESUME_REASON, 'stream-error'), { nil: undefined }),
  }).map((spec) => {
    const entry = queuedMessage(undefined);
    if (spec.top) entry.agentReferences = spec.top as never;
    if (spec.chat) entry.chatMessage.agentReferences = spec.chat as never;
    entry.persistedContent = spec.persisted;
    if (spec.trusted) {
      entry.sessionRefs = [{ sessionId: 'source' }];
      entry.trustedSessionReferenceContexts = [{
        sessionId: 'source', source: 'device-link', deviceId: 'd', messages: [{ role: 'user', content: 'private body' }],
        range: 'recent', messageCount: 1, truncated: false,
      }];
    }
    if (spec.hostOnlyPrefix !== undefined) entry[HOST_ONLY_AGENT_PREFIX] = spec.hostOnlyPrefix;
    if (spec.autoResume !== undefined) entry.autoResume = spec.autoResume;
    if (spec.autoResumeReason) {
      entry.autoResumeInfo = { reason: spec.autoResumeReason, attempt: 1, maxAttempts: 3, sessionTotal: 1 };
    }
    return entry;
  });
  const allReferenceCopies = (item: AgentInputQueuedMessage): unknown[] => {
    let persisted: unknown[] = [];
    try {
      const parsed = JSON.parse(item.persistedContent) as { agentReferences?: unknown };
      if (Array.isArray(parsed?.agentReferences)) persisted = parsed.agentReferences;
    } catch {
    }
    return [...(item.agentReferences ?? []), ...(item.chatMessage.agentReferences ?? []), ...persisted];
  };
  const shape = (references: unknown[]) => references.map((reference) => {
    if (!reference || typeof reference !== 'object' || Array.isArray(reference)) return reference;
    const rest: Record<string, unknown> = { ...(reference as Record<string, unknown>) };
    delete rest.text;
    delete rest.truncated;
    delete rest.hostSnapshot;
    return rest;
  });

  it('crash-recovery snapshots drop every transient field, keep the rest, and are idempotent (bf014352a55, 0f6b989e277)', () => {
    fc.assert(
      fc.property(queuedArb, (entry) => {
        const before = JSON.stringify(entry);
        const persisted = sanitizeQueuedMessageForPersistence(entry);
        expect(JSON.stringify(entry)).toBe(before);
        for (const reference of allReferenceCopies(persisted)) {
          if (!reference || typeof reference !== 'object' || Array.isArray(reference)) continue;
          expect(reference).not.toHaveProperty('text');
          expect(reference).not.toHaveProperty('truncated');
          expect(reference).not.toHaveProperty('hostSnapshot');
        }
        expect(shape(allReferenceCopies(persisted))).toEqual(shape(allReferenceCopies(entry)));
        expect(persisted[HOST_ONLY_AGENT_PREFIX]).toBeUndefined();
        expect(persisted.trustedSessionReferenceContexts).toBeUndefined();
        expect(JSON.stringify(persisted)).not.toContain('private body');
        if (entry.trustedSessionReferenceContexts) expect(persisted.sessionReferencesRequireTrustedSnapshot).toBe(true);
        const transientResume = !entry.autoResume && entry.autoResumeInfo?.reason === USAGE_LIMIT_RESET_AUTO_RESUME_REASON;
        expect(persisted.autoResumeInfo).toEqual(transientResume ? undefined : entry.autoResumeInfo);
        expect(persisted.clientId).toBe(entry.clientId);
        expect(persisted.text).toBe(entry.text);
        expect(sanitizeQueuedMessageForPersistence(persisted)).toEqual(persisted);
      }),
      { seed: 0x5f02, numRuns: 300 },
    );
  });

  it('a queue text rewrite leaves no stale offsets in any copy and re-derives refs from the new text (789f417c70b, fefaf15272d, 0f6b989e277)', () => {
    const quoteLine = '> <!-- cindy-composer-quote -->';
    fc.assert(
      fc.property(
        queuedArb,
        fc.record({
          hidden: fc.constantFrom('none', 'toolsDisabled', 'agentOmitsTriggerPrefix'),
          jsonPersisted: fc.boolean(),
          quotesEncoded: fc.boolean(),
          newText: fc.oneof(
            fc.string({ maxLength: 12 }),
            fc.tuple(proseArb, linkArb).map(([prose, link]) => `${prose}${renderLink(link)} `),
            fc.string({ maxLength: 6 }).map((tail) => `${quoteLine}\n> q\n\n${tail}`),
            fc.string({ maxLength: 6 }).map((tail) => `${UI_ACTION_TRIGGER_PREFIX}${tail}`),
          ),
        }),
        (base, spec) => {
          const entry: AgentInputQueuedMessage = { ...base, chatMessage: { ...base.chatMessage } };
          if (spec.hidden !== 'none') {
            entry.text = `${UI_ACTION_TRIGGER_PREFIX}old`;
            if (spec.hidden === 'toolsDisabled') entry.toolsDisabled = true;
            else entry.agentOmitsTriggerPrefix = true;
          }
          entry.chatMessage.pastedTextRanges = [{ start: 0, end: 1, display: 'x' }];
          entry.chatMessage.slashCommandRanges = [{ start: 0, end: 1 }];
          if (spec.quotesEncoded) entry.chatMessage.quotesEncoded = true;
          if (spec.jsonPersisted) {
            entry.persistedContent = JSON.stringify({
              text: entry.text,
              agentReferences: [{ kind: 'session', start: 0, end: 3, href: 'cindy://session/x', sessionId: 'x' }],
              pastedTextRanges: [{ start: 0, end: 1, display: 'x' }],
              ...(spec.quotesEncoded ? { quotesEncoded: true } : {}),
            });
          }
          const updated = updateQueuedMessageText(entry, spec.newText);
          const keepsHiddenPrefix = spec.hidden !== 'none' && !spec.newText.startsWith(UI_ACTION_TRIGGER_PREFIX);
          const expectedText = keepsHiddenPrefix ? `${UI_ACTION_TRIGGER_PREFIX}${spec.newText}` : spec.newText;
          expect(updated.text).toBe(expectedText);
          expect(updated.chatMessage.content).toBe(expectedText);
          expect(updated.clientId).toBe(entry.clientId);
          expect(updated.chatMessage.clientId).toBe(entry.chatMessage.clientId);
          expect(updated.chatMessage.createdAt).toBe(entry.chatMessage.createdAt);
          expect(updated.agentReferences).toBeUndefined();
          expect(updated.chatMessage.agentReferences).toBeUndefined();
          expect(updated.chatMessage.pastedTextRanges).toBeUndefined();
          expect(updated.chatMessage.slashCommandRanges).toEqual([]);
          const hasMarker = expectedText.split('\n').some((line) => line.trimStart() === quoteLine);
          if (!hasMarker) expect(updated.chatMessage.quotesEncoded).toBeUndefined();
          if (spec.jsonPersisted) {
            const parsed = JSON.parse(updated.persistedContent) as Record<string, unknown>;
            expect(parsed.text).toBe(expectedText);
            expect(parsed).not.toHaveProperty('agentReferences');
            expect(parsed).not.toHaveProperty('pastedTextRanges');
            expect(parsed.slashCommandRanges).toEqual([]);
            if (!hasMarker) expect(parsed).not.toHaveProperty('quotesEncoded');
          }
          const allRefs = reconcileSessionRefsForText(
            expectedText,
            entry.sessionRefs,
            entry.sessionRefDevices ? (id) => entry.sessionRefDevices![id] : undefined,
          );
          const refs = selectSessionRefsForHydration(allRefs);
          expect(updated.sessionRefs).toEqual(refs.length > 0 ? refs : undefined);
          if (JSON.stringify(refs) !== JSON.stringify(entry.sessionRefs ?? [])) {
            expect(updated.trustedSessionReferenceContexts).toBeUndefined();
            expect(updated.sessionReferencesRequireTrustedSnapshot).toBeUndefined();
          }
        },
      ),
      { seed: 0x5f03, numRuns: 300 },
    );
  });

  it('hidden pending-queue rows are never editable whatever follows their id prefix (2005fe4ba8a)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX, ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX),
        fc.string({ maxLength: 12 }),
        fc.string({ maxLength: 12 }),
        (prefix, suffix, text) => {
          expect(canEditQueuedMessage({ clientId: `${prefix}${suffix}`, text })).toBe(false);
          expect(isHiddenPendingQueueClientId(`${prefix}${suffix}`)).toBe(true);
        },
      ),
      { seed: 0x5f04, numRuns: 100 },
    );
  });
});
