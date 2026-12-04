/**
 * deviceHardwareGlyphs —— 设备形态与发行版的单色图标库。
 * ---------------------------------------------------------------------------
 * 这套图标最小要在 14px（侧栏设备下拉）里看清，所以按三条规矩画：
 *
 * 1. 机身是线框，线宽统一 1.75；只有细节是实心：指示灯、接口、盘位、笔记本底座、
 *    iMac 下巴。整块实心的机身在列表里是一团黑，比旁边的笔记本和显示器重得多。
 * 2. 细节要粗、要少。14px 下 1 格只有 0.58px，圆点半径不小于 1、槽高不小于 1.7，
 *    每个形态最多留一组记号，细线和小点会糊掉。
 * 3. 全部是正视图，每个形态只留一个记号：Mac mini 是一颗指示灯，Mac Studio 是
 *    两个接口加卡槽，iMac 是下巴，MacBook 是刘海，Mac Pro 是孔阵加提手。
 *
 * 实心部分按 evenodd 填充，所以同一条 solid 路径里的子路径不能互相重叠（只能相切），
 * 重叠处会被抵消成缝。发行版标志是 Simple Icons 的原路径，按 nonzero 填充。
 */

import type { ReactNode } from 'react';

import {
  ALPINE_MARK,
  ARCH_MARK,
  DEBIAN_MARK,
  DOCKER_MARK,
  FEDORA_MARK,
  NIXOS_MARK,
  RASPBERRY_PI_MARK,
  UBUNTU_MARK,
} from './deviceBrandMarkPaths';

interface GlyphDef {
  /** 线框部分（机身、屏幕边框、提手），线宽 1.75。 */
  line?: string;
  /** 实心细节（指示灯、接口、底座），evenodd 填充。 */
  solid?: string;
  /** 品牌标志原路径，nonzero 填充。 */
  mark?: string;
  /** 品牌标志各自占满 24 网格，按光学大小留边，让它和硬件剪影看起来一样大。 */
  viewBox?: string;
  /** 笔画偏细的标志在小尺寸下补一圈同色描边加粗。 */
  embolden?: number;
}

/** 圆角矩形（顺时针）。 */
function box(x: number, y: number, w: number, h: number, r: number): string {
  return `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1-${r} ${r}h-${w - 2 * r}a${r} ${r} 0 0 1-${r}-${r}v-${h - 2 * r}a${r} ${r} 0 0 1 ${r}-${r}z`;
}

/** 两端半圆的横槽。 */
function slot(x: number, y: number, w: number, h: number): string {
  const r = h / 2;
  return `M${x + r} ${y}h${w - h}a${r} ${r} 0 0 1 0 ${h}h-${w - h}a${r} ${r} 0 0 1 0-${h}z`;
}

/** 圆点。 */
function dot(cx: number, cy: number, r: number): string {
  return `M${cx} ${cy - r}a${r} ${r} 0 1 0 0 ${2 * r}a${r} ${r} 0 0 0 0-${2 * r}z`;
}

/** 笔记本屏幕：下沿敞开，直接坐在底座上。 */
const LAPTOP_SCREEN = 'M4 16.6V7.5a1.7 1.7 0 0 1 1.7-1.7h12.6A1.7 1.7 0 0 1 20 7.5v9.1';
const LAPTOP_BASE = 'M1.2 16.8h21.6v.3a2.1 2.1 0 0 1-2.1 2.1H3.3a2.1 2.1 0 0 1-2.1-2.1z';

const GLYPHS = {
  /** MacBook：屏幕顶部的刘海 + 底座正中的开盖凹槽。 */
  macbook: {
    line: LAPTOP_SCREEN,
    solid: `M9.8 5.8h4.4v.9a1 1 0 0 1-1 1h-2.4a1 1 0 0 1-1-1z${LAPTOP_BASE}M9.7 16.8h4.6a.9.9 0 0 1-.9.9h-2.8a.9.9 0 0 1-.9-.9z`,
  },
  /** Mac Studio：厚铝块，正面两个 USB-C 加一道 SD 卡槽。 */
  'mac-studio': {
    line: box(2.4, 5.5, 19.2, 13, 3),
    solid: `${dot(7, 14.4, 1.2)}${dot(10.5, 14.4, 1.2)}${slot(13.25, 13.4, 4.9, 2)}`,
  },
  /** Mac mini：扁铝块，正面只有一颗指示灯。 */
  'mac-mini': {
    line: box(2.4, 7.7, 19.2, 8.6, 2.7),
    solid: dot(17.2, 12, 1.2),
  },
  /** iMac：屏幕下方一整条实心下巴，接梯形支架。 */
  imac: {
    line: box(2.9, 3.4, 18.2, 13, 2),
    solid:
      'M2.025 14.2h19.95v.2a2.875 2.875 0 0 1-2.875 2.875H14.12l.88 3.225a.6.6 0 0 1-.58.76H9.58a.6.6 0 0 1-.58-.76l.88-3.225H4.9a2.875 2.875 0 0 1-2.875-2.875z',
  },
  /** Mac Pro：正面孔阵的塔式机身，顶上一道不锈钢提手。 */
  'mac-pro': {
    line: `M8.6 6.5V4.9a1.4 1.4 0 0 1 1.4-1.4h4a1.4 1.4 0 0 1 1.4 1.4v1.6${box(6.9, 6.5, 10.2, 14.6, 2)}`,
    solid: `${dot(10.1, 10.2, 1)}${dot(13.9, 10.2, 1)}${dot(12, 13.6, 1)}${dot(10.1, 17, 1)}${dot(13.9, 17, 1)}`,
  },
  /** 通用笔记本：和 MacBook 同一副骨架，没有刘海和凹槽。 */
  laptop: {
    line: LAPTOP_SCREEN,
    solid: LAPTOP_BASE,
  },
  /** 显示器 / 一体机：细颈加横底座，和 iMac 的下巴区分开。 */
  desktop: {
    line: box(2.9, 3.4, 18.2, 12.6, 2),
    solid: 'M10.7 16h2.6v3.3h3.1a1 1 0 0 1 0 2H7.6a1 1 0 0 1 0-2h3.1z',
  },
  /** 塔式机箱：两道光驱位加电源键。 */
  'pc-case': {
    line: box(6.6, 2.9, 10.8, 18.2, 2.2),
    solid: `${slot(9.3, 6, 5.4, 1.7)}${slot(9.3, 9.1, 5.4, 1.7)}${dot(12, 16.6, 1.25)}`,
  },
  /** 迷你主机（NUC / 零刻）：方角小盒，两个 USB-A 加圆形电源键。 */
  'mini-pc': {
    line: box(2.4, 7.2, 19.2, 9.6, 1.7),
    solid: `${box(5.6, 11.15, 3.4, 1.7, 0.4)}${box(10.2, 11.15, 3.4, 1.7, 0.4)}${dot(17.4, 12, 1.2)}`,
  },
  /** 服务器：两层机架，各带状态灯和拉手槽。 */
  server: {
    line: `${box(2.9, 3.3, 18.2, 7, 2)}${box(2.9, 13.7, 18.2, 7, 2)}`,
    solid: `${dot(6.7, 6.8, 1.1)}${slot(12, 5.95, 5.4, 1.7)}${dot(6.7, 17.2, 1.1)}${slot(12, 16.35, 5.4, 1.7)}`,
  },
  /** NAS：三个竖向盘位加一颗状态灯。 */
  nas: {
    line: box(3.9, 2.9, 16.2, 18.2, 2.2),
    solid: `${box(7.15, 6.1, 1.9, 8.2, 0.95)}${box(11.05, 6.1, 1.9, 8.2, 0.95)}${box(14.95, 6.1, 1.9, 8.2, 0.95)}${dot(15.9, 17.6, 1)}`,
  },
  /** 云端 / 虚拟机。 */
  cloud: {
    line: 'M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9z',
  },
  /** 掌机（Steam Deck / ROG Ally）：中间屏幕，两侧各一个摇杆。 */
  handheld: {
    line: `${box(1.9, 6.4, 20.2, 11.2, 4.2)}${box(8.4, 9.6, 7.2, 4.8, 0.7)}`,
    solid: `${dot(5.1, 12, 1.15)}${dot(18.9, 12, 1.15)}`,
  },
  /** 手机：全面屏只剩一圈边框，顶部一颗灵动岛。 */
  smartphone: {
    line: `${box(6.6, 2.4, 10.8, 19.2, 2.8)}M10.9 5.7h2.2`,
  },
  /** 平板：边框加底部横条。 */
  tablet: {
    line: `${box(4.4, 2.4, 15.2, 19.2, 2.6)}M10.6 18.3h2.8`,
  },
  /** 终端 / WSL：窗口里的 >_ 提示符。 */
  terminal: {
    line: `${box(2.9, 4.4, 18.2, 15.2, 2.4)}M7.2 9.5l2.7 2.5-2.7 2.5M12.7 14.7h4`,
  },
  'raspberry-pi': { mark: RASPBERRY_PI_MARK, viewBox: '-1.2 -1.2 26.4 26.4', embolden: 0.8 },
  docker: { mark: DOCKER_MARK, viewBox: '-1 -1 26 26' },
  ubuntu: { mark: UBUNTU_MARK, viewBox: '-1.5 -1.5 27 27' },
  debian: { mark: DEBIAN_MARK, viewBox: '-1.6 -1.6 27.2 27.2', embolden: 1 },
  arch: { mark: ARCH_MARK, viewBox: '-1.5 -1.5 27 27' },
  fedora: { mark: FEDORA_MARK, viewBox: '-2 -2 28 28' },
  nixos: { mark: NIXOS_MARK, viewBox: '-1 -1 26 26' },
  alpine: { mark: ALPINE_MARK, viewBox: '-1.5 -1.5 27 27' },
} satisfies Record<string, GlyphDef>;

export type DeviceHardwareGlyphId = keyof typeof GLYPHS;

export function isDeviceHardwareGlyphId(id: string): id is DeviceHardwareGlyphId {
  return Object.prototype.hasOwnProperty.call(GLYPHS, id);
}

export function renderDeviceHardwareGlyph(
  id: DeviceHardwareGlyphId,
  size: number,
  className?: string,
): ReactNode {
  const glyph: GlyphDef = GLYPHS[id];
  return (
    <svg
      width={size}
      height={size}
      viewBox={glyph.viewBox ?? '0 0 24 24'}
      className={className}
      aria-hidden
    >
      {glyph.line && (
        <path
          d={glyph.line}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {glyph.solid && <path d={glyph.solid} fill="currentColor" fillRule="evenodd" />}
      {glyph.mark && (
        <path
          d={glyph.mark}
          fill="currentColor"
          stroke={glyph.embolden ? 'currentColor' : undefined}
          strokeWidth={glyph.embolden}
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}
