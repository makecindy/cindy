// @vitest-environment jsdom
import { Editor, type JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MentionChipNode } from '@/components/new-chat/MentionChipNode';
import {
  statPastedPath,
  upgradePastedPathsToChips,
  type PathStatKind,
  type PendingPathRange,
} from '@/components/new-chat/pathPaste';

const WORKDIR = '/Users/alice/Code/Tools/xdt-maker';

const editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

function makeEditor(text: string): Editor {
  const content: JSONContent = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: text.length > 0 ? [{ type: 'text', text }] : [] },
    ],
  };
  const editor = new Editor({ extensions: [Document, Paragraph, Text, MentionChipNode], content });
  editors.push(editor);
  return editor;
}

function rangeFor(text: string, sub: string): PendingPathRange {
  const idx = text.indexOf(sub);
  if (idx < 0) throw new Error(`sub not found: ${sub}`);
  return { absPath: sub, from: 1 + idx, to: 1 + idx + sub.length };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function inlineOf(editor: Editor): Array<{ type?: string; text?: string; attrs?: unknown }> {
  return (editor.getJSON().content?.[0]?.content ?? []) as Array<{
    type?: string;
    text?: string;
    attrs?: unknown;
  }>;
}

describe('upgradePastedPathsToChips', () => {
  it('replaces the recorded range in place with an @file chip', async () => {
    const abs = `${WORKDIR}/apps/desktop/src/main.ts`;
    const doc = `报错在 ${abs} 一行`;
    const editor = makeEditor(doc);
    upgradePastedPathsToChips(
      editor, [rangeFor(doc, abs)], WORKDIR, {}, async () => 'file' as PathStatKind,
    );
    await flush();
    expect(inlineOf(editor)).toEqual([
      { type: 'text', text: '报错在 ' },
      {
        type: 'mentionChip',
        attrs: {
          kind: 'file',
          label: 'main.ts',
          path: 'apps/desktop/src/main.ts',
          titled: false,
        },
      },
      { type: 'text', text: ' 一行' },
    ]);
  });

  it('uses a dir chip when stat reports a directory', async () => {
    const abs = `${WORKDIR}/apps/desktop`;
    const editor = makeEditor(abs);
    upgradePastedPathsToChips(
      editor, [rangeFor(abs, abs)], WORKDIR, {}, async () => 'dir' as PathStatKind,
    );
    await flush();
    const inline = inlineOf(editor);
    expect(inline).toHaveLength(1);
    expect(inline[0]).toMatchObject({
      type: 'mentionChip',
      attrs: { kind: 'dir', label: 'desktop', path: 'apps/desktop' },
    });
  });

  it('keeps plain text when the path is missing', async () => {
    const abs = `${WORKDIR}/gone.ts`;
    const editor = makeEditor(abs);
    upgradePastedPathsToChips(
      editor, [rangeFor(abs, abs)], WORKDIR, {}, async () => 'missing' as PathStatKind,
    );
    await flush();
    expect(inlineOf(editor)).toEqual([{ type: 'text', text: abs }]);
  });

  it('gives up when the user edited the range before stat resolved', async () => {
    const abs = `${WORKDIR}/src/index.ts`;
    const editor = makeEditor(abs);
    let resolveStat: (kind: PathStatKind) => void = () => {};
    const statPromise = new Promise<PathStatKind>((resolve) => {
      resolveStat = resolve;
    });
    upgradePastedPathsToChips(editor, [rangeFor(abs, abs)], WORKDIR, {}, () => statPromise);
    editor.commands.setContent(`${WORKDIR}/src/index-renamed.ts`);
    resolveStat('file');
    await flush();
    expect(inlineOf(editor)).toEqual([
      { type: 'text', text: `${WORKDIR}/src/index-renamed.ts` },
    ]);
  });

  it('does not touch identical text outside the recorded range (review P1)', async () => {
    const abs = `${WORKDIR}/a.ts`;
    const doc = `${abs} 与手敲的 ${abs}`;
    const editor = makeEditor(doc);
    upgradePastedPathsToChips(
      editor, [{ absPath: abs, from: 1, to: 1 + abs.length }], WORKDIR, {},
      async () => 'file' as PathStatKind,
    );
    await flush();
    const inline = inlineOf(editor);
    expect(inline[0]).toMatchObject({ type: 'mentionChip' });
    expect(inline[inline.length - 1]).toEqual({ type: 'text', text: ` 与手敲的 ${abs}` });
  });

  it('upgrades prefix-sibling paths independently without corruption (review P1)', async () => {
    const short = `${WORKDIR}/a.ts`;
    const long = `${WORKDIR}/a.ts.bak`;
    const doc = `见 ${short} 和 ${long}`;
    const editor = makeEditor(doc);
    upgradePastedPathsToChips(
      editor,
      [rangeFor(doc, short), { absPath: long, from: 1 + doc.indexOf(long), to: 1 + doc.indexOf(long) + long.length }],
      WORKDIR,
      {},
      async () => 'file' as PathStatKind,
    );
    await flush();
    const inline = inlineOf(editor);
    const chips = inline.filter((n) => n.type === 'mentionChip');
    expect(chips).toHaveLength(2);
    expect(chips[0]).toMatchObject({ attrs: { path: 'a.ts' } });
    expect(chips[1]).toMatchObject({ attrs: { path: 'a.ts.bak' } });
    expect(inline.some((n) => n.type === 'text' && n.text === '.bak')).toBe(false);
  });

  it('maps later ranges through earlier replacements (multiple ranges settle in order)', async () => {
    const abs = `${WORKDIR}/a.ts`;
    const doc = `${abs} 与 ${abs}`;
    const editor = makeEditor(doc);
    const second = 1 + doc.lastIndexOf(abs);
    upgradePastedPathsToChips(
      editor,
      [
        { absPath: abs, from: 1, to: 1 + abs.length },
        { absPath: abs, from: second, to: second + abs.length },
      ],
      WORKDIR,
      {},
      async () => 'file' as PathStatKind,
    );
    await flush();
    const chips = inlineOf(editor).filter((n) => n.type === 'mentionChip');
    expect(chips).toHaveLength(2);
  });
});

describe('attached SSH paste', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('never asks for access on paste, including a saved project root', async () => {
    const root = '/saved';
    const statRemotePath = vi.fn().mockRejectedValue(new Error('no selection'));
    vi.stubGlobal('electronAPI', { hostClientMode: true, remoteSsh: { statRemotePath } });
    expect(await statPastedPath(root, { remoteHostId: 'audit' })).toBe('missing');
    expect(statRemotePath.mock.calls).toEqual([['audit', root]]);
  });
});
