import { WALLPAPER_OCCLUSION_CHANNEL } from '../shared/wallpaperOcclusion';
import { createLatchedBooleanBridge } from './latchedBoolean';

export const createWallpaperOcclusionBridge = () => createLatchedBooleanBridge(WALLPAPER_OCCLUSION_CHANNEL);
