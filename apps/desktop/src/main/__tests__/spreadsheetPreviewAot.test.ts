import ExcelJS from 'exceljs';
import { expect, it } from 'vitest';
import { spawnTypeScriptHelper } from '../../test/aotHelperChild';
import type { SpreadsheetPreviewProcessRequest, SpreadsheetPreviewProcessResponse } from '../spreadsheetPreviewProcessProtocol';

function nextMessage(child: ReturnType<typeof spawnTypeScriptHelper>): Promise<unknown> {
  return new Promise(resolve => child.once('message', resolve));
}

async function workbookBytes(): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('一月');
  sheet.getCell('A1').value = '你好';
  sheet.getCell('B2').value = 42;
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}

it('parses workbook previews and reports archive errors over the stdio JSONL protocol', async () => {
  const child = spawnTypeScriptHelper('src/main/spreadsheetPreviewUtilityProcess.ts');
  try {
    const archive = await workbookBytes();
    const previewResponse = nextMessage(child);
    child.postMessage({
      id: 7,
      archive,
      sheetIndex: 0,
      maxRows: 10,
      maxColumns: 10,
    } satisfies SpreadsheetPreviewProcessRequest);
    const preview = await previewResponse as SpreadsheetPreviewProcessResponse;
    expect(preview.id).toBe(7);
    expect(preview.data?.sheetNames).toEqual(['一月']);
    expect(preview.data?.rows[0]?.[0]).toBe('你好');
    expect(preview.data?.rows[1]?.[1]).toBe('42');

    const errorResponse = nextMessage(child);
    child.postMessage({
      id: 8,
      archive: new Uint8Array(Buffer.from('not-a-zip-archive')),
      sheetIndex: 0,
      maxRows: 10,
      maxColumns: 10,
    } satisfies SpreadsheetPreviewProcessRequest);
    expect(await errorResponse).toMatchObject({ id: 8, error: { code: 'INVALID_ARCHIVE' } });
  } finally {
    child.kill();
    await child.closed;
  }
});
