import { AsyncLocalStorage } from 'node:async_hooks';
import { fork } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  createLiziMcpProviders,
  DocsPathError,
  getLiziMcpSessionContext,
  type DocsPdfRenderInput,
  type DocsPdfRenderOutput,
  type LiziMcpProvider,
  type LiziMcpSessionContext,
  type ReadXlsxSheetFn,
  type ToolCallAuthorizer,
  type WriteDocsOutputFn,
} from '@cindy/mcps';
import {
  createDocsOutputWriter,
  type DocsOutputWriterChildLike,
} from '../../../desktop/src/main/doc-tools/docsOutputWriterCore.js';
import {
  createReadXlsxSheetExecutor,
  type ReadSheetProcessChildLike,
} from '../../../desktop/src/main/doc-tools/readSheetProcessCore.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createPluginRegistry, type PluginRegistry } from '../../../desktop/src/main/maker-host/plugins/index.js';
import { getPluginHostToolCaller } from '../../../desktop/src/main/mcp-integrations/hostToolCaller.js';
import { gateBuiltinMcpProviders } from '../../../desktop/src/main/mcp-integrations/provider-gate.js';
import { holdError, holdRefusal, type ProfileHold } from '../agent/profile-hold.js';
import type { createPlatformClientBridge } from '../platform/client-bridge.js';
import { createHostReviewPdf } from './review/pdf.js';

const DOCS_WRITE_TOOLS = new Set(['make_docx', 'make_pptx', 'make_xlsx', 'render_pdf']);

const DOCS_PDF_DESKTOP_REQUIRED_MESSAGE =
  'render_pdf 需要打开并连接 Cindy 桌面版窗口来渲染 PDF；当前未连接到桌面版，请打开 Cindy 桌面版后重试（make_docx、make_pptx、make_xlsx、read_sheet、inspect_pdf 可在无桌面时直接使用）。';

const docsOutputWorkerEntry = new URL(
  import.meta.url.endsWith('.ts')
    ? '../../../desktop/src/main/doc-tools/docsOutputWriterUtilityProcess.ts'
    : './docs-output-writer.cjs',
  import.meta.url,
);

function forkHostDocsOutputWriter(rootDir: string): DocsOutputWriterChildLike {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL'] as const) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.CINDY_DOCS_WRITER_NODE_IPC = '1';
  const scriptPath = fileURLToPath(docsOutputWorkerEntry);
  const execArgv = scriptPath.endsWith('.ts') ? ['--import', import.meta.resolve('tsx')] : [];
  const child = fork(scriptPath, [], {
    cwd: rootDir,
    env,
    execArgv,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    serialization: 'advanced',
  });
  return {
    postMessage(message: unknown) {
      if (child.connected) child.send(message as Parameters<typeof child.send>[0]);
    },
    on(event: 'message' | 'exit' | 'error', listener: (...args: any[]) => void) {
      child.on(event, listener);
    },
    kill() {
      return child.kill();
    },
    stderr: child.stderr,
  };
}

const readSheetWorkerEntry = new URL(
  import.meta.url.endsWith('.ts')
    ? '../../../desktop/src/main/doc-tools/readSheetUtilityProcess.ts'
    : './read-sheet.mjs',
  import.meta.url,
);

function forkHostReadSheetProcess(): ReadSheetProcessChildLike {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL'] as const) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.CINDY_READ_SHEET_NODE_IPC = '1';
  const scriptPath = fileURLToPath(readSheetWorkerEntry);
  const execArgv = [
    '--max-old-space-size=128',
    '--max-semi-space-size=8',
    ...(scriptPath.endsWith('.ts') ? ['--import', import.meta.resolve('tsx')] : []),
  ];
  const child = fork(scriptPath, [], {
    cwd: os.tmpdir(),
    env,
    execArgv,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    serialization: 'advanced',
  });
  return {
    postMessage(message: unknown) {
      if (child.connected) child.send(message as Parameters<typeof child.send>[0]);
    },
    on(event: 'message' | 'exit' | 'error', listener: (...args: any[]) => void) {
      if (event === 'exit') child.on('exit', (code, signal) => listener(code ?? (signal ? 1 : 0)));
      else child.on(event, listener);
    },
    kill() {
      return child.kill();
    },
    stderr: child.stderr,
  };
}

export interface HostBuiltinDocsPorts {
  current(): boolean;
  profileHold(): ProfileHold | null;
  profileHoldGeneration(): number;
  onProfileHold?(listener: () => void): () => void;
  isSharedGuest(sessionId: string | undefined): boolean;
  isCallerBlocked?: (sessionId: string | undefined) => boolean;
  platformClient(): Pick<ReturnType<typeof createPlatformClientBridge>, 'renderDocsPdf'> | null;
  reviewPdf?: Pick<ReturnType<typeof createHostReviewPdf>, 'inspector'>;
  writeDocsOutput?: WriteDocsOutputFn;
  readXlsxSheet?: ReadXlsxSheetFn;
  getPluginRegistry?: () => PluginRegistry;
}

export function createHostBuiltinDocsProvider(ports: HostBuiltinDocsPorts): {
  providers: LiziMcpProvider[];
  close(): Promise<void>;
} {
  const lifetime = new AbortController();
  const activeCallSession = new AsyncLocalStorage<string | undefined>();
  let closed = false;
  const active = () => !closed && !lifetime.signal.aborted && ports.current();
  const isBlockedCaller = (sessionId: string | undefined) =>
    Boolean(sessionId && (ports.isSharedGuest(sessionId) || ports.isCallerBlocked?.(sessionId)));
  const baseWriteDocsOutput = ports.writeDocsOutput ?? createDocsOutputWriter(forkHostDocsOutputWriter);
  const readXlsxSheet = ports.readXlsxSheet ?? createReadXlsxSheetExecutor(forkHostReadSheetProcess);
  const getPluginRegistry = ports.getPluginRegistry ?? createPluginRegistry;
  const ownedPdfRuntime = ports.reviewPdf ? null : createHostReviewPdf();
  const pdfRuntime = ports.reviewPdf ?? ownedPdfRuntime!;

  function assertPluginCurrent(plugin = getPluginHostToolCaller()): boolean {
    if (!plugin) return true;
    try {
      plugin.assertCurrent();
      return true;
    } catch {
      return false;
    }
  }

  function withOperationScope<T>(
    requireWritable: boolean,
    run: (signal: AbortSignal, isCurrent: () => boolean, assertCurrent: () => void) => Promise<T>,
    abortOnHold = requireWritable,
  ): Promise<T> {
    const db = getCurrentDbClientSnapshot();
    const holdGen = ports.profileHoldGeneration();
    const plugin = getPluginHostToolCaller();
    const sessionId = activeCallSession.getStore() ?? getLiziMcpSessionContext()?.sessionId;
    const isCurrent = () => {
      if (!active()) return false;
      if (db !== null && db !== getCurrentDbClientSnapshot()) return false;
      if (!assertPluginCurrent(plugin)) return false;
      if (isBlockedCaller(sessionId)) return false;
      if (abortOnHold && (ports.profileHold() !== null || ports.profileHoldGeneration() !== holdGen)) return false;
      return true;
    };
    const assertCurrent = () => {
      if (!active() || (db !== null && db !== getCurrentDbClientSnapshot())) {
        throw new Error('OWNER_SCOPE_CHANGED');
      }
      if (!assertPluginCurrent(plugin)) {
        throw new Error('OWNER_SCOPE_CHANGED');
      }
      if (isBlockedCaller(sessionId)) {
        throw new Error('PERMISSION_DENIED');
      }
      if (abortOnHold) {
        const held = ports.profileHold();
        if (held) throw holdError(held);
        if (ports.profileHoldGeneration() !== holdGen) {
          throw new Error('Host profile changed while document operation was in progress');
        }
      }
    };
    assertCurrent();
    const opAbort = new AbortController();
    const onLifetimeAbort = () => opAbort.abort(new Error('OWNER_SCOPE_CHANGED'));
    lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });
    const offHold = abortOnHold
      ? ports.onProfileHold?.(() => {
          const held = ports.profileHold();
          opAbort.abort(held ? holdError(held) : new Error('HOST_PROFILE_HELD'));
        })
      : undefined;
    return run(opAbort.signal, isCurrent, assertCurrent).finally(() => {
      lifetime.signal.removeEventListener('abort', onLifetimeAbort);
      offHold?.();
    });
  }

  const authorizeCall: ToolCallAuthorizer = async (call) => {
    const plugin = getPluginHostToolCaller();
    if (!active() || !assertPluginCurrent(plugin)) {
      return { ok: false, errorCode: 'OWNER_SCOPE_CHANGED', message: 'Host account changed.' };
    }
    if (isBlockedCaller(call.sessionId)) {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: '当前会话无权使用文档工具。' };
    }
    const writes = DOCS_WRITE_TOOLS.has(call.tool);
    if (writes) {
      const held = ports.profileHold();
      if (held) {
        const { code: errorCode, ...detail } = holdRefusal(held);
        return { ok: false, errorCode, ...detail };
      }
    }
    const db = getCurrentDbClientSnapshot();
    const holdGen = ports.profileHoldGeneration();
    const assertScope = () => {
      if (!active() || (db !== null && db !== getCurrentDbClientSnapshot()) || !assertPluginCurrent(plugin)) {
        throw new Error('OWNER_SCOPE_CHANGED');
      }
      if (isBlockedCaller(call.sessionId)) {
        throw new Error('PERMISSION_DENIED');
      }
      if (writes) {
        const held = ports.profileHold();
        if (held) throw holdError(held);
        if (ports.profileHoldGeneration() !== holdGen) {
          throw new DocsPathError('PATH_NOT_ALLOWED', '资料控制权已变更，已停止写入文档。', '请等资料交还 Host 后重试。');
        }
      }
    };
    return {
      ok: true,
      run: async (operation) => activeCallSession.run(call.sessionId, async () => {
        assertScope();
        const result = await operation();
        if (!writes) assertScope();
        return result;
      }),
    };
  };

  const writeDocsOutput: WriteDocsOutputFn = (input) =>
    withOperationScope(true, (signal, isCurrent) => {
      const callerCurrent = input.isCurrent;
      return baseWriteDocsOutput({
        ...input,
        signal,
        isCurrent: () => isCurrent() && callerCurrent?.() !== false,
      });
    });

  const renderHtmlToPdf = (input: DocsPdfRenderInput): Promise<DocsPdfRenderOutput> =>
    withOperationScope(true, async (signal, _isCurrent, assertCurrent) => {
      const platform = ports.platformClient();
      if (!platform) {
        throw Object.assign(new Error(DOCS_PDF_DESKTOP_REQUIRED_MESSAGE), { code: 'DOCS_PDF_DESKTOP_REQUIRED' });
      }
      const rendered = await platform.renderDocsPdf(input, signal);
      assertCurrent();
      return rendered;
    });

  const inspectPdf = (input: {
    data: Uint8Array;
    pages: number[];
    maxPages: number;
    previewChars: number;
    timeoutMs: number;
  }) =>
    withOperationScope(false, async (signal, _isCurrent, assertCurrent) => {
      const result = await pdfRuntime.inspector(signal, assertCurrent)(input);
      assertCurrent();
      return result;
    }, true);

  const rawProviders = createLiziMcpProviders({
    enabled: ['cindy_docs'],
    docs: {
      logger: createLogger('mcp/cindy_docs'),
      writeDocsOutput,
      renderHtmlToPdf,
      inspectPdf,
      readXlsxSheet,
      authorizeCall,
    },
  });

  const providers = gateBuiltinMcpProviders(rawProviders, getPluginRegistry).map((provider) => {
    const prevIsEnabled = provider.isEnabled;
    return {
      ...provider,
      isEnabled: (ctx: LiziMcpSessionContext) => {
        if (!active()) return false;
        if (ctx.sessionId && ports.isSharedGuest(ctx.sessionId)) return false;
        return prevIsEnabled ? prevIsEnabled(ctx) : true;
      },
    };
  });

  let disposingPdf: Promise<void> | null = null;
  return {
    providers,
    close() {
      if (!closed) {
        closed = true;
        lifetime.abort(new Error('OWNER_SCOPE_CHANGED'));
      }
      if (!ownedPdfRuntime) return Promise.resolve();
      disposingPdf ??= ownedPdfRuntime.dispose();
      return disposingPdf;
    },
  };
}
