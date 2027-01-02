import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createCindyDocsMcpServer } from '../cindy_docsMcpServer.js';
import * as sheetRuntime from '../cindy-docs/readSheetRuntimeDeps.js';
import type { DocsMcpSessionCtx, WriteDocsOutputFn } from '../cindy-docs/types.js';

let workdir: string;

beforeEach(async () => {
  workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-docs-validation-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(workdir, { recursive: true, force: true });
});

const testWriter: WriteDocsOutputFn = async ({ path: outputPath, data, overwrite }) => {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, data, { flag: overwrite ? 'w' : 'wx' });
};

async function callReadSheet(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const sessionCtx: DocsMcpSessionCtx = {
    agentKind: 'claude-code',
    workingDir: workdir,
    sessionId: 'sess-1',
  };
  const server = createCindyDocsMcpServer({ writeDocsOutput: testWriter }, sessionCtx);
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'docs-validation-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  try {
    const result = await client.callTool({ name: 'read_sheet', arguments: args });
    const content = (result as { content: Array<{ text: string }> }).content;
    return JSON.parse(content[0]!.text) as Record<string, unknown>;
  } finally {
    await client.close();
  }
}

it('读取带下拉校验的单元格时跳过校验解析器', async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Sheet');
  sheet.getCell('B2').value = 'yes';
  sheet.getCell('B2').dataValidation = { type: 'list', formulae: ['"yes,no"'] };
  await workbook.xlsx.writeFile(path.join(workdir, 'validation.xlsx'));

  const runtime: { readonly READ_SHEET_RUNTIME_PACKAGES: readonly string[] } = sheetRuntime;
  const parser = fileURLToPath(new URL('./fixtures/exceljsWithoutValidationParser.cjs', import.meta.url));
  vi.spyOn(runtime, 'READ_SHEET_RUNTIME_PACKAGES', 'get').mockReturnValue(['jszip', parser]);
  const result = await callReadSheet({
    path: 'validation.xlsx',
    startRow: 2,
    startColumn: 2,
    maxRows: 1,
    maxColumns: 1,
  });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, rows: [['yes']] });
});
