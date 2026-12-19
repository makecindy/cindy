import { describe, expect, it } from 'vitest';

import { composerDocumentProjectedText, mentionComposerNode, textComposerDocument } from '@/session/composerDocument';
import { chatFileChipInsertion, chatFileChipMenuRows, chatFileChipMenuTitle } from '@/session/chatFileChipMenuModel';
import type { ChatFilePathTarget } from '@/session/chatFilePathContext';

const file: ChatFilePathTarget = { kind: 'file', relPath: 'src/App.tsx', absPath: '/w/src/App.tsx', line: 42 };
const dir: ChatFilePathTarget = { kind: 'directory', relPath: 'src/components', absPath: '/w/src/components' };
const outsideFile: ChatFilePathTarget = { kind: 'file', relPath: null, absPath: '/tmp/cindy-web-hero.png' };

describe('chatFileChipMenuModel', () => {
  it.each([
    [file, 'file', 'src/App.tsx'],
    [dir, 'dir', 'src/components'],
    [outsideFile, 'file', outsideFile.absPath],
    [{ ...file, scope: { sessionId: 'child', workdir: '/w' } }, 'file', file.absPath],
  ] as const)('inserts into the active edit without selecting the stored draft: %s', (target, type, relPath) => {
    const quote = { type: 'quote' as const, quote: { text: 'keep' } };
    const edit = { version: 1 as const, nodes: [quote, ...textComposerDocument('edited').nodes] };
    expect(chatFileChipInsertion(target, null)).toEqual({ kind: 'draft', relPath, type });
    const result = chatFileChipInsertion(target, edit);
    if (result?.kind !== 'edit') throw new Error('selected the stored draft instead of the edit');
    expect(result.document.nodes).toEqual([
      quote, { type: 'text', text: 'edited ' }, mentionComposerNode({ type, relPath }), { type: 'text', text: ' ' },
    ]);
    expect(chatFileChipInsertion(target, result.document)).toBeNull();
    expect(edit.nodes).toEqual([quote, { type: 'text', text: 'edited' }]);
  });

  it('does not confuse a longer path with a duplicate or add a space after a newline', () => {
    const result = chatFileChipInsertion(file, textComposerDocument('@src/App.tsx.bak\n'));
    expect(result?.kind === 'edit' && composerDocumentProjectedText(result.document)).toBe('@src/App.tsx.bak\n@src/App.tsx ');
  });

  it('标题取 basename', () => {
    expect(chatFileChipMenuTitle(file)).toBe('App.tsx');
    expect(chatFileChipMenuTitle(dir)).toBe('components');
    expect(chatFileChipMenuTitle({ kind: 'file', relPath: 'a.md', absPath: '/w/a.md' })).toBe('a.md');
  });

  it('workdir 外文件标题取 absPath basename(含 Windows 反斜杠形态)', () => {
    expect(chatFileChipMenuTitle(outsideFile)).toBe('cindy-web-hero.png');
    expect(chatFileChipMenuTitle({ kind: 'file', relPath: null, absPath: 'C:\\tmp\\shot.png' })).toBe('shot.png');
  });

  it('文件动作集:预览 / 文件浏览器查看 / 发送 / 复制 / 分享', () => {
    expect(chatFileChipMenuRows(file, 'ios').map((r) => r.key)).toEqual([
      'open',
      'revealInBrowser',
      'sendToSession',
      'copyPath',
      'share',
    ]);
  });

  it('目录动作集:无预览/分享,打开即文件浏览器', () => {
    expect(chatFileChipMenuRows(dir, 'ios').map((r) => r.key)).toEqual([
      'open',
      'sendToSession',
      'copyPath',
    ]);
  });

  it('workdir 外文件动作集:无「在文件浏览器中查看」(定位不到外部路径)', () => {
    expect(chatFileChipMenuRows(outsideFile, 'ios').map((r) => r.key)).toEqual([
      'open',
      'sendToSession',
      'copyPath',
      'share',
    ]);
  });

  it('Android 的 PDF 提供应用内预览和分享', () => {
    const pdf: ChatFilePathTarget = { kind: 'file', relPath: 'documents/报告.PDF', absPath: '/w/documents/报告.PDF' };
    expect(chatFileChipMenuRows(pdf, 'android').map((r) => r.key)).toEqual([
      'open',
      'revealInBrowser',
      'sendToSession',
      'copyPath',
      'share',
    ]);
    expect(chatFileChipMenuRows(pdf, 'ios')[0]?.key).toBe('open');
    expect(chatFileChipMenuRows(file, 'android')[0]?.key).toBe('open');
  });
});
