import JSZip from 'jszip';
import { describe, expect, it, vi } from 'vitest';

import { isIpcError } from '../../shared/ipc-errors';
import type { FileHandleLike, FileIdentityStat } from '../fileReadBytes';
import { parseDocxBuffer, readDocxPreview, type ReadDocxPreviewDeps } from '../docxPreview';

const ABS = '/workspace/report.docx';

async function buildZip(files: Record<string, string | Uint8Array>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return Buffer.from(await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' }));
}

function xmlEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function buildSampleDocx(): Promise<Buffer> {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Project Report</w:t></w:r></w:p>
    <w:p><w:r><w:t>Summary &amp; next steps</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>First item</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>Nested bullet</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>Region</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Amount</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>East</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>48000</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
    <w:p><w:r><w:t>Thanks</w:t></w:r></w:p>
  </w:body>
</w:document>`;
  const numberingXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>
  <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`;
  return buildZip({
    '[Content_Types].xml': '<Types/>',
    'word/document.xml': documentXml,
    'word/numbering.xml': numberingXml,
  });
}

function fakeStat(size: number, isFile = true): FileIdentityStat {
  return {
    dev: 1n,
    ino: 42n,
    size: BigInt(size),
    isFile: () => isFile,
  };
}

function makeDeps(
  bytes: Buffer,
  overrides: Partial<ReadDocxPreviewDeps> = {},
): ReadDocxPreviewDeps {
  const st = fakeStat(bytes.byteLength);
  const handle: FileHandleLike = {
    stat: async () => st,
    read: async (buf, offset, length, position) => {
      const slice = bytes.subarray(position, position + length);
      slice.copy(buf, offset);
      return { bytesRead: slice.length };
    },
    close: async () => undefined,
  };
  return {
    isPathAllowed: () => true,
    realpath: async (p) => p,
    stat: async () => st,
    open: async () => handle,
    ...overrides,
  };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'OK';
  } catch (err) {
    if (isIpcError(err)) return err.code;
    return `NON_IPC:${String(err)}`;
  }
}

function patchZipEntryName(archive: Buffer, from: string, to: string): Buffer {
  expect(from.length).toBe(to.length);
  const fromBytes = Buffer.from(from, 'utf8');
  const toBytes = Buffer.from(to, 'utf8');
  const patched = Buffer.from(archive);
  let index = 0;
  while (index < patched.length) {
    const found = patched.indexOf(fromBytes, index);
    if (found < 0) break;
    toBytes.copy(patched, found);
    index = found + toBytes.length;
  }
  expect(patched.indexOf(fromBytes)).toBe(-1);
  return patched;
}

describe('readDocxPreview', () => {
  it('extracts headings, paragraphs, lists, and tables from a docx archive', async () => {
    const buffer = await buildSampleDocx();
    const data = await readDocxPreview({ filePath: ABS }, makeDeps(buffer));
    expect(data).toEqual({
      blocks: [
        { kind: 'heading', level: 1, text: 'Project Report' },
        { kind: 'paragraph', text: 'Summary & next steps' },
        { kind: 'listItem', ordered: true, level: 0, text: 'First item' },
        { kind: 'listItem', ordered: false, level: 1, text: 'Nested bullet' },
        {
          kind: 'table',
          rows: [
            ['Region', 'Amount'],
            ['East', '48000'],
          ],
        },
        { kind: 'paragraph', text: 'Thanks' },
      ],
      truncated: false,
    });
  });

  it('ignores embedded objects, deleted text, field codes, and text boxes while keeping run order', async () => {
    const documentXml = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
  <w:body>
    <w:p>
      <w:r><w:t xml:space="preserve">Hello </w:t></w:r>
      <w:del><w:r><w:delText>removed</w:delText></w:r></w:del>
      <w:r><w:instrText>HYPERLINK "https://example.invalid"</w:instrText></w:r>
      <w:r><w:t>${xmlEscape('world')}</w:t></w:r>
      <w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>textbox</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r>
    </w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Section</w:t></w:r></w:p>
    <w:p><w:pPr><w:outlineLvl w:val="2"/></w:pPr><w:r><w:t>Subsection</w:t></w:r></w:p>
  </w:body>
</w:document>`;
    const buffer = await buildZip({ 'word/document.xml': documentXml });
    const data = await parseDocxBuffer(buffer);
    expect(data.blocks).toEqual([
      { kind: 'paragraph', text: 'Hello world' },
      { kind: 'heading', level: 2, text: 'Section' },
      { kind: 'heading', level: 3, text: 'Subsection' },
    ]);
    expect(data.truncated).toBe(false);
  });

  it('rejects invalid params, disallowed paths, and oversized files without parsing', async () => {
    const valid = await buildSampleDocx();
    expect(await codeOf(readDocxPreview(null, makeDeps(valid)))).toBe('INVALID_PARAMS');
    expect(
      await codeOf(readDocxPreview({ filePath: 'relative.docx' }, makeDeps(valid))),
    ).toBe('INVALID_PARAMS');
    expect(
      await codeOf(
        readDocxPreview({ filePath: ABS }, makeDeps(valid, { isPathAllowed: () => false })),
      ),
    ).toBe('PERMISSION_DENIED');
    const largeStat = fakeStat(30 * 1024 * 1024 + 1);
    const oversized = await codeOf(
      readDocxPreview(
        { filePath: ABS },
        makeDeps(valid, {
          stat: async () => largeStat,
          open: async () => ({
            stat: async () => largeStat,
            read: async () => ({ bytesRead: 0 }),
            close: async () => undefined,
          }),
        }),
      ),
    );
    expect(oversized).toBe('PRECONDITION_FAILED');
  });

  it('returns controlled errors for non-zip, corrupt, incomplete, and path-traversal archives', async () => {
    expect(
      await codeOf(readDocxPreview({ filePath: ABS }, makeDeps(Buffer.from('not-a-zip')))),
    ).toBe('INVALID_PARAMS');

    const corruptZip = Buffer.from(await buildZip({ 'word/document.xml': '<w:document><w:body>' }));
    corruptZip[corruptZip.length - 30] ^= 0xff;
    expect(await codeOf(parseDocxBuffer(corruptZip))).toBe('INVALID_PARAMS');

    const missingDocument = await buildZip({ 'word/styles.xml': '<w:styles/>' });
    expect(await codeOf(parseDocxBuffer(missingDocument))).toBe('INVALID_PARAMS');

    const missingBody = await buildZip({ 'word/document.xml': '<w:document><w:p/></w:document>' });
    expect(await codeOf(parseDocxBuffer(missingBody))).toBe('INVALID_PARAMS');

    const traversal = await buildZip({
      'word/document.xml': '<w:document><w:body/></w:document>',
      'xx/evil.txt': 'payload',
    });
    expect(await codeOf(parseDocxBuffer(patchZipEntryName(traversal, 'xx/evil.txt', '../evil.txt')))).toBe(
      'INVALID_PARAMS',
    );
  });

  it('rejects archives with abnormal compression ratios or too many entries', async () => {
    const ratioBomb = await buildZip({
      'word/document.xml': '<w:document><w:body/></w:document>',
      'word/media/pad.bin': 'A'.repeat(2 * 1024 * 1024),
    });
    expect(await codeOf(parseDocxBuffer(ratioBomb))).toBe('PRECONDITION_FAILED');

    const files: Record<string, string> = {
      'word/document.xml': '<w:document><w:body/></w:document>',
    };
    for (let i = 0; i < 4097; i += 1) files[`word/media/${i}.txt`] = '';
    const tooManyEntries = await buildZip(files);
    expect(await codeOf(parseDocxBuffer(tooManyEntries))).toBe('PRECONDITION_FAILED');
  });

  it('truncates large document output at bounded block text limits', async () => {
    let seed = 0x12345678;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const nextChar = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return alphabet[seed % alphabet.length];
    };
    const paragraphs = Array.from({ length: 40 }, (_, index) => {
      let text = '';
      for (let i = 0; i < 20_000; i += 1) text += nextChar();
      return `<w:p><w:r><w:t>${index}:${text}</w:t></w:r></w:p>`;
    }).join('');
    const buffer = await buildZip({
      'word/document.xml': `<w:document><w:body>${paragraphs}</w:body></w:document>`,
    });
    const data = await parseDocxBuffer(buffer);
    expect(data.truncated).toBe(true);
    expect(data.blocks.length).toBeLessThan(40);
    const totalChars = data.blocks.reduce((sum, block) => {
      if (block.kind === 'table') return sum;
      return sum + block.text.length;
    }, 0);
    expect(totalChars).toBeLessThanOrEqual(500_000);
  });

  it('times out a pending parser instead of hanging the read', async () => {
    const buffer = await buildSampleDocx();
    vi.useFakeTimers();
    try {
      const pending = readDocxPreview(
        { filePath: ABS },
        makeDeps(buffer, {
          parseDocx: () => new Promise(() => undefined),
          timeoutMs: 500,
        }),
      );
      const outcome = codeOf(pending);
      await vi.advanceTimersByTimeAsync(500);
      expect(await outcome).toBe('PRECONDITION_FAILED');
    } finally {
      vi.useRealTimers();
    }
  });
});
