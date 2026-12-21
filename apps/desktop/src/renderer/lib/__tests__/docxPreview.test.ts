// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';

import {
  DOCX_PREVIEW_LIMIT,
  isDocxPreviewSupported,
  parseDocxDocument,
  sanitizeDocxHtml,
} from '../docxPreview';

type ReadBytesStub = (params: {
  filePath: string;
  maxSize?: number;
}) => Promise<{ bytes: Uint8Array; size: number }>;

function stubReadFileBytes(stub: ReadBytesStub): void {
  vi.stubGlobal('window', { electronAPI: { readFileBytes: stub } });
}

async function buildDocx(xmlEscapedText: string): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '</Types>',
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>',
  );
  zip.file(
    'word/_rels/document.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>',
  );
  zip.file(
    'word/styles.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>',
  );
  zip.file(
    'word/document.xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:body><w:p><w:r><w:t>' +
      xmlEscapedText +
      '</w:t></w:r></w:p></w:body>' +
      '</w:document>',
  );
  const arrayBuffer = await zip.generateAsync({ type: 'arraybuffer' });
  return new Uint8Array(arrayBuffer);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sanitizeDocxHtml', () => {
  it('keeps document layout and embedded raster images without active content', () => {
    const html = sanitizeDocxHtml(
      '<h1>Title</h1><table><tr><td colspan="2">Value</td></tr></table>' +
        '<img src="data:image/png;base64,aGVsbG8=" alt="embedded">' +
        '<a href="javascript:alert(1)">Link text</a><script>alert(1)</script>' +
        '<img src="https://tracker.example/image" onerror="alert(1)">' +
        '<img src="xdt-file:///private/file.png">' +
        '<img src="data:image/svg+xml;base64,PHN2Zz4=">' +
        '<svg onload="alert(1)"></svg><iframe src="https://example.com"></iframe>',
    );
    const root = document.createElement('div');
    root.innerHTML = html;
    expect(root.querySelector('h1')?.textContent).toBe('Title');
    expect(root.querySelector('td')?.getAttribute('colspan')).toBe('2');
    expect(root.querySelectorAll('img')).toHaveLength(1);
    expect(root.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,aGVsbG8=');
    expect(root.textContent).toContain('Link text');
    expect(root.querySelector('a, script, svg, iframe, [onerror], [onload]')).toBeNull();
  });
});

describe('isDocxPreviewSupported', () => {
  it('routes by extension, case-insensitive, across path separators', () => {
    expect(isDocxPreviewSupported('/tmp/report.docx')).toBe(true);
    expect(isDocxPreviewSupported('C:\\docs\\表.DOCX')).toBe(true);
    expect(isDocxPreviewSupported('/tmp/data.xlsx')).toBe(false);
    expect(isDocxPreviewSupported('/tmp/legacy.doc')).toBe(false);
    expect(isDocxPreviewSupported('/tmp/deck.pptx')).toBe(false);
    expect(isDocxPreviewSupported('/tmp/notes.txt')).toBe(false);
    expect(isDocxPreviewSupported('/tmp/noext')).toBe(false);
    expect(isDocxPreviewSupported('/tmp/.docx')).toBe(false);
  });
});

describe('parseDocxDocument', () => {
  it('rejects prefixed DOCX rather than allowing tolerant ZIP parsing to bypass expansion checks', async () => {
    const zip = await buildDocx('Must not reach the unchecked parser');
    const bytes = new Uint8Array(zip.length + 1);
    bytes.set(zip, 1);
    stubReadFileBytes(async () => ({ bytes, size: bytes.length }));
    await expect(parseDocxDocument('/tmp/prefixed.docx')).rejects.toThrow('Invalid DOCX archive');
  });

  it('rejects a compressed archive exceeding the actual expansion budget', async () => {
    const zip = new JSZip();
    zip.file('word/document.xml', 'x'.repeat(20 * 1024 * 1024 + 1));
    const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    view.setUint32(22, 1, true);
    for (let offset = 0; offset + 46 <= bytes.length; offset++) {
      if (view.getUint32(offset, true) === 0x02014b50) view.setUint32(offset + 24, 1, true);
    }
    stubReadFileBytes(async () => ({ bytes, size: bytes.length }));
    await expect(parseDocxDocument('/tmp/bomb.docx')).rejects.toThrow('exceeds preview capacity');
  });

  it('passes the preview size cap to readFileBytes', async () => {
    const seen: Array<number | undefined> = [];
    const bytes = await buildDocx('Cap');
    stubReadFileBytes(async (params) => {
      seen.push(params.maxSize);
      return { bytes, size: bytes.byteLength };
    });
    await parseDocxDocument('/tmp/a.docx');
    expect(seen[0]).toBe(DOCX_PREVIEW_LIMIT);
  });

  it('parses docx via mammoth and keeps text escaped', async () => {
    const bytes = await buildDocx('Hello &lt;b&gt;Docx&lt;/b&gt;');
    stubReadFileBytes(async () => ({ bytes, size: bytes.byteLength }));
    const doc = await parseDocxDocument('/tmp/报告.docx');
    expect(doc.html).toContain('Hello');
    expect(doc.html).toContain('&lt;b&gt;Docx&lt;/b&gt;');
    expect(doc.html).not.toContain('<b>Docx</b>');
  });
});
