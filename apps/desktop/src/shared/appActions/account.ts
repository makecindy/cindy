import { z } from 'zod';
import { action } from './define.js';

const none = z.strictObject({});
const interruptSharedUse = z.boolean().optional().describe('只在返回 SHARED_USE_ACTIVE 后填 true：用户已知道会中断别人正在这台电脑上运行的任务。');

export const accountActions = {
  'account.read': action('读取当前账号的名字、邮箱、组织与头像状态', 'read', none),
  'account.list': action('列出这台电脑上登录过、可以切换的账号', 'read', none),
  'account.rename': action('修改个人资料里的名字', 'change',
    z.strictObject({ name: z.string().trim().min(1).refine(name => [...name].length <= 40, '名字最多 40 个字') })),
  'account.reset-avatar': action('把头像恢复为默认头像', 'confirm', none),
  'account.sign-out': action('退出登录，会中断正在运行的任务并断开远程连接', 'confirm',
    z.strictObject({ interruptSharedUse }), { confirmSwitch: 'interruptSharedUse' }),
  'account.switch': action('切换到另一个已登录账号，会中断正在运行的任务并断开远程连接', 'confirm',
    z.strictObject({ accountKey: z.string().min(1).max(512), interruptSharedUse }), { confirmSwitch: 'interruptSharedUse' }),
  'billing.read-balance': action('读取额度余额与套餐、充值、赠送额度的用量', 'read', none),
  'billing.read-plan': action('读取当前订阅套餐、到期与续订状态', 'read', none),
  'billing.list-orders': action('列出充值与礼品卡订单', 'read', z.strictObject({ limit: z.int().min(1).max(50).default(20) })),
  'billing.list-payments': action('列出付款记录、退款与发票状态', 'read',
    z.strictObject({ limit: z.int().min(1).max(50).default(20), cursor: z.string().min(1).max(1024).optional() })),
};
