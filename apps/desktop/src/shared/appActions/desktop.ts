import { z } from 'zod';
import { action } from './define.js';
import { AWAY_GUARD_APPEARANCE_OPTIONS, AWAY_GUARD_DELAY_OPTIONS } from '../awayGuard.js';
import { AGENT_ISLAND_MASCOT_SKINS, AGENT_ISLAND_SOUND_EVENTS, type AgentIslandMascotSkin } from '../agentIsland.js';
import { APP_SHORTCUT_IDS } from '../appShortcuts.js';
import { TASK_EDITORS, type TaskEditor } from '../openPathResult.js';
import { WALLPAPER_IDS } from '../appearanceSettings.js';

const none = z.strictObject({});
const some = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape)
  .refine(value => Object.keys(value).length > 0, '至少给出一个要修改的字段');
const awayDelay = z.union(AWAY_GUARD_DELAY_OPTIONS.map(value => z.literal(value)) as unknown as
  [z.ZodLiteral<(typeof AWAY_GUARD_DELAY_OPTIONS)[number]>, z.ZodLiteral<(typeof AWAY_GUARD_DELAY_OPTIONS)[number]>]);
const shortcutId = z.string().refine(
  (value): value is (typeof APP_SHORTCUT_IDS)[number] => (APP_SHORTCUT_IDS as readonly string[]).includes(value), '未知的快捷键 id');

export const desktopActions = {
  'window.read': action('读取开机启动、菜单栏、关闭窗口行为和登录项状态', 'read', none),
  'window.update': action('修改开机启动、菜单栏图标、关闭窗口时退出还是留在后台', 'change', some({
    openAtLogin: z.boolean().optional(), menuBar: z.boolean().optional(),
    closeBehavior: z.enum(['quit', 'tray', 'minimize']).optional().describe('tray 仅 Windows，minimize 仅 Linux。'),
  })),
  'away.read': action('读取离开电脑时的保持唤醒与隐私锁屏状态', 'read', none),
  'away.update': action('修改离开电脑时：保持唤醒、电池下保持唤醒、隐私锁屏、锁屏延迟与封面样式', 'change', some({
    keepAwake: z.boolean().optional(), keepAwakeOnBattery: z.boolean().optional(),
    privacyLock: z.boolean().optional(), delaySeconds: awayDelay.nullable().optional(),
    cover: z.enum(AWAY_GUARD_APPEARANCE_OPTIONS).optional(),
  })),
  'away.choose-cover': action('打开系统选图窗口，由用户挑选隐私锁屏封面', 'change', none, { timeoutMs: 600_000 }),
  'away.clear-cover': action('移除隐私锁屏的自定义封面图片', 'confirm', none),
  'away.preview': action('立即预览隐私锁屏效果，会盖住屏幕', 'change', none),
  'island.read': action('读取灵动岛开关、提醒、皮肤、声音和显示器设置', 'read', none),
  'island.update': action('修改灵动岛开关、轻提醒、实时活动、皮肤、声音、音量与显示器', 'change', some({
    enabled: z.boolean().optional(), subtleReminders: z.boolean().optional(), liveActivity: z.boolean().optional(),
    mascotSkin: z.enum(AGENT_ISLAND_MASCOT_SKINS as unknown as [AgentIslandMascotSkin, ...AgentIslandMascotSkin[]]).optional(),
    soundEnabled: z.boolean().optional(), soundVolume: z.number().min(0).max(1).optional(),
    sounds: z.partialRecord(z.enum(AGENT_ISLAND_SOUND_EVENTS), z.string().max(64)).optional().describe('事件到内置声音 id；none 为静音。'),
    displayId: z.union([z.literal('all'), z.number().int()]).optional().describe('取 island.read 的 displays[].id；all 为所有显示器。'),
  })),
  'shortcuts.read': action('读取全部键盘快捷键及自定义覆盖', 'read', none),
  'shortcuts.set': action('设置、清空一个键盘快捷键', 'change', z.strictObject({
    id: shortcutId, combo: z.strictObject({ code: z.string().min(1).max(40).describe('KeyboardEvent.code，例如 KeyK。'),
      meta: z.boolean(), ctrl: z.boolean(), alt: z.boolean(), shift: z.boolean() }).nullable().describe('null 表示不绑定。'),
  })),
  'shortcuts.reset': action('把一个或全部键盘快捷键恢复默认', 'change', z.strictObject({ id: z.union([z.literal('all'), shortcutId]) })),
  'layout.reset': action('恢复主窗口默认面板布局', 'change', none),
  'chat-appearance.read': action('读取聊天宽度、输入框位置、气泡颜色、运行指示器、媒体预览、Vim 等界面偏好', 'read', none),
  'chat-appearance.update': action('修改聊天宽度、输入框位置、气泡颜色、运行指示器、媒体预览、Vim 等界面偏好', 'change', some({
    layoutMode: z.enum(['standard', 'wide']).optional(), widthPercent: z.number().int().min(50).max(100).multipleOf(5).optional(),
    draftInputPosition: z.enum(['center', 'bottom']).optional(), selectionMenu: z.enum(['auto', 'below']).optional(),
    workerReports: z.enum(['preview', 'oneLine']).optional(),
    userBubble: z.string().max(40).optional().describe('预设名或 #RRGGBB。'),
    runningIndicator: z.enum(['sparkle', 'orb', 'matrix', 'cat']).optional(),
    mediaPreview: z.enum(['modal', 'sidebar']).optional(),
    terminalPrefersCtrlShortcuts: z.boolean().optional(), vimMode: z.boolean().optional(),
  })),
  'wallpaper.import': action('把一张本机图片或 MP4 视频设为自定义壁纸；不给路径时打开选图窗口由用户挑选；指定路径须用户确认', args => args.file ? 'confirm' : 'change', z.strictObject({
    file: z.string().min(1).max(4096).optional().describe('本机绝对路径；PNG、JPEG、WebP 不超过 20 MB，MP4 不超过 100 MB。'),
  }), { timeoutMs: 600_000 }),
  'wallpaper.remove-custom': action('删除自定义壁纸图片', 'confirm', none),
  'wallpaper.playlist': action('管理壁纸轮播：读取、添加内置壁纸、移除、下一张、停止、顺序、触发方式与间隔分钟', 'change', z.discriminatedUnion('type', [
    z.strictObject({ type: z.enum(['get', 'next', 'stop']) }),
    z.strictObject({ type: z.literal('add'), id: z.enum(WALLPAPER_IDS) }),
    z.strictObject({ type: z.literal('remove'), key: z.string().min(1).max(1024) }),
    z.strictObject({ type: z.literal('trigger'), value: z.enum(['manual', 'interval', 'startup']) }),
    z.strictObject({ type: z.literal('order'), value: z.enum(['sequence', 'random']) }),
    z.strictObject({ type: z.literal('minutes'), value: z.number().int().min(1).max(10080) }),
  ])),
  'themes.list-local': action('列出本机导入或自建的主题', 'read', none),
  'themes.remove-local': action('删除一个本机主题', 'confirm', z.strictObject({ id: z.string().min(1).max(256) })),
  'new-task.read': action('读取新任务的默认目录、默认编辑器和默认权限', 'read', none),
  'new-task.update': action('修改新任务的默认目录、默认编辑器与默认权限', args =>
    args.defaultPermission === 'bypassPermissions' ? 'confirm' : 'change', some({
    editor: z.enum(Object.keys(TASK_EDITORS) as [TaskEditor, ...TaskEditor[]]).nullable().optional(), defaultDirectory: z.string().min(1).max(4096).nullable().optional().describe('已存在的本机文件夹绝对路径；null 清除。'),
    defaultPermission: z.enum(['auto', 'bypassPermissions']).nullable().optional().describe('bypassPermissions 为完全访问；null 跟随默认。'),
  })),
  'updates.read': action('读取自动更新、更新时段与定时重启设置', 'read', none),
  'updates.update': action('修改空闲时自动更新、更新时段与定时重启', 'change', some({
    autoRelaunchOnIdle: z.boolean().optional(),
    autoUpdateWindow: z.strictObject({ startHour: z.number().int().min(0).max(23), durationHours: z.number().int().min(1).max(24) }).nullable().optional(),
    scheduledRelaunch: z.strictObject({ hour: z.number().int().min(0).max(23),
      weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7) }).nullable().optional(),
  })),
  'background-service.read': action('读取是否已切换到 Cindy 后台服务', 'read', none),
  'background-service.update': action('开启或关闭下次启动时切换到 Cindy 后台服务；切换后不能退回旧版，且影响本机所有账号', args =>
    args.enabled ? 'confirm' : 'change', z.strictObject({ enabled: z.boolean() })),
  'app.restart': action('重启 Cindy，会打断正在运行的任务', 'confirm', none),
  'updates.reset': action('把自动更新设置恢复默认', 'change', none),
};
