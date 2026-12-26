import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import type { AttachedFile, SerializedAttachedFile } from '@/lib/fileTypes';
import { parseUserContent, stringifyUserContent } from '@/lib/imageRef';
import {
  buildMakerUserContentBlocks,
  buildMakerUserMessage,
  buildUserMessageAttachmentPayload,
} from '@/lib/messageAttachmentPayload';

type AttachmentFixture = AttachedFile & {
  base64?: string;
  textContent?: string;
  truncated?: boolean;
};

function attachment(overrides: Partial<AttachmentFixture>): AttachmentFixture {
  const name = overrides.name ?? 'file.txt';
  return {
    id: overrides.id ?? `att-${name}`,
    name,
    path: overrides.path ?? join('repo', name),
    ext: overrides.ext ?? '.txt',
    size: overrides.size ?? 42,
    category: overrides.category ?? 'text',
    mimeType: overrides.mimeType ?? 'text/plain',
    ...overrides,
  };
}

describe('messageAttachmentPayload', () => {
  it('keeps cached image URLs as the primary render, persist, and SDK source', () => {
    const image = attachment({
      name: 'shot.png',
      path: 'clipboard://paste-1',
      ext: '.png',
      category: 'image',
      mimeType: 'image/png',
      url: 'xdt-image://session/shot.png',
      originalName: 'original.png',
      base64: 'legacy-inline-should-not-win',
    });

    const payload = buildUserMessageAttachmentPayload([image]);

    expect(payload.serializedFiles).toEqual([
      expect.objectContaining({
        name: 'shot.png',
        path: 'clipboard://paste-1',
        url: 'xdt-image://session/shot.png',
        originalName: 'original.png',
        pathOrigin: 'desktop-host',
      }),
    ]);
    expect(payload.imageAttachments).toEqual([
      {
        url: 'xdt-image://session/shot.png',
        mimeType: 'image/png',
        originalName: 'original.png',
      },
    ]);
    expect(payload.persistImageRefs).toEqual(payload.imageAttachments);

    expect(buildMakerUserContentBlocks('', undefined, payload.serializedFiles)).toEqual([
      {
        type: 'image',
        path: 'xdt-image://session/shot.png',
        mimeType: 'image/png',
        pathOrigin: 'desktop-host',
        originalName: 'original.png',
      },
    ]);
  });

  it('puts annotation regions on the wire only for burned (annotated) images', () => {
    const regions = [{ x0: 0.1, y0: 0.2, x1: 0.3, y1: 0.4 }];
    const burned = attachment({
      id: 'burned',
      name: 'shot-annotated.png',
      ext: '.png',
      category: 'image',
      mimeType: 'image/png',
      url: 'cindy-media://blobs/burned.png',
      annotated: true,
      annotationSourceUrl: 'cindy-media://blobs/source.png',
      annotationStrokes: [{ points: [{ x: 0.1, y: 0.2 }] }],
      annotationRegions: regions,
    });
    const draft = attachment({
      id: 'draft',
      name: 'draft.png',
      ext: '.png',
      category: 'image',
      mimeType: 'image/png',
      url: 'cindy-media://blobs/draft.png',
      annotationRegions: regions,
    });

    const payload = buildUserMessageAttachmentPayload([burned, draft]);

    expect(payload.serializedFiles?.[0]).toMatchObject({ annotated: true, annotationRegions: regions });
    expect(payload.serializedFiles?.[0]).not.toHaveProperty('annotationSourceUrl');
    expect(payload.serializedFiles?.[0]).not.toHaveProperty('annotationStrokes');
    expect(payload.serializedFiles?.[1]).not.toHaveProperty('annotationRegions');
  });

  it('restores shapes and the crop from a sent message, and tells the model about the crop', () => {
    const marks: AttachedFile['annotationStrokes'] = [
      { kind: 'rect', ink: 'blue', points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.6 }] },
      { kind: 'step', step: 1, points: [{ x: 0.4, y: 0.4 }] },
      { kind: 'crop', points: [{ x: 0.3, y: 0.2 }, { x: 0.7, y: 0.8 }] },
    ];
    const crop = { x0: 0.3, y0: 0.2, x1: 0.7, y1: 0.8 };
    const payload = buildUserMessageAttachmentPayload([
      attachment({
        name: 'shot-annotated.png',
        ext: '.png',
        category: 'image',
        mimeType: 'image/png',
        url: 'cindy-media://blobs/burned.png',
        annotated: true,
        annotationSourceUrl: 'cindy-media://blobs/source.png',
        annotationStrokes: marks,
        annotationCrop: crop,
      }),
    ]);
    expect(payload.serializedFiles?.[0]).toMatchObject({ annotated: true, annotationCrop: crop });
    expect(payload.persistImageRefs[0]).not.toHaveProperty('annotationStrokes');

    const { images } = parseUserContent(stringifyUserContent('看这里', payload.persistImageRefs));
    expect(images).toEqual([
      {
        url: 'cindy-media://blobs/burned.png',
        mimeType: 'image/png',
        originalName: 'shot-annotated.png',
        annotationSourceUrl: 'cindy-media://blobs/source.png',
        annotationStrokes: marks,
      },
    ]);
    expect(images).toEqual(payload.imageAttachments);
  });

  it('sends a base-annotated image (lost source, burned pixels) as annotated without regions', () => {
    const fallback = attachment({
      id: 'fallback',
      name: 'shot-annotated.png',
      ext: '.png',
      category: 'image',
      mimeType: 'image/png',
      url: 'cindy-media://blobs/burned.png',
      baseAnnotated: true,
    });
    const [file] = buildUserMessageAttachmentPayload([fallback]).serializedFiles ?? [];
    expect(file).toMatchObject({ annotated: true });
    expect(file).not.toHaveProperty('annotationRegions');
    expect(file).not.toHaveProperty('baseAnnotated');
  });

  it('uses base64 only for image fallback and keeps it out of persisted refs', () => {
    const image = attachment({
      name: 'fallback.png',
      path: 'clipboard://paste-2',
      ext: '.png',
      category: 'image',
      mimeType: 'image/png',
      base64: 'inline-image',
    });

    const payload = buildUserMessageAttachmentPayload([image]);

    expect(payload.imageAttachments).toEqual([
      {
        base64: 'inline-image',
        mimeType: 'image/png',
        originalName: 'fallback.png',
      },
    ]);
    expect(payload.persistImageRefs).toEqual([]);
    expect(buildMakerUserContentBlocks('', undefined, payload.serializedFiles)).toEqual([
      {
        type: 'image',
        base64: 'inline-image',
        mimeType: 'image/png',
        pathOrigin: 'desktop-host',
        originalName: 'fallback.png',
      },
    ]);
  });

  it('marks a desktop image path so remote sessions can keep the local-file warning', () => {
    const imagePath = join('desktop', 'photo.jpg');
    const image = attachment({
      name: 'photo.jpg',
      path: imagePath,
      ext: '.jpg',
      category: 'image',
      mimeType: 'image/jpeg',
    });

    expect(buildMakerUserContentBlocks('', undefined, [image])).toEqual([
      {
        type: 'image',
        path: imagePath,
        mimeType: 'image/jpeg',
        pathOrigin: 'desktop-host',
        originalName: 'photo.jpg',
      },
    ]);
  });

  it('passes non-image files by path for render, persist, and SDK send', () => {
    const pdfPath = join('repo', 'doc.pdf');
    const pdf = attachment({
      name: 'doc.pdf',
      path: pdfPath,
      ext: '.pdf',
      category: 'pdf',
      mimeType: 'application/pdf',
    });

    const payload = buildUserMessageAttachmentPayload([pdf]);

    expect(payload.fileAttachments).toEqual([{ name: 'doc.pdf', path: pdfPath }]);
    expect(payload.persistFileRefs).toEqual([{ name: 'doc.pdf', path: pdfPath }]);
    expect(buildMakerUserMessage('read it', undefined, payload.serializedFiles)).toEqual({
      type: 'user',
      content: [
        { type: 'text', text: 'read it' },
        { type: 'file', path: pdfPath, mimeType: 'application/pdf', originalName: 'doc.pdf' },
      ],
    });
  });

  it('keeps GIF previewable but sends it as a file path so the agent can inspect all frames', () => {
    const gifPath = join('repo', 'clip.gif');
    const gif = attachment({
      name: 'clip.gif',
      path: gifPath,
      ext: '.gif',
      category: 'image',
      mimeType: 'image/gif',
      url: 'xdt-image://session/clip.gif',
      originalName: 'clip.gif',
    });

    const payload = buildUserMessageAttachmentPayload([gif]);

    expect(payload.imageAttachments).toEqual([
      {
        url: 'xdt-image://session/clip.gif',
        mimeType: 'image/gif',
        originalName: 'clip.gif',
      },
    ]);
    expect(payload.persistImageRefs).toEqual(payload.imageAttachments);
    expect(buildMakerUserMessage('inspect gif', undefined, payload.serializedFiles)).toEqual({
      type: 'user',
      content: [
        { type: 'text', text: 'inspect gif' },
        {
          type: 'file',
          path: 'xdt-image://session/clip.gif',
          mimeType: 'image/gif',
          originalName: 'clip.gif',
          originalPath: gifPath,
        },
      ],
    });
  });

  it('passes generic media files by path for SDK send', () => {
    const videoPath = join('repo', 'recording.mp4');
    const video = attachment({
      name: 'recording.mp4',
      path: videoPath,
      ext: '.mp4',
      category: 'file',
      mimeType: 'video/mp4',
    });

    const payload = buildUserMessageAttachmentPayload([video]);

    expect(payload.fileAttachments).toEqual([{ name: 'recording.mp4', path: videoPath }]);
    expect(payload.persistFileRefs).toEqual([{ name: 'recording.mp4', path: videoPath }]);
    expect(buildMakerUserMessage('summarize video', undefined, payload.serializedFiles)).toEqual({
      type: 'user',
      content: [
        { type: 'text', text: 'summarize video' },
        {
          type: 'file',
          path: videoPath,
          mimeType: 'video/mp4',
          originalName: 'recording.mp4',
        },
      ],
    });
  });

  it('drops clipboard placeholders that have no real source before SDK send', () => {
    const file: SerializedAttachedFile = {
      id: 'att-empty',
      name: 'empty.txt',
      path: 'clipboard://missing',
      ext: '.txt',
      size: 1,
      category: 'text',
      mimeType: 'text/plain',
    };

    expect(buildMakerUserContentBlocks('', undefined, [file])).toEqual([]);
  });
});
