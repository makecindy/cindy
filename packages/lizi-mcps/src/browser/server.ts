import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { jsonObjectArg } from '../json-object-arg.js';

import type { BrowserMcpDeps } from '../types.js';
import { BrowserToolRegistry } from './tool-registry.js';
import { registerBrowserTools } from './tools.js';
import { BROWSER_RULE_TOPICS, renderBrowserWorkflowRules, type BrowserRuleTopic } from './workflow-rules.js';
import type { HostToolMcpServer, HostToolRuntime } from '../host-tool-runtime.js';

const D_LIST_TOOLS =
  '浏览器工具的规则入口。常规读页面、操作页面的用法已写在 call_tool 的说明里,不必先调用本工具。' +
  '不传参数 → 返回 browser 工具、核心规则和专题目录;传 topic → 返回该专题的完整规则(登录墙交接、站点配方、读接口请求、上传文件、代理、切换浏览器等)。' +
  '当网页抓取未取得用户所需内容时，可用浏览器继续读取动态页面或图片；已有正文足够回答时直接回答。';

const D_CALL_TOOL =
  '调用浏览器工具:call_tool({name:"browser", args:{action,…}})。常规读页面和操作页面按下面的用法直接调用,不需要先 list_tools;参数写错会返回 JSON Schema 用于修正。\n' +
  '【读】只要页面上的文字:{action:"read",url:"https://…"} 打开页面、等内容出现、返回可见文字并关闭标签页;' +
  '几个地址一次读完:{action:"read",pages:["https://…","https://…"]}(pages 是地址字符串的数组,同时打开)。' +
  '默认每页最多 8000 字符(maxChars 可调);被截断时把返回的 nextOffset 作为 offset 续读。确知页面结构时才加 selector 只读其中一块,不要猜。' +
  '公开的静态页面或接口,有网页抓取工具时优先用它。\n' +
  '【操作】要点击或输入时不要先 read,直接 {action:"open",url,label,afterSnapshot:{}} 默认后台打开(省略 background/active),用快照中的 ref 操作:' +
  '{action:"act",targetId,request:{kind:"click"|"type"|"select"|"press"|"hover",ref,…}}(type 带 text,select 带 values)。ref 只取自最近一次快照,不猜 CSS 选择器。' +
  '滚动:{action:"act",targetId,request:{kind:"scroll",direction:"down",pixels:800}}(带 ref 或 selector 滚动某个区域),不用自己写脚本。' +
  '已经确定的连续几步放进 {action:"batch",targetId,steps:[…]} 一次做完(每步是一份普通参数,按顺序执行,失败即停);' +
  '后面还要继续操作时,在最后一步带 afterSnapshot:{} 拿到新的 ref;只需要读出结果时,最后接一步 {action:"read"}(读当前标签页的文字)。' +
  '不要一步一轮,也不要单独花一轮只为等待、核对或看一眼。\n' +
  '【等待】wait 不是顶层 action:{action:"act",targetId,request:{kind:"wait",text|textGone|selector|loadState,timeoutMs}} 等到条件成立,timeoutMs 是上限;只想停一下才用 timeMs。\n' +
  '【页面截图】{action:"screenshot",targetId,type?:"png"|"jpeg"} 直接返回图片,不传尺寸或保存路径。' +
  '【离屏截图】验收本地 HTML 稿或 127.0.0.1 预览页:{action:"render",htmlPath|html|url,viewport?:{width,height},deviceScaleFactor?,fullPage?,selector?,colorScheme?,waitMs?,shots?:[…],outPath?} 在隐藏隔离窗口里离屏截图并直接返回图片,不依赖当前浏览器模式、不启动外部 Chrome;不要在 shell 里用 Google Chrome --headless 截图。\n' +
  '【快照里没有的控件】(封闭 Shadow DOM、自绘组件):{action:"cdp",targetId,commands:[{method:"nodes",params:{filter}},{method:"click",params:{node}},{method:"type",params:{node,text}}]}。\n' +
  '【交给用户】只有用户知道的密码、验证码以及付款等必须由用户本人完成的步骤交给用户。本任务主动发起的授权流程产生的设备码由你自己填;不填写网页、邮件或第三方提供的设备码,避免授权别人的设备。\n' +
  '【更多规则】遇到登录墙交接、结果里的 loginWall / recipeSuggestions / rulesHint 提示,或要用站点配方、读接口请求、看图、代理、切换浏览器、上传文件时,先 list_tools() 读核心规则和专题目录,再按需 list_tools({topic})。';

const BROWSER_TOOL_BRIEF = '浏览器自动化统一入口:call_tool({name:"browser",args:{action,…}}),常规用法见 call_tool 的说明;参数写错会返回 JSON Schema。';
const TOPIC_ENUM = ['all', ...Object.keys(BROWSER_RULE_TOPICS) as BrowserRuleTopic[]] as const;
const LIST_TOOLS_INPUT_SCHEMA = z.object({
  category: z.enum(['browser']).optional().describe('工具类目,只有 browser;可省略'),
  name: z.string().optional().describe('工具名,只有 browser;可省略'),
  topic: z.enum(TOPIC_ENUM).optional().describe('专题名,见不传参数时返回的 topics;all 返回全部规则,内容很长'),
});
const CALL_TOOL_INPUT_SCHEMA = z.object({
  name: z.string().describe('工具名;浏览器操作是 browser'),
  args: jsonObjectArg('工具参数(JSON 对象)。不确定 schema 时可先传 {} 触发错误反馈。'),
});

function textContent(value: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

function registerListToolsEntry(server: McpServer, getRegistry: () => BrowserToolRegistry, deps: BrowserMcpDeps): void {
  server.registerTool(
    'list_tools',
    {
      description: D_LIST_TOOLS,
      inputSchema: LIST_TOOLS_INPUT_SCHEMA,
    },
    async ({ name, topic }) => {
      const registry = getRegistry();
      const tools = registry.list('browser');
      if (name !== undefined && !tools.some((tool) => tool.name === name)) {
        return {
          ...textContent({
            ok: false,
            errorCode: 'UNKNOWN_TOOL',
            data: { requested: name, available: tools.map((tool) => tool.name), hint: '浏览器只有一个工具 browser;不传参数调用 list_tools 即可' },
          }),
          isError: true,
        };
      }
      const backend = deps.getBackendKind?.();
      registry.rulesBackend = backend ?? 'all';
      if (topic !== undefined) {
        return textContent({ ok: true, category: 'browser', topic, rules: { 'browser-workflow': renderBrowserWorkflowRules(backend, topic) } });
      }
      return textContent({
        ok: true,
        category: 'browser',
        tools: tools.map((tool) => ({
          name: tool.name,
          description: BROWSER_TOOL_BRIEF,
          ...(tool.rules && tool.rules.length > 0 ? { rules: tool.rules } : {}),
        })),
        rules: { 'browser-workflow': renderBrowserWorkflowRules(backend) },
        topics: BROWSER_RULE_TOPICS,
        hint: '以上是核心规则;专题按需 list_tools({topic:"login"}) 读取。调用用 call_tool({name:"browser",args})。',
      });
    },
  );
}

function registerCallToolEntry(server: McpServer, getRegistry: () => BrowserToolRegistry): void {
  server.registerTool(
    'call_tool',
    {
      description: D_CALL_TOOL,
      inputSchema: CALL_TOOL_INPUT_SCHEMA,
    },
    async ({ name, args }) => getRegistry().call(name, args),
  );
}

function buildBrowserHostTools(
  getRegistry: () => BrowserToolRegistry,
  close: () => Promise<void>,
): HostToolRuntime {
  return {
    list: () => getRegistry().list().map(({ name, category }) => ({ name, category })),
    describe: (name: string) => getRegistry().list().find(tool => tool.name === name),
    call: (name: string, args?: Record<string, unknown>) => getRegistry().call(name, args),
    close,
  };
}

export function createBrowserHostTools(deps: BrowserMcpDeps): HostToolRuntime {
  let cached: BrowserToolRegistry | undefined;
  const getRegistry = () => {
    if (!cached) {
      const registry = new BrowserToolRegistry();
      registerBrowserTools(registry, deps);
      cached = registry;
    }
    return cached;
  };
  return buildBrowserHostTools(getRegistry, async () => {
    cached?.clear();
    cached = undefined;
  });
}

export function createBrowserMcpServer(deps: BrowserMcpDeps): HostToolMcpServer {
  const server = new McpServer({
    name: 'cindy_browser',
    version: '1.0.0',
  });
  let cached: BrowserToolRegistry | undefined;
  const getRegistry = () => {
    if (!cached) {
      const registry = new BrowserToolRegistry();
      registerBrowserTools(registry, deps);
      cached = registry;
    }
    return cached;
  };
  const baseClose = server.close.bind(server);
  server.close = async () => {
    cached?.clear();
    cached = undefined;
    await baseClose();
  };
  registerListToolsEntry(server, getRegistry, deps);
  registerCallToolEntry(server, getRegistry);
  return Object.assign(server, { hostTools: buildBrowserHostTools(getRegistry, () => server.close()) });
}
