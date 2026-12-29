import { common } from '@kit.AbilityKit';
import { PreviewAsset } from './workspace';
export const SHARE_RETENTION_MS: number;
export interface ShareCleanupResult {
  removed: number;
  nextDelayMs: number;
}
export function newPreviewAsset(context: common.UIAbilityContext, name: string): PreviewAsset;
export function newShareImagePath(context: common.UIAbilityContext): string;
export function scheduleShareCleanup(context: common.UIAbilityContext, retentionMs?: number): void;
export function cleanExpiredShares(context: common.UIAbilityContext, now?: number, retentionMs?: number): Promise<ShareCleanupResult>;
export function stageFilePreview(context: common.UIAbilityContext, name: string, base64: string): Promise<PreviewAsset>;
export function downloadFilePreview(context: common.UIAbilityContext, name: string, source: string, size: number | undefined,
  cancel?: (abort: () => void) => void): Promise<PreviewAsset>;
