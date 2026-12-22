import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const chatInput = readFileSync(
  resolve(__dirname, '..', 'components', 'new-chat', 'ComposerAttachments.tsx'),
  'utf8',
).replace(/\r\n/g, '\n');

function thumbnailItemBlock(): string {
  const startIdx = chatInput.indexOf('function ThumbnailItem');
  expect(startIdx).toBeGreaterThan(-1);
  return chatInput.slice(startIdx);
}

function fileCardBlock(): string {
  const block = thumbnailItemBlock();
  const cardStart = block.indexOf('items-center gap-2 rounded-xl px-2');
  expect(cardStart).toBeGreaterThan(-1);
  const cardEnd = block.indexOf('</button>', cardStart);
  expect(cardEnd).toBeGreaterThan(cardStart);
  return block.slice(cardStart, cardEnd);
}

describe('Attachment thumbnail — non-image file card (attachment-file-card)', () => {
  it('文件卡直接渲染文件名,不再只印扩展名', () => {
    const card = fileCardBlock();
    expect(card).toContain('{file.name}');
    expect(card).toContain('<AttachmentTypeThumb file={file} onByteSize={setLiveByteSize} />');
    expect(chatInput).toMatch(
      /import\s+\{\s*AttachmentTypeThumb\s*\}\s+from\s+'\.\/AttachmentTypeThumb'/,
    );
  });

  it('副行给出「类型 · 大小」,大小复用 TextLightbox 的 formatBytes', () => {
    const block = thumbnailItemBlock();
    expect(block).toContain('{metaLine}');
    expect(block).toMatch(/const metaLine = \[[\s\S]*formatBytes\(shownSize\)[\s\S]*\]/);
    expect(block).toMatch(/hasSize \? formatBytes\(shownSize\) : null/);
    expect(block).toMatch(/liveByteSize !== null \? shownSize >= 0 : shownSize > 0/);
    expect(block).toMatch(/const shownSize = liveByteSize \?\? file\.size/);
    expect(chatInput).toMatch(
      /import\s+\{\s*formatBytes\s*\}\s+from\s+'@\/components\/chat\/formatBytes'/,
    );
  });

  it('文件卡颜色全部走语义 token,不含硬编码色值', () => {
    const card = fileCardBlock();
    expect(card).not.toContain('text-white');
    expect(card).not.toMatch(/:\s*'#[0-9a-fA-F]{3,8}'/);
    expect(card).not.toMatch(/-\[#[0-9a-fA-F]{3,8}\]/);
    expect(card).toContain("backgroundColor: 'var(--surface-chip)'");
    expect(card).toContain("backgroundColor: 'var(--surface-elevated)'");
    expect(card).toContain("color: 'var(--text-primary)'");
    expect(card).toContain("color: 'var(--text-secondary)'");
  });

  it('图片附件仍是 56×56 方块,文件卡按内容自适应且不超过 220px', () => {
    const block = thumbnailItemBlock();
    expect(block).toMatch(
      /style=\{isImageThumb \? \{ width: 56, height: 56 \} : \{ height: 56, maxWidth: 220 \}\}/,
    );
    expect(block).toMatch(
      /const isImageThumb = file\.category === 'image' && Boolean\(file\.url \|\| file\.base64\)/,
    );
  });
});
