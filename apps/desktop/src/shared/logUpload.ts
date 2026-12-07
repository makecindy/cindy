/**
 * 客户端日志上报的跨进程契约（main / preload / renderer 共用）。
 *
 * 真相全部在 main：授权闸、上报目标是否配置、开关的 override 状态都由 main 判定，
 * renderer 只消费结论（`available` / `crashAutoUploadEnabled` / `...Customized`），
 * 不自行推导「已同意 && 已配置」。
 *
 * 需求与设计见 `docs/client-log-upload-requirements.md`、
 * `docs/client-log-upload-implementation-plan.md`。
 */

import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

/** 一次上报的触发原因。后台按它区分手动报障与崩溃现场。 */
export type LogUploadReason = 'manual' | 'crash-immediate' | 'crash-backfill';

export interface LogUploadSettingsPayload {
  /**
   * 本构建是否配置了上报目标。false = 功能整体静默关闭（等同未启用）：
   * 入口不可用，且任何路径都不会产生一个字节。
   */
  targetConfigured: boolean;
  /** 用户是否已明示同意《隐私政策》（复用使用统计那份事实记录，不是新的一份）。 */
  privacyConsentAccepted: boolean;
  /** 「崩溃时自动上传日志」开关。默认关闭。 */
  crashAutoUploadEnabled: boolean;
  /** 用户是否显式设置过该开关（盘上有 override）。false = 跟随当前版本默认值。 */
  crashAutoUploadCustomized: boolean;
  /**
   * 已配置目标且有既有隐私同意或有效的手动日志授权时，手动上传可用。
   * 刻意**不看**「使用统计」开关——那是行为埋点的偏好，与排障上传不是一件事。
   */
  manualUploadAvailable: boolean;
  /** 当前同意记录可读但缺少手动上传授权。 */
  manualUploadConsentRequired: boolean;
}

/** 手动上传成功的结果。编号短、可读，用户报障时口述给我们。 */
export interface LogUploadResult {
  uploadCode: string;
  /** 本次实际上报的记录条数（>0；为 0 时走 LOG_UPLOAD_EMPTY 错误路径）。 */
  recordCount: number;
}

/** 发送前预览返回的单条脱敏记录（与第四层字段白名单逐字段一致）。 */
export interface LogUploadPreviewRecord {
  ts: string;
  level: string;
  src: 'main' | 'proxy';
  scope: string;
  msg: string;
}

/** 发送前预览的环境元数据（与手动上报实际附带的字段一致，不含尚未生成的上传编号）。 */
export interface LogUploadPreviewMeta {
  /** 未登录为空串。 */
  userId: string;
  deviceId: string;
  appVersion: string;
  region: CindyRegion;
  platform: string;
  arch: string;
  osVersion: string;
  uiLanguage: string;
}

/** 发送前预览的采集摘要统计。 */
export interface LogUploadPreviewStats {
  kept: number;
  droppedBySource: number;
  droppedByCap: number;
  lookbackDays: number;
  filesRead: number;
}

/** 手动上传发送前预览快照。`previewToken` 绑定到主进程内存中的同一批脱敏记录。 */
export interface LogUploadPreviewPayload {
  previewToken: string;
  generatedAtMs: number;
  meta: LogUploadPreviewMeta;
  stats: LogUploadPreviewStats;
  records: LogUploadPreviewRecord[];
}

export interface ManualLogUploadOptions {
  /** 指定由 `log-upload:preview-manual` 返回的令牌，确保上传与刚审阅的脱敏快照一致。 */
  previewToken?: string;
}

export const LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL = 'log-upload:settings-change';

/**
 * 上传编号的字符集：Crockford base32 去掉易混字符（I / L / O / U）与 0 / 1。
 * 用户要能在群里口述出来，所以不能出现 0/O、1/I/L 这类读音或字形冲突。
 */
export const UPLOAD_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 随机部分长度（不含区域前缀与分隔符）。8 位 × 30 字符集 ≈ 6.6e11 组合。 */
export const UPLOAD_CODE_LENGTH = 8;

/** 区域前缀隔离跨区编号；随机部分仍分成 `XXXX-XXXX`，不缩减随机空间。 */
export function formatUploadCode(raw: string, region: CindyRegion): string {
  const grouped = raw.length <= 4 ? raw : `${raw.slice(0, 4)}-${raw.slice(4)}`;
  return `${region.toUpperCase()}-${grouped}`;
}

/** 接受带区域前缀的新编号及历史 `XXXX-XXXX` 编号（用于测试与日志自检）。 */
export function isFormattedUploadCode(value: string): boolean {
  const pattern = new RegExp(
    `^(?:(?:CN|GLOBAL|DEV)-)?[${UPLOAD_CODE_ALPHABET}]{4}-[${UPLOAD_CODE_ALPHABET}]{${UPLOAD_CODE_LENGTH - 4}}$`,
  );
  return pattern.test(value);
}
