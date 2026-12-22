import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';

import { createLiziMcpProviders } from '../providers.js';
import type { LiziMcpSessionContext } from '../types.js';

const loadExcel = vi.hoisted(() => vi.fn());
const loadGenerator = vi.hoisted(() => vi.fn());
vi.mock('pptxgenjs', async importOriginal => {
  loadGenerator('pptxgenjs');
  return importOriginal();
});
vi.mock('jszip', async importOriginal => {
  loadGenerator('jszip');
  return importOriginal();
});
vi.mock('docx', async importOriginal => {
  loadGenerator('docx');
  return importOriginal();
});
vi.mock('exceljs', async importOriginal => {
  loadExcel();
  return importOriginal();
});

const ctx: LiziMcpSessionContext = {
  agentKind: 'claude-code',
  workingDir: '/tmp/does-not-matter',
  sessionId: 'sess-42',
};

describe('createLiziMcpProviders — cindy_docs', () => {
  it('没传 docs deps 时不注册', () => {
    const names = createLiziMcpProviders({}).map((p) => p.name);
    expect(names).not.toContain('cindy_docs');
  });

  it('传了 docs deps(即使是空对象)就注册', () => {
    const names = createLiziMcpProviders({ docs: {} }).map((p) => p.name);
    expect(names).toContain('cindy_docs');
  });

  it('enabled 白名单不含 cindy_docs 时被筛掉', () => {
    const names = createLiziMcpProviders({ docs: {}, enabled: ['cindy_helper'] }).map(
      (p) => p.name,
    );
    expect(names).not.toContain('cindy_docs');
  });

  it('provider 没有自带 isEnabled 门控(启停由 host 的 plugin registry 包一层)', () => {
    const provider = createLiziMcpProviders({
      docs: { writeDocsOutput: async () => undefined },
    }).find((p) => p.name === 'cindy_docs')!;
    expect(provider.isEnabled).toBeUndefined();
  });

  it('toClaudeSdkConfig 产出可实例化的 sdk server,并绑定会话 ctx', async () => {
    const provider = createLiziMcpProviders({
      docs: { writeDocsOutput: async () => undefined },
    }).find((p) => p.name === 'cindy_docs')!;
    const config = provider.toClaudeSdkConfig(ctx) as {
      type: string;
      name: string;
      instance: { connect: (t: unknown) => Promise<void> };
    };
    expect(config.type).toBe('sdk');
    expect(config.name).toBe('cindy_docs');

    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'docs-provider-test', version: '0.0.0' });
    await Promise.all([config.instance.connect(serverTx), client.connect(clientTx)]);
    const { tools } = await client.listTools();
    expect(loadExcel).not.toHaveBeenCalled();
    expect(loadGenerator).not.toHaveBeenCalled();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'make_docx',
      'make_pptx',
      'make_xlsx',
      'read_sheet',
    ]);
    const pptx = tools.find((t) => t.name === 'make_pptx');
    expect(pptx?.description ?? '').toContain('PPT');
  });

  it('ctx 的 getSessionContext 被透传:归属由每次调用现解析,而不是建 server 时冻结', async () => {
    const getSessionContext = vi.fn(() => undefined);
    const provider = createLiziMcpProviders({ docs: {} }).find((p) => p.name === 'cindy_docs')!;
    const config = provider.toClaudeSdkConfig({ ...ctx, getSessionContext }) as {
      instance: { connect: (t: unknown) => Promise<void> };
    };
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'docs-ctx-test', version: '0.0.0' });
    await Promise.all([config.instance.connect(serverTx), client.connect(clientTx)]);

    const result = await client.callTool({
      name: 'read_sheet',
      arguments: { path: 'a.csv' },
    });
    const body = JSON.parse(
      (result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as Record<string, unknown>;
    expect(body.errorCode).toBe('NO_SESSION_CONTEXT');
    expect(getSessionContext).toHaveBeenCalled();
    const hostTools = provider.toHostTools!({ ...ctx, getSessionContext });
    const hostResult = await hostTools.call('read_sheet', { path: 'a.csv' });
    expect(JSON.parse(hostResult.content[0].type === 'text' ? hostResult.content[0].text : '{}').errorCode).toBe('NO_SESSION_CONTEXT');
    await hostTools.close();
  });

  it('render_pdf / inspect_pdf 的注册取决于 host 是否注入了对应回调', async () => {
    const HOST_GATED = ['render_pdf', 'inspect_pdf'] as const;
    async function gatedToolNames(deps: Parameters<typeof createLiziMcpProviders>[0]['docs']) {
      const provider = createLiziMcpProviders({ docs: deps }).find(
        (p) => p.name === 'cindy_docs',
      )!;
      const config = provider.toClaudeSdkConfig(ctx) as {
        instance: { connect: (t: unknown) => Promise<void> };
      };
      const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'docs-render-gate', version: '0.0.0' });
      await Promise.all([config.instance.connect(serverTx), client.connect(clientTx)]);
      const { tools } = await client.listTools();
      return tools
        .map((t) => t.name)
        .filter((name): name is (typeof HOST_GATED)[number] =>
          (HOST_GATED as readonly string[]).includes(name),
        )
        .sort();
    }

    expect(await gatedToolNames({})).toEqual([]);
    expect(
      await gatedToolNames({
        writeDocsOutput: async () => undefined,
        renderHtmlToPdf: async () => ({ buffer: Buffer.alloc(0), fontsReady: true }),
      }),
    ).toEqual(['render_pdf']);
    expect(
      await gatedToolNames({ inspectPdf: async () => ({ numPages: 0, pagesInspected: 0, pages: [] }) }),
    ).toEqual(['inspect_pdf']);
  });
});
