import { common } from '@kit.AbilityKit';
import { PreviewAsset } from './workspace';
export function newPreviewAsset(context: common.UIAbilityContext, name: string): PreviewAsset;
export function stageFilePreview(context: common.UIAbilityContext, name: string, base64: string): Promise<PreviewAsset>;
export function downloadFilePreview(context: common.UIAbilityContext, name: string, source: string, size: number | undefined,
  cancel?: (abort: () => void) => void): Promise<PreviewAsset>;
