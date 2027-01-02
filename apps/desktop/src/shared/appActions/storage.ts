import { z } from 'zod';
import { action } from './define.js';
import { DB_SLIMMING_ARCHIVE_AGE_OPTIONS } from '../localDbMaintenance.js';

const none = z.strictObject({});
const some = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape)
  .refine(value => Object.keys(value).length > 0, '至少给出一个要修改的字段');
const scope = z.strictObject({ scope: z.enum(['all', 'remote-media']).describe('remote-media 只含从其他设备取回的媒体缓存。') });
const archiveAge = z.strictObject({ archivedFor: z.literal([...DB_SLIMMING_ARCHIVE_AGE_OPTIONS]).describe('清理归档超过多久的任务：7-days，或 1、3、6 个月。') });
const folder = z.strictObject({ folder: z.enum(['conversations', 'teammates', 'projects', 'exports'])
  .describe('依次为对话文件夹、伙伴文件夹、项目根目录、任务导出目录。') });
const project = z.strictObject({ projectPath: z.string().min(1).max(4096).describe('项目仓库的绝对路径。') });
const recordId = z.strictObject({ id: z.string().min(1).max(1024).describe('取 worktrees.recycle-read 的 id。') });

export const storageActions = {
  'storage.read': action('读取图片、缓存等本地存储占用', 'read', none, { timeoutMs: 120_000 }),
  'storage.scan': action('扫描可以清理的图片、媒体缓存和临时文件', 'read', scope, { timeoutMs: 300_000 }),
  'storage.clean': action('清理扫描出的无用图片、媒体缓存和临时文件', 'confirm', scope, { timeoutMs: 600_000 }),
  'storage.check': action('检查媒体文件与记录是否一致，不做改动', 'read', none, { timeoutMs: 300_000 }),
  'storage.open-folder': action('在这台电脑上打开旧版图片或聊天附件文件夹', 'change', z.strictObject({ folder: z.enum(['legacy-images', 'chat-attachments']) })),
  'storage.clear-legacy-images': action('清空旧版图片文件夹，旧对话里引用的这些图片将无法显示', 'confirm', none, { timeoutMs: 300_000 }),
  'storage.clear-chat-attachments': action('清空聊天附件文件夹，旧对话里引用的这些附件将无法打开', 'confirm', none, { timeoutMs: 300_000 }),
  'database.read': action('读取数据库大小、大小提醒设置和上次清理结果', 'read', none, { timeoutMs: 120_000 }),
  'database.update-warning': action('修改数据库过大提醒的开关和阈值', 'change', some({
    enabled: z.boolean().optional(), thresholdGiB: z.number().int().min(1).max(1024).optional() })),
  'database.reset-warning': action('把数据库过大提醒恢复默认', 'change', none),
  'database.scan-cleanup': action('估算清理已删除和已归档任务能让数据库瘦身多少', 'read', archiveAge, { timeoutMs: 300_000 }),
  'database.cleanup': action('先备份，再重启 Cindy 并永久清理已删除和长期归档任务的消息', 'confirm', archiveAge, { timeoutMs: 600_000 }),
  'folders.read': action('读取对话、伙伴、项目和任务导出文件夹的位置', 'read', none),
  'folders.choose': action('打开系统文件夹窗口，由用户挑选对话、伙伴、项目或任务导出文件夹', 'change', folder, { timeoutMs: 600_000 }),
  'folders.reset': action('把对话、伙伴、项目或任务导出文件夹恢复默认', 'change', folder),
  'worktrees.read': action('读取一个项目的闲置 worktree 占用、可安全清理数量和自动清理设置', 'read', project, { timeoutMs: 300_000 }),
  'worktrees.update-policy': action('修改自动清理闲置 worktree：开关、闲置天数、是否删除已合并分支', args =>
    args.enabled === true || args.deleteMergedBranches === true || args.idleDays !== undefined ? 'confirm' : 'change', some({
    enabled: z.boolean().optional(), idleDays: z.literal([7, 14, 30]).optional(), deleteMergedBranches: z.boolean().optional(),
  })),
  'worktrees.clean': action('清理一个项目中可安全删除的闲置 worktree，保留有未提交或未推送改动的', 'confirm', project, { timeoutMs: 1_800_000 }),
  'worktrees.recycle-read': action('读取没有回收成功的本机和远程 worktree', 'read', none),
  'worktrees.recycle-retry': action('重新回收一个没有删除成功的 worktree', 'confirm', recordId, { timeoutMs: 300_000 }),
  'worktrees.recycle-keep': action('保留一个没有回收成功的本机 worktree，不再重试', 'change', recordId),
  'worktrees.remote-keep': action('保留远程 worktree 目录并解除对新任务的阻止', 'confirm', recordId),
};
