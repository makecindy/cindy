import { z } from 'zod';
import { action } from './define.js';

const none = z.strictObject({});
const id = z.string().trim().min(1).max(512);
const folder = z.strictObject({ folder: z.enum(['downloads', 'claude-code', 'codex'])
  .describe('downloads 为引擎下载目录；claude-code、codex 为改用用户自己安装的程序。') });

export const setupActions = {
  'setup-migration.read': action('读取迁移助理可以从哪些电脑搬设置，以及上次迁移还没做完的事', 'read', none, { timeoutMs: 60_000 }),
  'setup-migration.preview': action('查看能从另一台电脑搬来哪些插件、技能、供应商、外部工具和设置', 'read',
    z.strictObject({ deviceId: id.describe('取 setup-migration.read 的 sources[].deviceId。') }), { timeoutMs: 180_000 }),
  'setup-migration.apply': action('从另一台电脑搬来选中的插件、技能、供应商、外部工具和设置；不含密钥，也不含还要用户批准权限的插件', 'confirm',
    z.strictObject({ planId: id.describe('取 setup-migration.preview 的 planId。'), keys: z.array(id).min(1).max(2_000).describe('取 items 中 state 为 ready 的 key。') }),
    { timeoutMs: 1_800_000 }),
  'setup-migration.open': action('打开迁移助理窗口，由用户搬密钥或批准插件权限', 'change', z.strictObject({ deviceId: id.optional() })),
  'setup-migration.dismiss': action('把上次迁移的一件待办标为完成，或收起整份清单', 'change', z.strictObject({
    itemId: id.optional().describe('取 setup-migration.read 的 todo[].id；不填则收起整份清单。') })),
  'guide.open': action('重新打开新手引导', 'change', none),

  'original-sessions.list': action('列出插件引擎自己保存的会话', 'read', z.strictObject({
    providerId: id.optional().describe('取本操作返回的 engines[].providerId；不填则列出有原会话的引擎。'),
    directory: z.string().min(1).max(4_096).optional().describe('只看这个文件夹里的会话。') }), { timeoutMs: 120_000 }),
  'original-sessions.open': action('在 Cindy 里打开插件引擎的一个原会话，之后的对话会写回原引擎', 'confirm',
    z.strictObject({ providerId: id, sessionId: id }), { timeoutMs: 120_000 }),

  'engine-folder.read': action('读取 Claude Code 与 Codex 的下载目录，以及是否改用用户自己安装的程序', 'read', none),
  'engine-folder.choose': action('打开系统选择窗口，由用户挑选引擎下载目录或自己安装的引擎程序；重启后生效', 'change', folder, { timeoutMs: 600_000 }),
  'engine-folder.reset': action('把引擎下载目录或引擎程序恢复默认；重启后生效', 'change', folder),

  'logs.open-folder': action('在这台电脑上打开日志文件夹', 'change', none),
  'logs.upload': action('把最近的运行日志上传给 Cindy 团队，并返回上传编号', 'confirm', none, { timeoutMs: 180_000 }),
};
