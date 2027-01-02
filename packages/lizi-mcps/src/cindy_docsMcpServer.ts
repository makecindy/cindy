import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { DocsToolRegistry, type DocsToolResult } from './cindy_docsToolRegistry.js';
import { errorPayload } from './cindy-docs/_payload.js';
import {
  registerInspectPdfTool,
  registerMakeDocxTool,
  registerMakePptxTool,
  registerMakeXlsxTool,
  registerReadSheetTool,
  registerRenderPdfTool,
} from './cindy-docs/index.js';
import type { DocsMcpDeps, DocsMcpSessionCtx } from './cindy-docs/types.js';
import { createScopedSessionContextProxy, getLiziMcpSessionContext, resolveLiziMcpSessionContext, runWithLiziMcpSessionContext } from './session-context.js';
import { logToolResultErrorCode } from './tool-error-telemetry.js';
import type { LiziMcpLogger } from './types.js';
import type { HostToolMcpServer, HostToolRuntime } from './host-tool-runtime.js';

const D_COMMON_TAIL =
  ' 全部能力零系统依赖,不需要用户预先装 LibreOffice / Office 或任何外部程序。' +
  '输入输出路径默认落在当前任务的工作目录内(建议放 documents/,文件名用「日期-主题」)。' +
  '工作目录外的路径会按当前任务权限放行、审阅或请用户确认,不会悄悄失败。' +
  '错误码:`PATH_NOT_ALLOWED` 路径越界或未获授权;`FILE_EXISTS` 目标已存在(确认覆盖再加 overwrite:true);' +
  '`ATOMIC_PUBLISH_UNSUPPORTED` 当前输出位置无法安全地原子防覆盖发布;' +
  '`NOT_A_FILE` 输入找不到;`NO_SESSION_CONTEXT` 本次调用没绑定工作目录。';

const D_DESIGN_CORE =
  ' 【动手前先定版式】选定一套字号层级、一组配色、统一的留白与对齐,把真实内容填进去' +
  '看层级立不立得住,再开始产出。跳过这一步就是「纯白一片只有字」的来源。';

const D_DESIGN_VIA_HTML =
  D_DESIGN_CORE +
  '**调本工具之前必须先做这一步,不是可选项**:在 `tmp/` 写一份自包含 HTML 设计稿' +
  '(样式内联)把版式落定,把真实内容填进去逐屏/逐页看一遍,再对着它还原成本工具的' +
  '结构化参数 —— 每一页/每一节用哪种版式、标题与正文的层级关系、表格怎么分栏、' +
  '哪里该留白,都在设计稿里定完再动手。' +
  '**这是你自己的工序,用户看不到也不该看到** —— 不要把设计稿发给他、不要问他' +
  '「要不要先看草稿」、不要把 `tmp/` 路径念给他听,他只收 `documents/` 里的成品。' +
  '设计稿只用来定版式,不要试图把 HTML 整份转成目标格式。' +
  '视觉验收 HTML 设计稿时用 cindy_browser 的 action:"render"(传 htmlPath)离屏截图,不要在 shell 里用 Google Chrome --headless 截图。';

const D_DESIGN_PDF =
  D_DESIGN_CORE +
  'PDF 的 HTML 就是版式本身,按目标纸张(A4 / Letter)一次写到位再渲染;需要先看视觉效果时用 cindy_browser 的 action:"render"(传 htmlPath)离屏截图,不要在 shell 里用 Google Chrome --headless。';

const D_DESIGN_DOCX =
  D_DESIGN_CORE +
  'Word 的版式由本工具的内置样式排,不需要另写 HTML 设计稿 —— 设计功夫花在能传进来的地方:' +
  'markdown 的标题层级要真的分出主次(不要通篇二级标题)、长段落切分、该用表格的地方用表格而不是罗列、' +
  '按内容气质选 theme(正式选 navy、日常选 light)、正式文档给 title + subtitle 出封面。';

const TOP_LEVEL_DESCRIPTIONS: Record<string, string> = {
  make_pptx:
    '做 PPT 演示文稿(.pptx)。用户说「做个 PPT / 幻灯片 / 汇报稿 / slides / deck」时用这个,' +
    '传 slides 数组直接出真文件,自带封面/分节/内容三套版式与配色主题。' +
    '不要去找 python-pptx 之类的外部库,也不要只给文字大纲。' +
    D_DESIGN_VIA_HTML,
  make_docx:
    '做 Word 文档(.docx)。用户说「做个 Word / 文档 / 报告 / 说明书」且需要对方可编辑时用这个,' +
    '内容整理成 Markdown 传进来,标题层级、表格、封面会自动排好。' +
    D_DESIGN_DOCX,
  make_xlsx:
    '做 Excel 表格(.xlsx)。用户说「做个表 / 表格 / Excel / 统计表」时用这个,传 sheets + rows,' +
    '表头加粗冻结与数字格式自动处理;写公式要连缓存值一起给,否则很多阅读器打开是空白。',
  render_pdf:
    '出 PDF。用户要「PDF / 正式文档 / 可打印的东西」时用这个:先写一份自包含 HTML(内联样式)' +
    '把版式定下来,再用它渲染成 PDF。宿主用内置 Chromium 排版,不需要任何外部工具。' +
    D_DESIGN_PDF,
  read_sheet:
    '读已有表格(xlsx / csv / tsv)。用户丢来一个表要你分析、汇总、回答其中数据时用这个,' +
    '别让用户手工把内容贴进对话。也用于生成表格后回读核对。',
  inspect_pdf:
    '回读 PDF 做产出自检:页数、纸型、旋转、每页文字量与是否空白。' +
    '**出完 PDF 交付前一定要调它一次** —— 整页空白的 PDF 字节数看着完全正常,' +
    '只看文件大小判断不出来,blankPages / verdict 才是确定性证据。',
};

interface SharedDocsToolEntry {
  name: string;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
}

interface SharedDocsBundle {
  registry: DocsToolRegistry;
  entries: SharedDocsToolEntry[];
}

const docsSessionCtxStorage = new AsyncLocalStorage<DocsMcpSessionCtx>();

const DOCS_ALS_SESSION_CTX: DocsMcpSessionCtx = createScopedSessionContextProxy(
  docsSessionCtxStorage,
  {
    agentKind: 'claude-code',
    workingDir: '',
  },
);

function runWithDocsSessionContext<T>(sessionCtx: DocsMcpSessionCtx, fn: () => T): T {
  return docsSessionCtxStorage.run(sessionCtx, fn);
}

const sharedDocsBundles = new WeakMap<DocsMcpDeps, SharedDocsBundle>();

function getSharedDocsBundle(deps: DocsMcpDeps): SharedDocsBundle {
  const existing = sharedDocsBundles.get(deps);
  if (existing) return existing;
  const registry = createCindyDocsRegistry(deps, DOCS_ALS_SESSION_CTX);
  const entries: SharedDocsToolEntry[] = [];
  for (const summary of registry.list()) {
    const def = registry.get(summary.name);
    if (!def) continue;
    entries.push({
      name: def.name,
      description: `${TOP_LEVEL_DESCRIPTIONS[def.name] ?? def.description}${D_COMMON_TAIL}`,
      schema: z.object(def.inputShape).strict(),
    });
  }
  const bundle: SharedDocsBundle = { registry, entries };
  sharedDocsBundles.set(deps, bundle);
  return bundle;
}

const AUTH_IPC_CODE_RE = /^\[([A-Z0-9_]+)\]\s*/;

function extractAuthorizedErrorCode(error: unknown, message: string): string {
  const ownCode = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined;
  if (typeof ownCode === 'string' && /^[A-Z0-9_]+$/.test(ownCode)) {
    return ownCode;
  }
  const bracketed = AUTH_IPC_CODE_RE.exec(message);
  if (bracketed?.[1]) {
    return bracketed[1];
  }
  if (message === 'OWNER_SCOPE_CHANGED') return 'OWNER_SCOPE_CHANGED';
  if (message === 'PERMISSION_DENIED') return 'PERMISSION_DENIED';
  if (message.includes('PRECONDITION_FAILED')) return 'PRECONDITION_FAILED';
  return 'INTERNAL';
}

async function callDocsTool(
  deps: DocsMcpDeps,
  registry: DocsToolRegistry,
  sessionCtx: DocsMcpSessionCtx,
  name: string,
  args: Record<string, unknown>,
): Promise<DocsToolResult> {
  const invoke = () => {
    const run = () => runWithDocsSessionContext(sessionCtx, () => registry.call(name, args));
    return getLiziMcpSessionContext() !== undefined ? run() : runWithLiziMcpSessionContext(sessionCtx, run);
  };
  if (!deps.authorizeCall) return invoke();
  const ctx = resolveLiziMcpSessionContext(sessionCtx);
  const decision = await deps.authorizeCall({
    sessionId: ctx.sessionId,
    sessionInstanceId: ctx.sessionInstanceId,
    caller: ctx.hostCaller,
    server: 'cindy_docs',
    tool: name,
    args,
  });
  if (!decision.ok) return errorPayload(decision.errorCode, decision.message);
  if (!decision.run) return invoke();
  try {
    return await decision.run(invoke);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorPayload(extractAuthorizedErrorCode(error, message), message);
  }
}

function registerTopLevelTools(
  server: McpServer,
  deps: DocsMcpDeps,
  shared: SharedDocsBundle,
  sessionCtx: DocsMcpSessionCtx,
  telemetry: { logger?: LiziMcpLogger; getSessionId: () => string | undefined },
): void {
  for (const entry of shared.entries) {
    server.registerTool(
      entry.name,
      {
        description: entry.description,
        inputSchema: entry.schema,
      },
      async (args: Record<string, unknown>) => {
        const result = await callDocsTool(deps, shared.registry, sessionCtx, entry.name, args);
        logToolResultErrorCode({
          logger: telemetry.logger,
          server: 'cindy_docs',
          tool: entry.name,
          result,
          sessionId: telemetry.getSessionId(),
        });
        return result;
      },
    );
  }
}

function createCindyDocsRegistry(
  deps: DocsMcpDeps,
  sessionCtx: DocsMcpSessionCtx,
): DocsToolRegistry {
  const registry = new DocsToolRegistry();

  if (deps.writeDocsOutput) {
    registerMakeDocxTool(registry, sessionCtx, deps.writeDocsOutput);
    registerMakePptxTool(registry, sessionCtx, deps.writeDocsOutput);
    registerMakeXlsxTool(registry, sessionCtx, deps.writeDocsOutput);
  }
  registerReadSheetTool(registry, sessionCtx, deps.logger, deps.readXlsxSheet);
  if (deps.renderHtmlToPdf && deps.writeDocsOutput) {
    registerRenderPdfTool(
      registry,
      sessionCtx,
      deps.renderHtmlToPdf,
      deps.writeDocsOutput,
    );
  }
  if (deps.inspectPdf) {
    registerInspectPdfTool(registry, sessionCtx, deps.inspectPdf);
  }
  return registry;
}

function buildCindyDocsHostTools(
  deps: DocsMcpDeps,
  registry: DocsToolRegistry,
  sessionCtx: DocsMcpSessionCtx,
  close: () => Promise<void>,
): HostToolRuntime {
  return {
    list: () => registry.list().map(({ name, category }) => ({ name, category })),
    describe: (name: string) => {
      const tool = registry.get(name);
      return tool ? { name: tool.name, category: tool.category } : undefined;
    },
    call: (name: string, args?: Record<string, unknown>) =>
      callDocsTool(deps, registry, sessionCtx, name, args ?? {}),
    close,
  };
}

export function createCindyDocsHostTools(
  deps: DocsMcpDeps,
  sessionCtx: DocsMcpSessionCtx,
): HostToolRuntime {
  const shared = getSharedDocsBundle(deps);
  return buildCindyDocsHostTools(deps, shared.registry, sessionCtx, async () => {});
}

export function createCindyDocsMcpServer(
  deps: DocsMcpDeps,
  sessionCtx: DocsMcpSessionCtx,
): HostToolMcpServer {
  const server = new McpServer({ name: 'cindy_docs', version: '1.0.0' });
  const shared = getSharedDocsBundle(deps);

  registerTopLevelTools(server, deps, shared, sessionCtx, {
    ...(deps.logger ? { logger: deps.logger } : {}),
    getSessionId: () => resolveLiziMcpSessionContext(sessionCtx).sessionId,
  });

  return Object.assign(server, { hostTools: buildCindyDocsHostTools(deps, shared.registry, sessionCtx, () => server.close()) });
}

export type { DocsMcpDeps, DocsMcpSessionCtx } from './cindy-docs/types.js';
