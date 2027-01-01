import type { BrowserBackendKind } from '../types.js';
import browserWorkflowRules from './prompts/rules/browser-workflow.md?raw';

const BACKEND_BLOCK = /^[ \t]*<!-- backend: ([a-z, -]+) -->[ \t]*\r?\n([\s\S]*?)^[ \t]*<!-- \/backend -->[ \t]*\r?\n?/gm;
const TOPIC_BLOCK = /^[ \t]*<!-- topic: ([a-z-]+) -->[ \t]*\r?\n([\s\S]*?)^[ \t]*<!-- \/topic -->[ \t]*\r?\n?/gm;

export const BROWSER_RULE_TOPICS = {
  actions: 'act 各 kind、afterSnapshot、页面没反应时的换法与失败恢复',
  batch: 'batch 能放哪些步骤、外层 afterSnapshot 与失败后的补做',
  reading: 'read / extract / snapshot 收窄、看图与大结果补读',
  network: '读页面接口请求:requests / responseBody',
  recipes: '站点配方、siteguide 与重复流程学习',
  login: '登录墙交接、设备码与 OAuth 弹窗',
  upload: '上传文件',
  backends: '三种浏览器的差别、切换与隔离',
  cdp: '快照够不着的控件',
  proxy: '指定代理与出口验证',
  reference: 'action 速查表',
} as const;

export type BrowserRuleTopic = keyof typeof BROWSER_RULE_TOPICS;

export function renderBrowserWorkflowRules(backend?: BrowserBackendKind, topic?: BrowserRuleTopic | 'all'): string {
  const tailored = browserWorkflowRules.replace(BACKEND_BLOCK, (_match, kinds: string, block: string) =>
    !backend || kinds.split(',').some((kind) => kind.trim() === backend) ? block : '');
  const body = topic === undefined
    ? tailored.replace(TOPIC_BLOCK, '')
    : topic === 'all'
      ? tailored.replace(TOPIC_BLOCK, (_match, _name: string, block: string) => block)
      : [...tailored.matchAll(TOPIC_BLOCK)].filter((match) => match[1] === topic).map((match) => match[2]).join('\n');
  const trimmed = body.replace(/\n{3,}/g, '\n\n').trim();
  if (!backend) return `${trimmed}\n`;
  return `${trimmed}\n\n> 按当前浏览器模式 \`${backend}\` 给出;\`status.data.backend\` 变了就重新 \`list_tools\`。\n`;
}
