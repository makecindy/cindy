import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFeishuLocalMcpServer } from '../cindy_feishuLocalMcpServer.js';
import {
  FEISHU_LOCAL_REQUIRED_SCOPES,
  a1RangeCovers,
  canonicalCellProjection,
  parseA1Range,
  rowHash,
  sameCanonicalCellValues,
} from '../feishu-local/descriptor.js';
import type {
  FeishuLocalAuthState,
  FeishuLocalBinaryProbe,
  FeishuLocalCliInvocation,
  FeishuLocalHostPort,
} from '../feishu-local/types.js';

interface FakeState {
  probe: FeishuLocalBinaryProbe;
  auth: FeishuLocalAuthState;
  imageReadback: unknown[][];
  imageReceipt: unknown;
  styleProjection: boolean;
  verifyClear: boolean;
  verifyFormats: boolean;
  updateChecks: number;
  calls: FeishuLocalCliInvocation[];
  setupInputs: unknown[];
  cleanup: ReturnType<typeof vi.fn>;
  ownerKey: string;
  loginGeneration: string;
}

const identityRow = [['identity', ...Array<null>(10).fill(null)]];

function okJson(payload: unknown) {
  return {
    ok: true as const,
    stdout: JSON.stringify(payload),
    stderr: 'RAW_STDERR_SHOULD_NOT_LEAK /private/fixture-path-should-not-leak',
    exitCode: 0,
  };
}

function indexedCells(rows: number[], columns: string[], cells: unknown[][], hasMore = false) {
  return { ok: true, data: { ranges: [{ row_indices: rows, col_indices: columns, cells }], has_more: hasMore } };
}

function makeFakePort(readPayload?: (range: string, include: string) => unknown): { port: FeishuLocalHostPort; state: FakeState } {
  const state: FakeState = {
    probe: { installed: true, binary_source: 'fixed-path', version: '1.0.57', version_supported: true },
    auth: { state: 'ready', identity_alias: 'Fixture User', scopes: [...FEISHU_LOCAL_REQUIRED_SCOPES] },
    imageReadback: [[{ type: 'embed-image', file_token: 'fixture-image-token' }]],
    imageReceipt: { ok: true, data: { file_token: 'fixture-image-token' } },
    styleProjection: false,
    verifyClear: true,
    verifyFormats: true,
    updateChecks: 0,
    calls: [],
    setupInputs: [],
    cleanup: vi.fn(async () => {}),
    ownerKey: 'owner-a',
    loginGeneration: 'login-a',
  };
  const port: FeishuLocalHostPort = {
    bindOperation: kind => {
      const scope = state.ownerKey;
      const loginGeneration = state.loginGeneration;
      return {
        ownerKey: scope,
        ...(kind === 'write' ? { loginGeneration } : {}),
        assertCurrent: () => {
          if (state.ownerKey !== scope) throw new Error('owner changed');
          if (kind === 'write' && state.loginGeneration !== loginGeneration) throw new Error('Feishu login changed');
        },
      };
    },
    deviceId: () => 'device-local',
    probeBinary: async () => state.probe,
    readAuth: async () => state.auth,
    checkUpdate: async () => {
      state.updateChecks += 1;
      return { current_version: '1.0.57', latest_version: '1.0.100' };
    },
    runCli: async (invocation) => {
      state.calls.push(invocation);
      const argv = invocation.argv;
      if (argv.includes('+cells-get')) {
        const index = argv.indexOf('--range');
        const range = index >= 0 ? argv[index + 1] : '';
        const includeIndex = argv.indexOf('--include');
        const include = includeIndex >= 0 ? argv[includeIndex + 1] ?? '' : '';
        if (readPayload) return okJson(readPayload(range, include));
        if (range === 'A85:K85' || range === 'A92:K92') {
          const values = state.styleProjection && include.includes('style')
            ? [[{ value: 'identity', style: { bold: true } }, ...identityRow[0].slice(1)]]
            : identityRow;
          return okJson({ values });
        }
        if (range === 'I92') return okJson({ values: state.imageReadback });
        if (range === 'I85') {
          if (include.includes('style')) {
            return okJson({ values: [[{ value: null, style: state.verifyFormats ? {} : { bold: true } }]] });
          }
          return okJson({ values: state.verifyClear ? [['']] : [['still-here']] });
        }
        return okJson({ values: [['value']] });
      }
      if (argv.includes('+cells-set-image') && !argv.includes('--dry-run')) return okJson(state.imageReceipt);
      return okJson({ ok: true });
    },
    resolveImage: async () => ({ cwd: '/tmp/fixture', relativePath: 'image.png', cleanup: state.cleanup }),
    requestSetup: async (input) => {
      state.setupInputs.push(input);
      return { ok: false, reasonCode: 'SETUP_REQUIRED', message: 'Authorization card sent.' };
    },
    connect: async () => ({ ok: false, reasonCode: 'SETUP_REQUIRED', message: 'Authorization card sent.' }),
  };
  return { port, state };
}

function parseToolPayload(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
  const first = content[0];
  if (!first || first.type !== 'text' || typeof first.text !== 'string') throw new Error('missing text result');
  return JSON.parse(first.text) as Record<string, unknown>;
}

async function callTool(
  port: FeishuLocalHostPort,
  name: string,
  args: Record<string, unknown>,
  getSessionId: () => string | undefined = () => 'session-fixture',
): Promise<Record<string, unknown>> {
  const server = createFeishuLocalMcpServer({ port, getSessionId });
  const client = new Client({ name: 'test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return parseToolPayload(await client.callTool({ name, arguments: args }));
  } finally {
    await client.close();
    await server.close();
  }
}

async function createToolSession(
  port: FeishuLocalHostPort,
  getSessionId: () => string | undefined = () => 'session-fixture',
) {
  const server = createFeishuLocalMcpServer({ port, getSessionId });
  const client = new Client({ name: 'test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    call: async (name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> =>
      parseToolPayload(await client.callTool({ name, arguments: args }, undefined, signal ? { signal } : undefined)),
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function noRawOutput(payload: Record<string, unknown>): void {
  const text = JSON.stringify(payload);
  expect(text).not.toContain('RAW_STDERR_SHOULD_NOT_LEAK');
  expect(text).not.toContain('/private/fixture-path-should-not-leak');
  expect(text).not.toContain('"stdout"');
  expect(text).not.toContain('"stderr"');
}

describe('cindy_feishu_local MCP server', () => {
  it('exposes a non-secret status projection and only checks upstream versions on explicit refresh', async () => {
    const { port, state } = makeFakePort();
    const initial = await callTool(port, 'status', { capability_hint: 'sheet_image' });
    expect(initial.device_id).toBe('device-local');
    expect(initial.installed).toBe(true);
    expect(initial.min_supported_version).toBe('1.0.57');
    expect(initial.auth_state).toBe('ready');
    expect(initial.reason_code).toBe('PLUGIN_UNSUPPORTED_BUT_LOCAL_CLI_AVAILABLE');
    expect(state.updateChecks).toBe(0);
    noRawOutput(initial);

    const refreshed = await callTool(port, 'status', { refresh_version: true });
    expect(refreshed.latest_version).toBe('1.0.100');
    expect(state.updateChecks).toBe(1);
    noRawOutput(refreshed);
  });

  it.each([
    [{ installed: false, binary_source: 'unavailable', version: null, version_supported: false }, 'LOCAL_CLI_NOT_INSTALLED'],
    [{ installed: true, binary_source: 'fixed-path', version: '1.0.0', version_supported: false }, 'LOCAL_CLI_VERSION_UNSUPPORTED'],
  ] as const)('reports binary reason code %j', async (probe, reason) => {
    const { port } = makeFakePort();
    port.probeBinary = async () => probe as unknown as FeishuLocalBinaryProbe;
    const result = await callTool(port, 'status', {});
    expect(result.reason_code).toBe(reason);
  });

  it.each([
    [{ state: 'missing', identity_alias: null, scopes: [] }, 'NOT_AUTHORIZED'],
    [{ state: 'ready', identity_alias: 'Fixture User', scopes: ['sheets:spreadsheet'] }, 'SCOPE_MISSING'],
  ] as const)('reports auth reason code %j', async (auth, reason) => {
    const { port } = makeFakePort();
    port.readAuth = async () => auth as unknown as FeishuLocalAuthState;
    const result = await callTool(port, 'status', {});
    expect(result.reason_code).toBe(reason);
  });

  it('reads cells and returns a stable whole-row hash', async () => {
    const { port } = makeFakePort();
    const result = await callTool(port, 'read_cells', {
      spreadsheet: 'fixture-token',
      sheet: { sheet_id: 'sheet-fixture' },
      range: 'A85:K85',
    });
    expect(result.values).toEqual(identityRow);
    expect(result.row_hash).toBe(rowHash(identityRow));
    noRawOutput(result);
  });

  describe('lark-cli 1.0.57 indexed cell replies', () => {
    const sheet = { spreadsheet: 'fixture-token', sheet: { sheet_id: 'sheet-fixture' } };
    const rowRange = 'H92:I92';
    const target = 'I92';
    const imageRef = 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png';

    it('uses the same row fingerprint for a styled read and a verified image write', async () => {
      const style = { bold: true };
      const image = { type: 'embed-image', file_token: 'fixture-image-token' };
      const { port } = makeFakePort((range, include) => {
        if (range === target) return indexedCells([92], ['I'], [[{ value: image }]]);
        return indexedCells([92], ['H', 'I'], [[{ value: 'identity', ...(include ? { style } : {}) }, { value: null }]]);
      });
      const read = await callTool(port, 'read_cells', { ...sheet, range: rowRange, include: ['style'] });
      expect(read.values).toEqual([[{ value: 'identity', style }, { value: null }]]);
      expect(read.row_hash).toBe(rowHash([['identity', null]]));

      const args = { ...sheet, cell: target, row_range: rowRange, expected_row_hash: read.row_hash, image_ref: imageRef };
      const preview = await callTool(port, 'set_cell_image', args);
      expect(preview.ok).toBe(true);
      const written = await callTool(port, 'set_cell_image', {
        ...args, dry_run: false, confirmation_token: preview.confirmation_token,
      });
      expect(written).toMatchObject({ ok: true, verified: true });
    });

    it.each([
      ['content', { value: '', style: { bold: true } }],
      ['formats', { value: 'original', style: {} }],
      ['all', { value: '', style: {} }],
    ] as const)('verifies a %s clear without confusing values and styles', async (scope, clearedCell) => {
      const { port, state } = makeFakePort(range => range === target
        ? indexedCells([92], ['I'], [[clearedCell]])
        : indexedCells([92], ['H', 'I'], [[{ value: 'identity' }, { value: 'original' }]]));
      const read = await callTool(port, 'read_cells', { ...sheet, range: rowRange });
      expect(read.ok).toBe(true);

      const args = { ...sheet, range: target, row_range: rowRange, expected_row_hash: read.row_hash, scope };
      const preview = await callTool(port, 'clear_cells', args);
      expect(preview).toMatchObject({ ok: true, preview: { scope } });
      const cleared = await callTool(port, 'clear_cells', {
        ...args, dry_run: false, confirm: true, confirmation_token: preview.confirmation_token,
      });
      expect(cleared).toMatchObject({ ok: true, verified: true });
      const verifyArgs = state.calls.at(-1)?.argv;
      expect(verifyArgs?.[verifyArgs.indexOf('--include') + 1]).toBe(
        scope === 'content' ? 'value,formula' : 'value,formula,style,data_validation',
      );
    });

    it.each((['content', 'all'] as const).flatMap(scope => [
      { scope, shape: 'an empty array', cell: [], verified: true },
      { scope, shape: 'an empty rich_text wrapper', cell: { rich_text: [] }, verified: true },
      { scope, shape: 'an empty value wrapper', cell: { value: [] }, verified: true },
      { scope, shape: 'nested empty wrappers', cell: { value: { rich_text: [] } }, verified: true },
      { scope, shape: 'a removed formula', cell: { value: '', formula: null }, verified: true },
      { scope, shape: 'a retained formula with an empty value', cell: { value: '', formula: '=IF(TRUE,"","text")' }, verified: false },
      { scope, shape: 'empty content with residual formats', cell: { value: [], style: { bold: true } }, verified: scope === 'content' },
      {
        scope, shape: 'empty wrapped content with retained styles',
        cell: { value: { rich_text: [], style: { bold: true } } }, verified: scope === 'content',
      },
      {
        scope, shape: 'empty deeper wrappers with retained validation',
        cell: { value: { value: { value: [], data_validation: { type: 'list' } } } }, verified: scope === 'content',
      },
      {
        scope, shape: 'an unrelated payload with a style field',
        cell: { value: { data: { style: { bold: true } } } }, verified: false,
      },
      { scope, shape: 'remaining text runs', cell: [{ type: 'text', text: 'still here' }], verified: false },
      { scope, shape: 'a remaining image in a wrapper', cell: { value: [{ type: 'embed-image', image_token: 'fixture-image-token' }] }, verified: false },
    ]))('verifies a $scope clear with $shape', async ({ scope, cell, verified }) => {
      const guarded = [['identity', 'original']];
      const { port } = makeFakePort((range, include) => {
        if (range !== target) return indexedCells([92], ['H', 'I'], guarded);
        const projected = cell && typeof cell === 'object' && 'formula' in cell && !include.split(',').includes('formula')
          ? { value: cell.value }
          : cell;
        return indexedCells([92], ['I'], [[projected]]);
      });
      const args = { ...sheet, range: target, row_range: rowRange, expected_row_hash: rowHash(guarded), scope };
      const preview = await callTool(port, 'clear_cells', args);
      expect(preview.ok).toBe(true);
      const cleared = await callTool(port, 'clear_cells', {
        ...args, dry_run: false, confirm: true, confirmation_token: preview.confirmation_token,
      });
      expect(cleared.ok).toBe(verified);
      expect(cleared.reason_code).toBe(verified ? 'OK' : 'VERIFY_FAILED');
      expect(cleared.verified).toBe(verified ? true : undefined);
    });

    it.each([
      ['unchanged value', 'keep', { value: 'keep', formula: null, style: {} }, true],
      ['deleted value', 'keep', null, false],
      ['replaced value', 'keep', { value: 'replacement', style: {} }, false],
      ['unchanged formula', { value: 2, formula: '=H92*2' }, { value: 2, formula: '=H92*2', style: {} }, true],
      ['formula removed but value kept', { value: 2, formula: '=H92*2' }, { value: 2, formula: null }, false],
      ['formula replaced but value kept', { value: 2, formula: '=H92*2' }, { value: 2, formula: '=1+1' }, false],
    ] as const)('verifies formats-only preservation of the target: %s', async (_case, before, readback, preserved) => {
      const guardRange = 'H91:J92';
      const value = typeof before === 'object' ? before.value : before;
      const guardCells = (targetCell: unknown) => [['above left', 'above', 'above right'], ['left', targetCell, 'right']];
      const guarded = guardCells(value);
      const { port, state } = makeFakePort((range, include) => range === target
        ? indexedCells([92], ['I'], [[readback]])
        : indexedCells([91, 92], ['H', 'I', 'J'], include.split(',').includes('formula') ? guardCells(before) : guarded));
      const args = { ...sheet, range: target, row_range: guardRange, expected_row_hash: rowHash(guarded), scope: 'formats' };
      const preview = await callTool(port, 'clear_cells', args);
      expect(preview.ok).toBe(true);
      const cleared = await callTool(port, 'clear_cells', {
        ...args, dry_run: false, confirm: true, confirmation_token: preview.confirmation_token,
      });
      expect(cleared.reason_code).toBe(preserved ? 'OK' : 'VERIFY_FAILED');
      expect(cleared.verified).toBe(preserved ? true : undefined);
      expect(state.calls.filter(call => call.argv.includes('+cells-get')).map(({ argv }) => {
        const includeIndex = argv.indexOf('--include');
        return [argv[argv.indexOf('--range') + 1], includeIndex === -1 ? null : argv[includeIndex + 1]];
      })).toEqual([[guardRange, null], [guardRange, 'value,formula'], [target, 'value,formula,style,data_validation']]);
    });

    it.each([
      ['clipped before the target', indexedCells([92], ['H'], [[{ value: 'identity' }]])],
      ['shifted to another row', indexedCells([93], ['H', 'I'], [[{ value: 'identity' }, null]])],
      ['missing indexed data', indexedCells([92], ['H', 'I'], [[{ value: 'identity' }]])],
      ['marked partial', indexedCells([92], ['H', 'I'], [[{ value: 'identity' }, null]], true)],
      ['marked truncated', { ranges: [{ row_indices: [92], col_indices: ['H', 'I'],
        cells: [[{ value: 'identity' }, null]], truncated: true }] }],
      ['inconsistent with actual_range', { ranges: [{ actual_range: 'Sheet1!H92', row_indices: [92],
        col_indices: ['H', 'I'], cells: [[{ value: 'identity' }, null]] }] }],
    ])('stops both write previews when the row is %s', async (_reason, payload) => {
      const { port, state } = makeFakePort(() => payload);
      const args = { ...sheet, row_range: rowRange, expected_row_hash: rowHash([['identity', null]]) };
      const image = await callTool(port, 'set_cell_image', { ...args, cell: target, image_ref: imageRef });
      const clear = await callTool(port, 'clear_cells', { ...args, range: target });
      expect(image.reason_code).toBe('CLI_FAILED');
      expect(clear.reason_code).toBe('CLI_FAILED');
      expect(state.calls.map(call => call.argv[1])).toEqual(['+cells-get', '+cells-get']);
    });

    it('does not issue a fingerprint or preview writes for unsupported cell depth', async () => {
      const deepCell = Array.from({ length: 5 }).reduce<unknown>(
        value => ({ value }), { type: 'text', text: 'fixture text' },
      );
      const values = [['identity', deepCell]];
      const { port, state } = makeFakePort(() => indexedCells([92], ['H', 'I'], values));

      expect(rowHash(values)).toBeNull();
      expect(sameCanonicalCellValues(values, values)).toBe(false);
      expect(rowHash([['identity', null]])).toMatch(/^fnv1a-/);
      const read = await callTool(port, 'read_cells', { ...sheet, range: rowRange });
      expect(read).toMatchObject({ ok: false, reason_code: 'CLI_FAILED' });
      expect(read).not.toHaveProperty('row_hash');
      noRawOutput(read);

      const args = { ...sheet, row_range: rowRange, expected_row_hash: rowHash([['identity', 'fixture text']]) };
      const image = await callTool(port, 'set_cell_image', { ...args, cell: target, image_ref: imageRef });
      const clear = await callTool(port, 'clear_cells', { ...args, range: target });
      expect(image).toMatchObject({ ok: false, reason_code: 'CLI_FAILED' });
      expect(clear).toMatchObject({ ok: false, reason_code: 'CLI_FAILED' });
      expect(state.calls.map(call => call.argv[1])).toEqual(['+cells-get', '+cells-get', '+cells-get']);
    });

    it('does not treat a clipped whole-axis read as covering a target outside its returned bounds', async () => {
      const { port, state } = makeFakePort(() => indexedCells([92], ['A'], [[{ value: 'identity' }]]));
      const args = { ...sheet, row_range: '92:92', expected_row_hash: rowHash([['identity']]) };
      const read = await callTool(port, 'read_cells', { ...sheet, range: args.row_range });
      expect(read.ok).toBe(true);
      const image = await callTool(port, 'set_cell_image', { ...args, cell: target, image_ref: imageRef });
      const clear = await callTool(port, 'clear_cells', { ...args, range: target });
      expect(image.reason_code).toBe('CLI_FAILED');
      expect(clear.reason_code).toBe('CLI_FAILED');
      expect(state.calls.map(call => call.argv[1])).toEqual(['+cells-get', '+cells-get', '+cells-get']);
    });

    it.each([
      { axis: '92:92', bounded: 'A92:B92', rows: [92], columns: ['A', 'B'], cells: [['identity', 'clear me']] },
      { axis: 'B:B', bounded: 'B1:B2', rows: [1, 2], columns: ['B'], cells: [['identity'], ['clear me']] },
    ])('rejects a clear of $axis before probing but allows a bounded target', async ({ axis, bounded, rows, columns, cells }) => {
      const { port, state } = makeFakePort(() => indexedCells(rows, columns, cells));
      const read = await callTool(port, 'read_cells', { ...sheet, range: axis });
      expect(read.row_hash).toBe(rowHash(cells));
      const probe = vi.spyOn(port, 'probeBinary');
      const args = { ...sheet, range: axis, row_range: axis, expected_row_hash: read.row_hash };

      for (const dryRun of [true, false]) {
        const result = await callTool(port, 'clear_cells', {
          ...args, dry_run: dryRun, confirm: !dryRun, verify: false,
        });
        expect(result).toMatchObject({ ok: false, reason_code: 'INVALID_ARGS', message: expect.stringContaining('bounded A1 range') });
      }
      expect(probe).not.toHaveBeenCalled();
      expect(state.calls.map(call => call.argv[1])).toEqual(['+cells-get']);

      const preview = await callTool(port, 'clear_cells', { ...args, range: bounded });
      expect(preview).toMatchObject({ ok: true, preview: { range: bounded, row_range: axis } });
      expect(state.calls.at(-1)?.argv).toContain('--dry-run');
    });
  });

  describe('legacy cell reply coverage', () => {
    const sheet = { spreadsheet: 'fixture-token', sheet: { sheet_id: 'sheet-fixture' } };
    const rowRange = 'D6:F6';
    const targetRange = 'E6:F6';
    const values = [['label', 'value', null]];

    it.each([
      ['root values', { values: [['label']] }],
      ['nested values', { data: { values: [['label', 'value']] } }],
      ['valueRange offset', { data: { valueRange: { range: 'sheet-fixture!E6:G6', values } } }],
      ['incomplete cell_ranges', { data: { cell_ranges: [{ range: rowRange, values, truncated: true }] } }],
      ['root cell_ranges', { cell_ranges: { range: 'D7:F7', values } }],
    ])('rejects incomplete or mismatched %s before either preview', async (_label, reply) => {
      const { port, state } = makeFakePort(() => reply);
      const guard = { ...sheet, row_range: rowRange, expected_row_hash: rowHash(values) };
      const image = await callTool(port, 'set_cell_image', {
        ...guard, cell: 'E6', image_ref: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
      });
      const clear = await callTool(port, 'clear_cells', { ...guard, range: targetRange });
      expect(image).toMatchObject({ ok: false, reason_code: 'CLI_FAILED' });
      expect(clear).toMatchObject({ ok: false, reason_code: 'CLI_FAILED' });
      expect(image.confirmation_token).toBeUndefined();
      expect(clear.confirmation_token).toBeUndefined();
      expect(state.calls.map(call => call.argv[1])).toEqual(['+cells-get', '+cells-get']);
    });

    it.each([
      { label: 'complete', readback: [[null, null]], complete: true },
      { label: 'incomplete', readback: [[null]], complete: false },
    ])('only verifies a clear with complete readback: $label', async ({ readback, complete }) => {
      const { port } = makeFakePort(range => ({
        data: { valueRange: { range: `sheet-fixture!${range}`, values: range === rowRange ? values : readback } },
      }));
      const args = { ...sheet, row_range: rowRange, range: targetRange, expected_row_hash: rowHash(values) };
      const preview = await callTool(port, 'clear_cells', args);
      expect(preview.ok).toBe(true);
      const result = await callTool(port, 'clear_cells', {
        ...args, dry_run: false, confirm: true, confirmation_token: preview.confirmation_token,
      });
      if (complete) expect(result).toMatchObject({ ok: true, verified: true });
      else expect(result).toMatchObject({ ok: false, reason_code: 'CLI_FAILED' });
    });

    it.each([
      { label: 'no declared bounds', reply: { values: [['label']] } },
      { label: 'declared prefix only', reply: { range: 'A6', values: [['label']] } },
    ])('does not use a whole-axis legacy prefix to guard an uncovered target: $label', async ({ reply }) => {
      const { port, state } = makeFakePort(() => reply);
      const result = await callTool(port, 'clear_cells', {
        ...sheet, row_range: '6:6', range: 'B6', expected_row_hash: rowHash([['label']]),
      });
      expect(result).toMatchObject({ ok: false, reason_code: 'CLI_FAILED' });
      expect(state.calls.map(call => call.argv[1])).toEqual(['+cells-get']);
    });
  });

  it('requires a dry-run token, uses a relative managed image, and verifies the embedded image', async () => {
    const { port, state } = makeFakePort();
    const base = {
      spreadsheet: 'fixture-token',
      sheet: { sheet_id: 'sheet-fixture' },
      cell: 'I92',
      row_range: 'A92:K92',
      expected_row_hash: rowHash(identityRow),
      image_ref: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
    };
    const dryRun = await callTool(port, 'set_cell_image', base);
    expect(dryRun.ok).toBe(true);
    expect(typeof dryRun.confirmation_token).toBe('string');
    expect(state.calls.some(call => call.argv.includes('+cells-set-image') && call.argv.includes('--dry-run'))).toBe(true);
    noRawOutput(dryRun);

    const write = await callTool(port, 'set_cell_image', {
      ...base,
      dry_run: false,
      confirmation_token: dryRun.confirmation_token,
    });
    expect(write.ok).toBe(true);
    expect(write.verified).toBe(true);
    expect(state.calls.some(call =>
      call.argv.includes('+cells-set-image') &&
      call.argv.includes('image.png') &&
      !call.argv.some(arg => arg.includes('/tmp/fixture')) &&
      !call.argv.includes('--yes'))).toBe(true);
    expect(state.cleanup).toHaveBeenCalled();
    noRawOutput(write);
  });

  it.each([
    {
      name: 'set_cell_image',
      args: {
        spreadsheet: '表'.repeat(1024),
        sheet: { sheet_name: '表'.repeat(256) },
        cell: 'I92',
        row_range: 'A92:K92',
        expected_row_hash: rowHash(identityRow),
        image_ref: `cindy-media://blobs/${'a'.repeat(980)}.png`,
        display_name: '名'.repeat(255),
      },
      write: {} as Record<string, unknown>,
    },
    {
      name: 'clear_cells',
      args: {
        spreadsheet: '表'.repeat(1024),
        sheet: { sheet_name: '表'.repeat(256) },
        range: 'I85',
        row_range: 'A85:K85',
        expected_row_hash: rowHash(identityRow),
        scope: 'content',
      },
      write: { confirm: true } as Record<string, unknown>,
    },
  ])('accepts its own long confirmation token for $name', async ({ name, args, write }) => {
    const { port } = makeFakePort();
    const dryRun = await callTool(port, name, args);
    expect(dryRun.ok).toBe(true);
    expect(typeof dryRun.confirmation_token).toBe('string');
    expect((dryRun.confirmation_token as string).length).toBeGreaterThan(2048);
    noRawOutput(dryRun);

    const result = await callTool(port, name, {
      ...args,
      dry_run: false,
      confirmation_token: dryRun.confirmation_token,
      ...write,
    });
    expect(result.ok).toBe(true);
    noRawOutput(result);
  });

  it('rejects raw filesystem paths with PATH_HANDOFF_REJECTED', async () => {
    const { port } = makeFakePort();
    const result = await callTool(port, 'set_cell_image', {
      spreadsheet: 'fixture-token',
      sheet: { sheet_id: 'sheet-fixture' },
      cell: 'I92',
      row_range: 'A92:K92',
      expected_row_hash: rowHash(identityRow),
      image_ref: '/tmp/fixture/image.png',
    });
    expect(result.reason_code).toBe('PATH_HANDOFF_REJECTED');
    noRawOutput(result);
  });

  it('rejects a stale row with ROW_CHANGED before any write', async () => {
    const { port, state } = makeFakePort();
    const result = await callTool(port, 'set_cell_image', {
      spreadsheet: 'fixture-token',
      sheet: { sheet_id: 'sheet-fixture' },
      cell: 'I92',
      row_range: 'A92:K92',
      expected_row_hash: 'stale-hash',
      image_ref: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
    });
    expect(result.reason_code).toBe('ROW_CHANGED');
    expect(state.calls.some(call => call.argv.includes('+cells-set-image'))).toBe(false);
  });

  it('returns VERIFY_FAILED when readback does not contain the embedded image', async () => {
    const { port, state } = makeFakePort();
    state.imageReadback = [['text']];
    const base = {
      spreadsheet: 'fixture-token',
      sheet: { sheet_id: 'sheet-fixture' },
      cell: 'I92',
      row_range: 'A92:K92',
      expected_row_hash: rowHash(identityRow),
      image_ref: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
    };
    const dryRun = await callTool(port, 'set_cell_image', base);
    const write = await callTool(port, 'set_cell_image', {
      ...base,
      dry_run: false,
      confirmation_token: dryRun.confirmation_token,
    });
    expect(write.reason_code).toBe('VERIFY_FAILED');
  });

  it.each([
    ['plain image_token text', [['image_token']]],
    ['plain file_token text', [['file_token']]],
    ['plain embed-image text', [['embed-image']]],
    ['text object with token keyword', [[{ type: 'text', text: 'image_token' }]]],
    ['array containing another image', [[[{ type: 'embed-image', image_token: 'fixture-other-image' }]]]],
    ['array containing token on text', [[[{ type: 'text', image_token: 'fixture-image-token' }]]]],
  ] as const)('does not verify %s as an embedded image', async (_name, values) => {
    const { port, state } = makeFakePort();
    state.imageReadback = values as unknown as unknown[][];
    const base = {
      spreadsheet: 'fixture-token', sheet: { sheet_id: 'sheet-fixture' }, cell: 'I92',
      row_range: 'A92:K92', expected_row_hash: rowHash(identityRow),
      image_ref: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
    };
    const dryRun = await callTool(port, 'set_cell_image', base);
    const write = await callTool(port, 'set_cell_image', {
      ...base, dry_run: false, confirmation_token: dryRun.confirmation_token,
    });
    expect(write.reason_code).toBe('VERIFY_FAILED');
    expect(write.verified).toBeUndefined();
  });

  it.each([
    ['file_token', [[{ type: 'embed-image', file_token: 'fixture-image-token' }]]],
    ['image_token', [[{ type: 'image', image_token: 'fixture-image-token' }]]],
    ['nested value', [[{ value: { type: 'embed-image', image_token: 'fixture-image-token' } }]]],
    ['rich_text', [[{ rich_text: [{ type: 'embed-image', image_token: 'fixture-image-token' }] }]]],
    ['array cell', [[[{ type: 'embed-image', image_token: 'fixture-image-token' }]]]],
    ['array under value', [[{ value: [{ type: 'embed-image', image_token: 'fixture-image-token' }] }]]],
  ] as const)('verifies a structured image cell with %s', async (_name, values) => {
    const { port, state } = makeFakePort();
    state.imageReadback = values as unknown as unknown[][];
    const base = {
      spreadsheet: 'fixture-token', sheet: { sheet_id: 'sheet-fixture' }, cell: 'I92',
      row_range: 'A92:K92', expected_row_hash: rowHash(identityRow),
      image_ref: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
    };
    const dryRun = await callTool(port, 'set_cell_image', base);
    const write = await callTool(port, 'set_cell_image', {
      ...base, dry_run: false, confirmation_token: dryRun.confirmation_token,
    });
    expect(write.ok).toBe(true);
    expect(write.verified).toBe(true);
  });

  it.each(['different identity', 'missing upload identity'] as const)('does not verify an existing image with %s', async reason => {
    const previousImage = { type: 'embed-image', image_token: 'fixture-previous-image' };
    const previousRow = [identityRow[0].map((cell, index) => index === 8 ? previousImage : cell)];
    const { port, state } = makeFakePort(range => ({ values: range === 'I92' ? [[previousImage]] : previousRow }));
    if (reason === 'missing upload identity') state.imageReceipt = { ok: true, data: {} };
    const base = {
      spreadsheet: 'fixture-token', sheet: { sheet_id: 'sheet-fixture' }, cell: 'I92',
      row_range: 'A92:K92', expected_row_hash: rowHash(previousRow),
      image_ref: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
    };
    const dryRun = await callTool(port, 'set_cell_image', base);
    const write = await callTool(port, 'set_cell_image', {
      ...base, dry_run: false, confirmation_token: dryRun.confirmation_token,
    });
    expect(write).toMatchObject({ ok: false, reason_code: 'VERIFY_FAILED' });
    expect(write.verified).toBeUndefined();
  });

  it('maps clear_cells to +cells-clear with --yes and never writes an empty string', async () => {
    const { port, state } = makeFakePort();
    const base = {
      spreadsheet: 'fixture-token',
      sheet: { sheet_id: 'sheet-fixture' },
      range: 'I85',
      row_range: 'A85:K85',
      expected_row_hash: rowHash(identityRow),
      scope: 'content',
    };
    const dryRun = await callTool(port, 'clear_cells', base);
    expect(typeof dryRun.confirmation_token).toBe('string');
    const missingConfirm = await callTool(port, 'clear_cells', {
      ...base,
      dry_run: false,
      confirmation_token: dryRun.confirmation_token,
    });
    expect(missingConfirm.reason_code).toBe('CONFIRMATION_REQUIRED');

    const write = await callTool(port, 'clear_cells', {
      ...base,
      dry_run: false,
      confirmation_token: dryRun.confirmation_token,
      confirm: true,
    });
    expect(write.ok).toBe(true);
    expect(write.verified).toBe(true);
    expect(state.calls.some(call =>
      call.argv.includes('+cells-clear') &&
      call.argv.includes('--yes') &&
      call.argv.includes('content') &&
      !call.argv.includes('+cells-set'))).toBe(true);
  });

  it('returns TARGET_DEVICE_UNAVAILABLE for a non-local device without probing the CLI', async () => {
    const { port, state } = makeFakePort();
    const result = await callTool(port, 'status', { device_id: 'other-device' });
    expect(result.reason_code).toBe('TARGET_DEVICE_UNAVAILABLE');
    expect(result.target_device).toBe('other-device');
    expect(state.updateChecks).toBe(0);
  });

  it('routes native setup through the Host card without exposing device codes or tokens', async () => {
    const { port } = makeFakePort();
    const result = await callTool(port, 'connect', {});
    expect(result.reason_code).toBe('SETUP_REQUIRED');
    expect(JSON.stringify(result)).not.toContain('device_code');
    expect(JSON.stringify(result)).not.toContain('RAW_STDERR_SHOULD_NOT_LEAK');
  });

  it.each(['before setup', 'during setup'] as const)('applies task cancellation %s through the Host tool', async phase => {
    const { port } = makeFakePort();
    const controller = new AbortController();
    const requestSetup = vi.fn<FeishuLocalHostPort['requestSetup']>(async ({ signal, operation }) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      expect(operation!.assertCurrent).toThrow();
      return { ok: true };
    });
    port.requestSetup = requestSetup;
    const server = createFeishuLocalMcpServer({ port, getSessionId: () => 'session-fixture' });
    try {
      if (phase === 'before setup') controller.abort();
      const result = await server.hostTools.call('connect', {}, controller.signal);
      expect(parseToolPayload(result)).toMatchObject({
        ok: false, reason_code: 'SETUP_UNAVAILABLE', message: expect.stringContaining('cancelled'),
      });
      expect(requestSetup).toHaveBeenCalledTimes(phase === 'before setup' ? 0 : 1);
    } finally {
      await server.hostTools.close();
    }
  });

  it.each([
    ['set_cell_image', {
      spreadsheet: 'fixture-token', sheet: { sheet_id: 'sheet-fixture' }, cell: 'I92',
      row_range: 'A85:K85', expected_row_hash: rowHash(identityRow),
      image_ref: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png', dry_run: true,
    }],
    ['clear_cells', {
      spreadsheet: 'fixture-token', sheet: { sheet_id: 'sheet-fixture' }, range: 'I92',
      row_range: 'A85:K85', expected_row_hash: rowHash(identityRow), dry_run: true,
    }],
  ] as const)('rejects %s when row_range does not cover the target before any CLI call', async (name, args) => {
    const { port, state } = makeFakePort();
    const result = await callTool(port, name, args);
    expect(result.reason_code).toBe('INVALID_ARGS');
    expect(state.calls).toHaveLength(0);
  });

  it.each([
    ['set_cell_image', '92:92', 'A92:K92', 'I92', identityRow],
    ['clear_cells', '92:92', 'A92:K92', 'I92', identityRow],
    ['set_cell_image', 'I:K', 'I1:K2', 'I2', [['value', null, null], [null, null, null]]],
    ['clear_cells', 'I:K', 'I1:K2', 'I2', [['value', null, null], [null, null, null]]],
  ] as const)('accepts %s with unbounded row_range %s when the response covers the target', async (name, rowRange, returnedRange, cell, values) => {
    const { port, state } = makeFakePort(() => ({ data: { valueRange: { range: returnedRange, values } } }));
    const result = await callTool(port, name, {
      spreadsheet: 'fixture-token',
      sheet: { sheet_id: 'sheet-fixture' },
      row_range: rowRange,
      expected_row_hash: rowHash(values.map(row => [...row])),
      ...(name === 'set_cell_image'
        ? { cell, image_ref: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png' }
        : { range: cell }),
      dry_run: true,
    });
    expect(result.ok).toBe(true);
    expect(typeof result.confirmation_token).toBe('string');
    expect(state.calls.some(call => call.argv.includes('+cells-get'))).toBe(true);
    expect(state.calls.some(call =>
      (call.argv.includes('+cells-set-image') || call.argv.includes('+cells-clear')) &&
      !call.argv.includes('--dry-run'))).toBe(false);
    noRawOutput(result);
  });

  it.each([
    ['whole row covers a cell', '92:92', 'I92', true],
    ['whole columns cover a cell', 'I:K', 'I92', true],
    ['bounded rows do not cover whole columns', '92:92', 'A:A', false],
    ['bounded columns do not cover whole rows', 'A85:K85', '85:85', false],
  ] as const)('%s symmetrically on the row and column axes', (_name, outerRange, innerRange, expected) => {
    const outer = parseA1Range(outerRange);
    const inner = parseA1Range(innerRange);
    expect(outer).not.toBeNull();
    expect(inner).not.toBeNull();
    expect(a1RangeCovers(outer!, inner!)).toBe(expected);
  });

  it.each([
    [{ ok: true, stdout: 'not json', stderr: 'RAW_STDERR_SHOULD_NOT_LEAK', exitCode: 0 }],
    [{ ok: true, stdout: '{"values":[]}', stderr: '', exitCode: 0 }],
    [{ ok: true, stdout: '{"values":[["value"]]}', stderr: '', exitCode: 0, outputTruncated: true }],
  ] as const)('fails closed on unparseable, empty or truncated cell output %j', async (cliResult) => {
    const { port } = makeFakePort();
    port.runCli = async () => cliResult as never;
    const result = await callTool(port, 'read_cells', {
      spreadsheet: 'fixture-token', sheet: { sheet_id: 'sheet-fixture' }, range: 'A85:K85',
    });
    expect(result.reason_code).toBe('CLI_FAILED');
    noRawOutput(result);
  });

  it('refuses a write when the row readback is an empty matrix', async () => {
    const { port, state } = makeFakePort();
    port.runCli = async () => ({ ok: true, stdout: '{"values":[]}', stderr: '', exitCode: 0 }) as never;
    const result = await callTool(port, 'set_cell_image', {
      spreadsheet: 'fixture-token',
      sheet: { sheet_id: 'sheet-fixture' },
      cell: 'I92',
      row_range: 'A92:K92',
      expected_row_hash: rowHash([]),
      image_ref: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
      dry_run: true,
    });
    expect(result.reason_code).toBe('CLI_FAILED');
    expect(state.calls.some(call => call.argv.includes('+cells-set-image'))).toBe(false);
  });

  it.each([true, false])('verifies formats clearance by style readback (verified=%s)', async (verified) => {
    const { port, state } = makeFakePort();
    state.verifyFormats = verified;
    const base = {
      spreadsheet: 'fixture-token',
      sheet: { sheet_id: 'sheet-fixture' },
      range: 'I85',
      row_range: 'A85:K85',
      expected_row_hash: rowHash(identityRow),
      scope: 'formats',
    };
    const dryRun = await callTool(port, 'clear_cells', base);
    const write = await callTool(port, 'clear_cells', {
      ...base,
      dry_run: false,
      confirmation_token: dryRun.confirmation_token,
      confirm: true,
    });
    expect(write.ok).toBe(verified);
    if (verified) expect(write.verified).toBe(true);
    else expect(write.reason_code).toBe('VERIFY_FAILED');
    expect(state.calls.some(call =>
      call.argv.includes('+cells-get') && call.argv.includes('--include') &&
      call.argv.some(arg => arg.includes('style')))).toBe(true);
  });

  it.each([
    ['rich text', { rich_text: [{ type: 'text', text: 'kept', style: { bold: true } }] }, false],
    ['value wrapper', { value: { rich_text: [{ type: 'text', text: 'kept', format: { bold: true } }] } }, false],
    ['array cell', [{ type: 'text', text: 'kept', textStyle: { bold: true } }], false],
    ['empty styles', { value: [{ type: 'text', text: 'kept', style: {}, data_validation: null }] }, true],
  ] as const)('verifies nested formats clearance (%s)', async (_shape, readback, verified) => {
    const guarded = [identityRow[0].map((cell, index) => index === 8 ? readback : cell)];
    const { port } = makeFakePort((range, include) => ({
      values: range === 'I85' && include.includes('style') ? [[readback]] : guarded,
    }));
    const base = {
      spreadsheet: 'fixture-token',
      sheet: { sheet_id: 'sheet-fixture' },
      range: 'I85',
      row_range: 'A85:K85',
      expected_row_hash: rowHash(guarded),
      scope: 'formats',
    };
    const dryRun = await callTool(port, 'clear_cells', base);
    const write = await callTool(port, 'clear_cells', {
      ...base, dry_run: false, confirmation_token: dryRun.confirmation_token, confirm: true,
    });
    expect(write.ok).toBe(verified);
    expect(write.reason_code).toBe(verified ? 'OK' : 'VERIFY_FAILED');
    if (verified) expect(write.verified).toBe(true);
  });

  it('reports SETUP_REQUIRED without projecting a terminal identity and does not cache it', async () => {
    const { port, state } = makeFakePort();
    port.readAuth = async () => ({
      state: 'ready', identity_alias: null, scopes: [...FEISHU_LOCAL_REQUIRED_SCOPES], reason_code: 'SETUP_REQUIRED',
    });
    const status = await callTool(port, 'status', {});
    expect(status.reason_code).toBe('SETUP_REQUIRED');
    expect(status.identity_alias).toBeNull();
    const read = await callTool(port, 'read_cells', {
      spreadsheet: 'fixture-token', sheet: { sheet_id: 'sheet-fixture' }, range: 'A85:K85',
    });
    expect(read.reason_code).toBe('SETUP_REQUIRED');
    expect(state.calls).toHaveLength(0);
    port.readAuth = async () => ({ state: 'ready', identity_alias: 'Fixture User', scopes: [...FEISHU_LOCAL_REQUIRED_SCOPES] });
    const refreshed = await callTool(port, 'status', {});
    expect(refreshed.reason_code).toBe('OK');
  });

  it('does not let status loads from before or during setup restore stale authorization', async () => {
    const { port, state } = makeFakePort();
    const staleAuth: FeishuLocalAuthState = {
      state: 'missing', identity_alias: null, scopes: [], reason_code: 'NOT_AUTHORIZED',
    };
    const markStaleStarted: Array<() => void> = [];
    const releaseStale: Array<() => void> = [];
    const staleStarted = [0, 1].map(index => new Promise<void>(resolve => { markStaleStarted[index] = resolve; }));
    const staleGate = [0, 1].map(index => new Promise<void>(resolve => { releaseStale[index] = resolve; }));
    let markSetupStarted!: () => void;
    let releaseSetup!: () => void;
    const setupStarted = new Promise<void>(resolve => { markSetupStarted = resolve; });
    const setupGate = new Promise<void>(resolve => { releaseSetup = resolve; });
    let readAuthCalls = 0;
    port.readAuth = async () => {
      const index = readAuthCalls++;
      if (index < 2) {
        markStaleStarted[index]();
        await staleGate[index];
        return staleAuth;
      }
      return state.auth;
    };
    port.requestSetup = async (input) => {
      state.setupInputs.push(input);
      markSetupStarted();
      await setupGate;
      state.auth = { state: 'ready', identity_alias: 'Fixture User', scopes: [...FEISHU_LOCAL_REQUIRED_SCOPES] };
      return { ok: true };
    };

    const session = await createToolSession(port);
    try {
      const readArgs = {
        spreadsheet: 'fixture-token', sheet: { sheet_id: 'sheet-fixture' }, range: 'A85:K85',
      };
      const statusBeforeSetup = session.call('status', {});
      await staleStarted[0];
      const connectCall = session.call('connect', {});
      await setupStarted;
      const readDuringSetup = session.call('read_cells', readArgs);
      await staleStarted[1];
      releaseSetup();
      expect((await connectCall).ok).toBe(true);
      releaseStale[0]();
      releaseStale[1]();
      expect((await statusBeforeSetup).reason_code).toBe('NOT_AUTHORIZED');
      expect((await readDuringSetup).reason_code).toBe('NOT_AUTHORIZED');
      const readAfterSetup = await session.call('read_cells', readArgs);
      expect(readAfterSetup.ok).toBe(true);
      expect(readAfterSetup.reason_code).toBe('OK');
      expect(state.calls.some(call => call.argv.includes('+cells-get') && call.argv.includes('A85:K85'))).toBe(true);
    } finally {
      await session.close();
    }
  });

  it('fails closed when the Host has no interactive setup surface', async () => {
    const { port, state } = makeFakePort();
    const result = await callTool(port, 'connect', {}, () => undefined);
    expect(result.reason_code).toBe('SETUP_UNAVAILABLE');
    expect(state.setupInputs).toHaveLength(0);
    noRawOutput(result);
  });

  describe('one owner binding per tool operation', () => {
    const imageRef = 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png';
    const setImageBase = {
      spreadsheet: 'fixture-token',
      sheet: { sheet_id: 'sheet-fixture' },
      cell: 'I92',
      row_range: 'A92:K92',
      expected_row_hash: rowHash(identityRow),
      image_ref: imageRef,
    };
    const clearBase = {
      spreadsheet: 'fixture-token',
      sheet: { sheet_id: 'sheet-fixture' },
      range: 'I85',
      row_range: 'A85:K85',
      expected_row_hash: rowHash(identityRow),
      scope: 'content',
    };

    it('stops a clear cancelled during the guard read in the host runtime', async () => {
      const { port, state } = makeFakePort();
      const server = createFeishuLocalMcpServer({ port, getSessionId: () => undefined });
      try {
        const dryRun = parseToolPayload(await server.hostTools.call('clear_cells', clearBase));
        const controller = new AbortController();
        const originalRunCli = port.runCli;
        port.runCli = async invocation => {
          const result = await originalRunCli(invocation);
          if (invocation.argv.includes('+cells-get')) controller.abort();
          return result;
        };
        const before = state.calls.length;

        const result = await server.hostTools.call('clear_cells', {
          ...clearBase,
          dry_run: false,
          confirm: true,
          confirmation_token: dryRun.confirmation_token,
        }, controller.signal);

        expect(parseToolPayload(result)).toMatchObject({ ok: false, reason_code: 'CLI_FAILED', message: expect.stringContaining('cancelled') });
        expect(state.calls.slice(before).some(call => call.argv.includes('+cells-clear'))).toBe(false);
      } finally {
        await server.hostTools.close();
      }
    });

    it('cleans up an image handoff without dispatching a write cancelled over MCP', async () => {
      const { port, state } = makeFakePort();
      const session = await createToolSession(port);
      try {
        const dryRun = await session.call('set_cell_image', setImageBase);
        const controller = new AbortController();
        const originalResolve = port.resolveImage;
        port.resolveImage = async (ref, operation) => {
          const handoff = await originalResolve(ref, operation);
          controller.abort();
          return handoff;
        };
        state.cleanup.mockClear();
        const cleaned = new Promise<void>(resolve => {
          state.cleanup.mockImplementation(async () => resolve());
        });
        const before = state.calls.length;

        await expect(session.call('set_cell_image', {
          ...setImageBase,
          dry_run: false,
          confirmation_token: dryRun.confirmation_token,
        }, controller.signal)).rejects.toThrow();
        await cleaned;

        expect(state.cleanup).toHaveBeenCalledTimes(1);
        expect(state.calls.slice(before).some(call => call.argv.includes('+cells-set-image'))).toBe(false);
      } finally {
        await session.close();
      }
    });

    it('rejects a set_cell_image write when the owner changes during image handoff', async () => {
      const { port, state } = makeFakePort();
      const dryRun = await callTool(port, 'set_cell_image', setImageBase);
      const token = dryRun.confirmation_token as string;
      const originalResolve = port.resolveImage;
      port.resolveImage = async (ref, operation) => {
        state.ownerKey = 'owner-b';
        return originalResolve(ref, operation);
      };
      const before = state.calls.length;

      const write = await callTool(port, 'set_cell_image', {
        ...setImageBase,
        dry_run: false,
        confirmation_token: token,
        verify: false,
      });
      expect(write.reason_code).toBe('SETUP_REQUIRED');
      expect(state.calls.slice(before).some(call =>
        call.argv.includes('+cells-set-image') && !call.argv.includes('--dry-run'))).toBe(false);
    });

    it('rejects a confirmation token issued for a different owner', async () => {
      const { port, state } = makeFakePort();
      const dryRun = await callTool(port, 'set_cell_image', setImageBase);
      const token = dryRun.confirmation_token as string;
      state.ownerKey = 'owner-b';
      const before = state.calls.length;

      const write = await callTool(port, 'set_cell_image', {
        ...setImageBase,
        dry_run: false,
        confirmation_token: token,
        verify: false,
      });
      expect(write.reason_code).toBe('CONFIRMATION_REQUIRED');
      expect(state.calls.slice(before).some(call =>
        call.argv.includes('+cells-set-image') && !call.argv.includes('--dry-run'))).toBe(false);
    });

    it.each([
      ['set_cell_image', '+cells-set-image', setImageBase],
      ['clear_cells', '+cells-clear', clearBase],
    ] as const)('requires a fresh %s confirmation after Feishu reauthorization', async (name, command, input) => {
      const { port, state } = makeFakePort();
      const preview = await callTool(port, name, input);
      expect(preview.ok).toBe(true);
      state.loginGeneration = 'login-b';
      const before = state.calls.length;
      const writeInput = { ...input, dry_run: false, verify: false, ...(name === 'clear_cells' ? { confirm: true } : {}) };

      const stale = await callTool(port, name, { ...writeInput, confirmation_token: preview.confirmation_token });
      expect(stale.reason_code).toBe('CONFIRMATION_REQUIRED');
      expect(state.calls.slice(before).some(call => call.argv.includes(command))).toBe(false);

      const fresh = await callTool(port, name, input);
      expect(fresh.ok).toBe(true);
      await expect(callTool(port, name, { ...writeInput, confirmation_token: fresh.confirmation_token }))
        .resolves.toMatchObject({ ok: true });
    });

    it.each(['owner', 'Feishu login'] as const)('rejects a clear_cells write when the %s changes during the row read', async (binding) => {
      const { port, state } = makeFakePort();
      const dryRun = await callTool(port, 'clear_cells', clearBase);
      const token = dryRun.confirmation_token as string;
      const originalRunCli = port.runCli;
      port.runCli = async (invocation) => {
        if (invocation.argv.includes('+cells-get')) {
          if (binding === 'owner') state.ownerKey = 'owner-b';
          else state.loginGeneration = 'login-b';
        }
        return originalRunCli(invocation);
      };
      const before = state.calls.length;

      const write = await callTool(port, 'clear_cells', {
        ...clearBase,
        dry_run: false,
        confirm: true,
        confirmation_token: token,
        verify: false,
      });
      expect(write.reason_code).toBe('SETUP_REQUIRED');
      expect(state.calls.slice(before).some(call =>
        call.argv.includes('+cells-clear') && !call.argv.includes('--dry-run'))).toBe(false);
    });

    it('rejects a read_cells result when the owner changes during readiness', async () => {
      const { port, state } = makeFakePort();
      const originalReadAuth = port.readAuth;
      port.readAuth = async (operation) => {
        state.ownerKey = 'owner-b';
        return originalReadAuth(operation);
      };

      const result = await callTool(port, 'read_cells', {
        spreadsheet: 'fixture-token',
        sheet: { sheet_id: 'sheet-fixture' },
        range: 'A85:K85',
      });
      expect(result.reason_code).toBe('SETUP_REQUIRED');
      expect(state.calls).toHaveLength(0);
    });

    it('cleans up the image handoff when the owner changes before the post-await check', async () => {
      const { port, state } = makeFakePort();
      const originalResolve = port.resolveImage;
      port.resolveImage = async (ref, operation) => {
        const handoff = await originalResolve(ref, operation);
        operation?.assertCurrent();
        state.ownerKey = 'owner-b';
        return handoff;
      };

      const result = await callTool(port, 'set_cell_image', setImageBase);
      expect(result.reason_code).toBe('SETUP_REQUIRED');
      expect(state.cleanup).toHaveBeenCalledTimes(1);
      expect(state.calls.some(call => call.argv.includes('+cells-set-image'))).toBe(false);
    });

    it.each(['preview', 'write'] as const)('checks the operation binding after cleanup before returning the %s result', async (mode) => {
      const { port, state } = makeFakePort();
      const input = mode === 'preview' ? setImageBase : {
        ...setImageBase,
        dry_run: false,
        confirmation_token: (await callTool(port, 'set_cell_image', setImageBase)).confirmation_token,
      };
      const lifecycle: string[] = [];
      const binding = port.bindOperation?.('write');
      if (!binding) throw new Error('missing fixture binding');
      port.bindOperation = () => ({
        ...binding,
        assertCurrent: () => {
          binding.assertCurrent();
          lifecycle.push('owner check');
        },
      });
      state.cleanup.mockClear().mockImplementation(async () => {
        await Promise.resolve();
        lifecycle.push('cleanup complete');
      });

      const result = await callTool(port, 'set_cell_image', input);

      expect(result.ok).toBe(true);
      expect(state.cleanup).toHaveBeenCalledTimes(1);
      expect(lifecycle.slice(-2)).toEqual(['cleanup complete', 'owner check']);
    });

    it('accepts a style-inclusive row fingerprint for both write guards', async () => {
      const { port, state } = makeFakePort();
      state.styleProjection = true;
      const styleRead = await callTool(port, 'read_cells', {
        spreadsheet: 'fixture-token',
        sheet: { sheet_id: 'sheet-fixture' },
        range: 'A92:K92',
        include: ['style'],
      });
      expect(styleRead.ok).toBe(true);
      expect(styleRead.row_hash).toBe(rowHash(identityRow));

      const setImage = await callTool(port, 'set_cell_image', {
        ...setImageBase,
        expected_row_hash: styleRead.row_hash,
      });
      expect(setImage.reason_code).toBe('OK');

      const clearRead = await callTool(port, 'read_cells', {
        spreadsheet: 'fixture-token',
        sheet: { sheet_id: 'sheet-fixture' },
        range: 'A85:K85',
        include: ['style'],
      });
      expect(clearRead.row_hash).toBe(rowHash(identityRow));
      const clear = await callTool(port, 'clear_cells', {
        ...clearBase,
        expected_row_hash: clearRead.row_hash,
        dry_run: true,
      });
      expect(clear.reason_code).toBe('OK');
    });
  });

  it('normalizes metadata without losing structured cell content', () => {
    const text = { type: 'text', text: 'fixture label' };
    const image = { type: 'embed-image', file_token: 'fixture-image-token' };
    const cellsWithMetadata = [[
      { value: { value: text.text, rich_text: [{ style: { bold: true }, ...text }] }, style: { wrap: true } },
      { value: null, ...image, comment: 'fixture comment' },
      { value: 'plain label', style: { italic: true } },
    ]];
    const content = [[
      { rich_text: [text], value: text.text },
      { ...image, value: null },
      'plain label',
    ]];

    expect(canonicalCellProjection(cellsWithMetadata)).toEqual(content);
    expect(rowHash(cellsWithMetadata)).toBe(rowHash(content));
    expect(sameCanonicalCellValues(cellsWithMetadata, content)).toBe(true);
  });

  it('preserves metadata-like names inside opaque cell payloads', () => {
    const data = {
      style: { bold: true },
      nested: { value: 'opaque value', formula: 'opaque formula' },
    };
    const styled = [[{ value: { data, style: { italic: true } }, style: { wrap: true } }]];
    const content = [[{ data }]];

    expect(canonicalCellProjection(styled)).toEqual(content);
    expect(rowHash(styled)).toBe(rowHash(content));
    expect(sameCanonicalCellValues(styled, content)).toBe(true);
  });

  it('uses the styled rich-text fingerprint for both write guards', async () => {
    const spreadsheet = 'fixture-token';
    const sheet = { sheet_id: 'sheet-fixture' };
    const rowRange = 'A92:B92';
    const textRun = { type: 'text', text: 'identity' };
    const imageRun = { type: 'embed-image', image_token: 'fixture-image-token' };
    const styledRuns = [
      { text: textRun.text, style: { bold: true }, type: textRun.type },
      { image_token: imageRun.image_token, type: imageRun.type },
    ];
    let currentRuns = [textRun, imageRun];
    const { port } = makeFakePort((_range, include) => ({
      values: [[{ rich_text: include.includes('style') ? styledRuns : currentRuns }, null]],
    }));
    const read = await callTool(port, 'read_cells', { spreadsheet, sheet, range: rowRange, include: ['style'] });
    expect(read.ok).toBe(true);
    const guard = { spreadsheet, sheet, row_range: rowRange, expected_row_hash: read.row_hash, dry_run: true };
    const imageArgs = {
      ...guard, cell: 'B92', image_ref: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
    };
    const clearArgs = { ...guard, range: 'B92' };
    expect((await callTool(port, 'set_cell_image', imageArgs)).reason_code).toBe('OK');
    expect((await callTool(port, 'clear_cells', clearArgs)).reason_code).toBe('OK');

    for (const changedRuns of [
      [{ ...textRun, text: 'different identity' }, imageRun],
      [textRun, { ...imageRun, image_token: 'fixture-other-image' }],
      [imageRun, textRun],
    ]) {
      currentRuns = changedRuns;
      expect((await callTool(port, 'set_cell_image', imageArgs)).reason_code).toBe('ROW_CHANGED');
      expect((await callTool(port, 'clear_cells', clearArgs)).reason_code).toBe('ROW_CHANGED');
    }
  });
});
