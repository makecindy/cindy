export type SnowScene = 'field' | 'rim' | 'button';
export type SnowArtKind = 'powder' | 'tuft' | 'crystal' | 'haze';

export interface SnowFlake {
  art: SnowArtKind;
  depth: number;
  side: number;
  phase: number;
  spin: number;
  duration: number;
  x: number;
  endY: number;
  drift: number;
  waveFreq: number;
  timeOffset: number;
  landing: boolean;
}

export interface SnowFlakeSample {
  x: number;
  y: number;
  rotation: number;
  opacity: number;
}

export interface WinterCatPoint {
  x: number;
  y: number;
}

export interface WinterCatGaze {
  x: number;
  y: number;
  turn: number;
}

export declare const CHAT_SNOW_ICE_COLOR: string;
export declare const WINTER_CAT_UNIT: number;
export declare const WINTER_CAT_LEFT: number;
export declare const WINTER_CAT_TOP: number;
export declare const WINTER_CAT_VIEW_WIDTH: number;
export declare const WINTER_CAT_VIEW_HEIGHT: number;
export declare const WINTER_CAT_WIDTH: number;
export declare const WINTER_CAT_HEIGHT: number;
export declare const WINTER_CAT_PERCH_HEIGHT: number;

export declare function isSnowSeason(now?: Date): boolean;
export declare function msUntilNextLocalMidnight(now?: Date): number;
export declare function parseChatSnowPreference(raw: Object | string | number | boolean | null | undefined): boolean;
export declare function isChatSnowActive(enabled: boolean, now?: Date): boolean;
export declare function createSnowFlakes(scene: SnowScene, width: number, height: number, saving?: boolean): SnowFlake[];
export declare function sampleSnowFlake(flake: SnowFlake, elapsedSec: number, dark?: boolean): SnowFlakeSample;
export declare function winterCatFacePoint(x: number, y: number, doze: number): WinterCatPoint;
export declare function hitsWinterCatFace(x: number, y: number): boolean;
export declare function hitsWinterCatChest(x: number, y: number): boolean;
export declare function computeWinterCatGaze(dx: number, dy: number): WinterCatGaze;
