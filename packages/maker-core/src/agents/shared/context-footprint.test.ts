import { describe, expect, it } from 'vitest';
import {
  buildStartupContextFootprint,
  deriveContextSessionMode,
  measureContextBlocks,
  measureMcpToolListBytes,
  measureUtf8Bytes,
} from './context-footprint.js';
import {
  CONTEXT_CAPABILITY_ENGINES,
  CONTEXT_CAPABILITY_MATRIX,
  CONTEXT_SESSION_TYPES,
  lookupContextCapability,
} from './context-capability-matrix.js';

describe('context-footprint', () => {
  it('measures UTF-8 bytes accurately for ASCII and CJK blocks while omitting empty entries', () => {
    const measured = measureContextBlocks([
      ['plugins', '插件花名册'],
      ['empty', '   \n\t  '],
      ['host', 'hello'],
      ['profile', 'a'],
      ['profile', 'bb'],
    ]);
    expect(measured.blocks).toEqual({
      host: 5,
      plugins: measureUtf8Bytes('插件花名册'),
      profile: 3,
    });
    expect(measured.totalBytes).toBe(5 + measureUtf8Bytes('插件花名册') + 3);
    expect(Object.keys(measured.blocks)).toEqual(['host', 'plugins', 'profile']);
  });

  it('measures MCP tools/list JSON payload bytes deterministically', () => {
    const tools = [
      {
        name: 'ghost_list',
        description: 'List installed plugins',
        inputSchema: { type: 'object', properties: {} },
      },
    ];
    const measured = measureMcpToolListBytes(tools);
    expect(measured.toolCount).toBe(1);
    expect(measured.descriptionBytes).toBe(measureUtf8Bytes('List installed plugins'));
    expect(measured.schemaBytes).toBe(measureUtf8Bytes(JSON.stringify(tools[0]!.inputSchema)));
    expect(measured.totalBytes).toBe(measureUtf8Bytes(JSON.stringify(tools)));
  });

  it('builds numeric-only startup context footprint without leaking raw prompt text', () => {
    const secret = 'TOP_SECRET_USER_PROMPT_BODY';
    const footprint = buildStartupContextFootprint({
      engine: 'codex',
      sessionMode: deriveContextSessionMode({}),
      systemBlocks: {
        userPrompt: secret,
        ghostRoster: '<ghost-roster/>',
      },
      mcpServerNames: ['cindy_helper', 'cindy', 'cindy'],
      disabledMcpServerCount: 2,
      turnAttachmentBlocks: { directories: '' },
    });
    expect(JSON.stringify(footprint)).not.toContain(secret);
    expect(footprint).toEqual({
      engine: 'codex',
      sessionMode: 'ordinary',
      systemTotalBytes: measureUtf8Bytes(secret) + measureUtf8Bytes('<ghost-roster/>'),
      systemBlocks: {
        ghostRoster: measureUtf8Bytes('<ghost-roster/>'),
        userPrompt: measureUtf8Bytes(secret),
      },
      mcpServerCount: 2,
      mcpServerNames: ['cindy', 'cindy_helper'],
      disabledMcpServerCount: 2,
      turnAttachmentTotalBytes: 0,
      turnAttachmentBlocks: {},
    });
  });
});

describe('CONTEXT_CAPABILITY_MATRIX', () => {
  it('covers every Engine × Session Type cell with consistent pull-path and worker-bridge invariants', () => {
    expect(CONTEXT_CAPABILITY_MATRIX).toHaveLength(
      CONTEXT_CAPABILITY_ENGINES.length * CONTEXT_SESSION_TYPES.length,
    );
    for (const engine of CONTEXT_CAPABILITY_ENGINES) {
      for (const sessionType of CONTEXT_SESSION_TYPES) {
        const row = lookupContextCapability(engine, sessionType);
        expect(row.mountsOrcaWorkerBridge).toBe(sessionType === 'orca-worker');
        if (sessionType === 'review' || sessionType === 'remote-ssh' || sessionType === 'local-app') {
          expect(row.hasCindyHelper).toBe('no');
        } else if (engine === 'acp') {
          expect(row.hasCindyHelper).toBe('conditional');
        }
      }
    }
    expect(lookupContextCapability('codex', 'ordinary').toolLoadingMode).toBe('inline-all');
    expect(lookupContextCapability('claude-code', 'ordinary').toolLoadingMode).toBe('deferred-supported');
    expect(lookupContextCapability('pi', 'ordinary').toolLoadingMode).toBe('gateway-2tool');
    expect(lookupContextCapability('acp', 'ordinary').toolLoadingMode).toBe('catalog-or-native');
  });
});
