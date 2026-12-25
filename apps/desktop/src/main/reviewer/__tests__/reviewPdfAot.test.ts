import { expect, it } from 'vitest';
import { spawnTypeScriptHelper } from '../../../test/aotHelperChild';
import type { ReviewPdfUtilityResponse } from '../reviewPdfProcessProtocol';

function nextMessage(child: ReturnType<typeof spawnTypeScriptHelper>): Promise<unknown> {
  return new Promise(resolve => child.once('message', resolve));
}

function buildPdf(text: string): Uint8Array {
  const stream = `BT /F1 24 Tf 72 760 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>`,
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets[index] = out.length;
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}

it('extracts PDF text and reports parse failures over the stdio JSONL protocol', async () => {
  const child = spawnTypeScriptHelper('src/main/reviewer/reviewPdfUtilityProcess.ts');
  try {
    const response = nextMessage(child);
    child.postMessage({
      kind: 'extract',
      id: 'pdf-1',
      data: buildPdf('Hello AOT PDF'),
      maxInputBytes: 16_384,
      maxChars: 2_000,
      maxPages: 4,
    });
    const result = await response as ReviewPdfUtilityResponse;
    expect(result).toMatchObject({
      kind: 'result',
      id: 'pdf-1',
      ok: true,
      result: { pagesInspected: 1, numPages: 1, clipped: false },
    });
    expect((result as { result: { sections: string[] } }).result.sections.join('\n')).toContain('Hello AOT PDF');
  } finally {
    child.kill();
    await child.closed;
  }
  const brokenChild = spawnTypeScriptHelper('src/main/reviewer/reviewPdfUtilityProcess.ts');
  try {
    const response = nextMessage(brokenChild);
    brokenChild.postMessage({
      kind: 'extract',
      id: 'pdf-2',
      data: new Uint8Array([1, 2, 3, 4]),
      maxInputBytes: 16_384,
      maxChars: 2_000,
      maxPages: 4,
    });
    expect(await response).toMatchObject({ kind: 'result', id: 'pdf-2', ok: false });
  } finally {
    brokenChild.kill();
    await brokenChild.closed;
  }
});
