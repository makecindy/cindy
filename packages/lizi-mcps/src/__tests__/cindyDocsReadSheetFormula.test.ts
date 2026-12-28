import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import ExcelJS from 'exceljs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCindyDocsMcpServer } from '../cindy_docsMcpServer.js';
import type { DocsMcpDeps, DocsMcpSessionCtx } from '../cindy-docs/types.js';

let workdir: string;

beforeEach(async () => {
  workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-docs-read-sheet-'));
});

afterEach(async () => {
  await fs.rm(workdir, { recursive: true, force: true });
});

function sessionCtx(): DocsMcpSessionCtx {
  return { agentKind: 'claude-code', workingDir: workdir, sessionId: 'sess-1' };
}

async function connect(deps: DocsMcpDeps = {}): Promise<Client> {
  const server = createCindyDocsMcpServer(deps, sessionCtx());
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'docs-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  return client;
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args });
  const content = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

describe('read_sheet 公式缓存值', () => {
  it('缓存结果为 0 或 FALSE 的公式格返回算好的值而不是公式', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('对账');
    sheet.getCell('A1').value = '收入';
    sheet.getCell('B1').value = 120;
    sheet.getCell('A2').value = '支出';
    sheet.getCell('B2').value = 120;
    sheet.getCell('A3').value = '差额';
    sheet.getCell('B3').value = { formula: 'B1-B2', result: 0 };
    sheet.getCell('A4').value = '收入大于支出';
    sheet.getCell('B4').value = { formula: 'B1>B2', result: false };
    await fs.writeFile(
      path.join(workdir, 'reconciliation.xlsx'),
      Buffer.from((await workbook.xlsx.writeBuffer()) as ArrayBuffer),
    );

    const result = await callTool(await connect(), 'read_sheet', {
      path: 'reconciliation.xlsx',
    });

    expect(result.ok).toBe(true);
    expect(result.rows).toEqual([
      ['收入', 120],
      ['支出', 120],
      ['差额', 0],
      ['收入大于支出', false],
    ]);
  });

  it('无缓存的共享公式按本格位置展开，即使起始格在读取窗口之外', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('明细');
    sheet.getCell('A1').value = 12;
    sheet.getCell('A2').value = 18;
    sheet.getCell('A3').value = 0;
    sheet.fillFormula('B1:B3', 'A1*2', [24, 36, 0]);
    sheet.getCell('B2').value = { sharedFormula: 'B1' };
    sheet.mergeCells('B2:C2');
    sheet.getCell('C3').value = { formula: 'A3-B3' };
    await fs.writeFile(
      path.join(workdir, 'shared-formula.xlsx'),
      Buffer.from((await workbook.xlsx.writeBuffer()) as ArrayBuffer),
    );

    const result = await callTool(await connect(), 'read_sheet', {
      path: 'shared-formula.xlsx',
      startRow: 2,
      startColumn: 2,
    });

    expect(result.ok).toBe(true);
    expect(result.rows).toEqual([
      ['=A2*2', '=A2*2'],
      [0, '=A3-B3'],
    ]);
  });

  it('共享公式超出列范围时只降级对应格，每次反馈数量并合并同类日志', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('明细');
    sheet.getCell('A1').value = 10;
    sheet.fillFormula('B1:D1', 'XFD1+A1', [10, 20, 30]);
    sheet.getCell('C1').value = { sharedFormula: 'B1' };
    sheet.getCell('D1').value = { sharedFormula: 'B1' };
    await fs.writeFile(
      path.join(workdir, 'formula-range.xlsx'),
      Buffer.from((await workbook.xlsx.writeBuffer()) as ArrayBuffer),
    );

    const warn = vi.fn().mockImplementationOnce(() => {
      throw new Error('synthetic logger failure');
    });
    const client = await connect({
      logger: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    const pathArgs = { path: 'formula-range.xlsx' };
    for (let i = 0; i < 2; i += 1) {
      const result = await callTool(client, 'read_sheet', pathArgs);
      expect(result.ok).toBe(true);
      expect(result.rows).toEqual([[10, 10, null, null]]);
      expect(result.formulaWarning).toBe('读取范围内有 2 个公式单元格没有缓存值且无法展开，已用 null 表示。');
    }
    const cached = await callTool(client, 'read_sheet', { ...pathArgs, maxColumns: 2 });
    expect(cached).not.toHaveProperty('formulaWarning');
    expect(warn.mock.calls).toEqual([
      ['read_sheet', { stage: 'expand_formula', code: 'XLSX_FORMULA_UNAVAILABLE' }],
    ]);
  });

  it('合并单元格里的公式缓存结果同样返回算好的值', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('汇总');
    sheet.getCell('A1').value = '项目';
    sheet.getCell('B1').value = '金额';
    sheet.getCell('C1').value = '核对';
    sheet.getCell('A2').value = '收入';
    sheet.getCell('B2').value = 120;
    sheet.getCell('A3').value = '支出';
    sheet.getCell('B3').value = 120;
    sheet.getCell('A4').value = '结余';
    sheet.getCell('B4').value = { formula: 'B2-B3', result: 0 };
    sheet.mergeCells('B4:C4');
    await fs.writeFile(
      path.join(workdir, 'merged-formula.xlsx'),
      Buffer.from((await workbook.xlsx.writeBuffer()) as ArrayBuffer),
    );

    const result = await callTool(await connect(), 'read_sheet', {
      path: 'merged-formula.xlsx',
    });

    expect(result.ok).toBe(true);
    expect(result.rows).toEqual([
      ['项目', '金额', '核对'],
      ['收入', 120, null],
      ['支出', 120, null],
      ['结余', 0, 0],
    ]);
  });
});
