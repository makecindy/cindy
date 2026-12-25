import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { _testHooks } from '../cindy-docs/read_sheet.js';
import { createCindyDocsMcpServer } from '../cindy_docsMcpServer.js';

const LINK = 'https://example.com/orders/1';
let workdir: string;

beforeEach(async () => {
  workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-docs-links-'));
});

afterEach(async () => {
  _testHooks.terminateActiveWorker();
  await fs.rm(workdir, { recursive: true, force: true });
});

async function writeLinkedWorkbook(file: string): Promise<void> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('订单');
  sheet.getCell('A1').value = { text: '订单 1', hyperlink: LINK };
  sheet.getCell('B1').value = 10086;
  sheet.getCell('C1').value = { formula: 'B1*2', result: 20172 };
  sheet.getCell('D1').value = new Date('2026-12-24T00:00:00.000Z');
  sheet.getCell('D1').numFmt = 'yyyy-mm-dd';
  sheet.getCell('E1').value = { richText: [{ text: '加粗', font: { bold: true } }, { text: '说明' }] };
  sheet.getCell('F1').value = false;
  sheet.getCell('G1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF0000' } };
  const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer());
  const entry = 'xl/worksheets/sheet1.xml';
  const xml = await zip.file(entry)!.async('string');
  const original = xml.match(/<hyperlink ref="A1"[^>]*\/>/)![0];
  const links = ['A1', 'B1', 'C1', 'D1', 'E1', 'F1', 'G1'].map((ref) => original.replace('"A1"', `"${ref}"`));
  zip.file(entry, xml.replace(original, links.join('')));
  await fs.writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
}

it('带超链接的单元格返回显示的值,没有内容时才返回链接地址', async () => {
  await writeLinkedWorkbook(path.join(workdir, 'orders.xlsx'));
  const server = createCindyDocsMcpServer(
    { writeDocsOutput: async () => undefined },
    { agentKind: 'claude-code', workingDir: workdir, sessionId: 'sess-1' },
  );
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'docs-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);

  const result = await client.callTool({ name: 'read_sheet', arguments: { path: 'orders.xlsx' } });
  const { text } = (result.content as Array<{ text: string }>)[0]!;

  expect(JSON.parse(text)).toMatchObject({
    ok: true,
    rows: [['订单 1', 10086, 20172, '2026-12-24T00:00:00.000Z', '加粗说明', false, LINK]],
  });
  await client.close();
});
