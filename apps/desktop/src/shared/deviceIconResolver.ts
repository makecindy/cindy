/**
 * deviceIconResolver —— 基于硬件型号、发行版与设备名自动推断默认设备图标。
 * ---------------------------------------------------------------------------
 * 优先级：
 *   1. 官方云主机（isCloudHost）→ Cindy 图标；
 *   2. 采集到的硬件/系统元数据（deviceInfo.modelLabel / osVersion / cpuLabel）；
 *   3. 兼容旧版对端未上报 modelLabel 时的设备名轻度关键词兜底；
 *   4. 均未命中返回 null，由调用方回退到 OS 平台标志（PlatformGlyph）。
 */

import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import type { DevicePresetIcon } from './deviceIconPresets.js';

export interface AutoDeviceIconContext {
  platform?: string | null;
  isMobile?: boolean;
  isCloudHost?: boolean;
  modelLabel?: string | null;
  osVersion?: string | null;
  cpuLabel?: string | null;
  name?: string | null;
  app?: string | null;
}

function matchMacFormFactor(text: string): DevicePresetIcon | null {
  if (!text) return null;
  if (/mac\s*studio/i.test(text)) return 'mac-studio';
  if (/mac\s*mini|macmini/i.test(text)) return 'mac-mini';
  if (/\bimac\b|imac\s*pro|imac\d/i.test(text)) return 'imac';
  if (/\bmac\s*pro\b|macpro/i.test(text)) return 'mac-pro';
  if (/mac\s*book|\bmbp\b|\bmba\b/i.test(text)) return 'macbook';
  return null;
}

function matchLinuxSpecialty(text: string): DevicePresetIcon | null {
  if (!text) return null;
  if (/raspberry\s*pi/i.test(text)) return 'raspberry-pi';
  if (/steam\s*deck|steamos|\b(jupiter|galileo)\b/i.test(text)) return 'handheld';
  if (/synology|diskstation|rackstation|\bqnap\b|truenas|unraid|\bfnos\b|openmediavault|\bnas\b/i.test(text)) {
    return 'nas';
  }
  if (/\b(docker|podman|container)\b/i.test(text)) return 'docker';
  if (/\bwsl\b|microsoft-standard/i.test(text)) return 'terminal';
  return null;
}

function matchLinuxDistro(text: string): DevicePresetIcon | null {
  if (!text) return null;
  if (/ubuntu|kubuntu|xubuntu|lubuntu|pop!_os/i.test(text)) return 'ubuntu';
  if (/\barch\b|arch\s*linux|omarchy|manjaro|endeavouros|cachyos/i.test(text)) return 'arch';
  if (/debian/i.test(text)) return 'debian';
  if (/fedora/i.test(text)) return 'fedora';
  if (/nixos/i.test(text)) return 'nixos';
  if (/alpine/i.test(text)) return 'alpine';
  return null;
}

function matchLinuxFormFactor(text: string, app?: string | null): DevicePresetIcon | null {
  if (
    text &&
    /tencent\s*cloud|alibaba\s*cloud|aliyun|\baws\b|\bec2\b|google\s*cloud|azure|digitalocean|hetzner|orbstack|vmware|virtualbox|\bkvm\b|\bqemu\b|cloud\s*host/i.test(
      text,
    )
  ) {
    return 'cloud';
  }
  if (text && /mini\s*pc|\bnuc\b|beelink|minisforum/i.test(text)) return 'mini-pc';
  if (text && /laptop|notebook|thinkpad|xps|framework/i.test(text)) return 'laptop';
  if (text && /\b(desktop|tower|workstation)\b/i.test(text)) return 'pc-case';
  if (
    app === 'cindy-host' ||
    (text && /\b(server|poweredge|proliant|rack|host)\b/i.test(text))
  ) {
    return 'server';
  }
  return null;
}

function matchWindowsFormFactor(text: string, app?: string | null): DevicePresetIcon | null {
  if (text) {
    if (/rog\s*ally|legion\s*go|steam\s*deck|ayaneo|\bgpd\b|msi\s*claw|onexplayer|handheld/i.test(text)) {
      return 'handheld';
    }
    if (
      /vmware|virtualbox|hyper-v|parallels|\bkvm\b|\bqemu\b|\bec2\b|tencent|alibaba|azure|virtual\s*(machine|platform)/i.test(
        text,
      )
    ) {
      return 'cloud';
    }
    if (/surface\s*(pro|go)|\btablet\b/i.test(text)) return 'tablet';
    if (/mini\s*pc|\bnuc\b|beelink|minisforum|geekom/i.test(text)) return 'mini-pc';
    if (
      /laptop|notebook|thinkpad|surface\s*(laptop|book)|\bxps\b|zenbook|vivobook|spectre|envy|elitebook|probook|latitude|inspiron|\bgram\b|matebook|magicbook|yoga|ideapad|legion|zephyrus|razer\s*blade|alienware\s*m\d/i.test(
        text,
      )
    ) {
      return 'laptop';
    }
    if (/all-in-one|\baio\b|surface\s*studio/i.test(text)) return 'desktop';
    if (/\b(server|poweredge|proliant)\b/i.test(text)) return 'server';
    if (/\b(desktop|tower|workstation|optiplex|precision)\b|alienware\s*aurora/i.test(text)) {
      return 'pc-case';
    }
  }
  if (app === 'cindy-host') return 'server';
  return null;
}

/**
 * 推导设备的自动默认预设图标。
 * 返回 null 表示沿用 OS 平台原生标志（PlatformGlyph）。
 */
export function resolveAutoDevicePreset(ctx: AutoDeviceIconContext): DevicePresetIcon | null {
  if (ctx.isCloudHost) return 'cindy';

  const platform = ctx.platform?.toLowerCase() ?? '';
  const mobile = ctx.isMobile ?? isMobilePlatform(ctx.platform ?? null);
  const model = ctx.modelLabel?.trim() ?? '';
  const osVer = ctx.osVersion?.trim() ?? '';
  const name = ctx.name?.trim() ?? '';
  const metaText = [model, osVer].filter(Boolean).join(' ');

  if (mobile || platform === 'ios' || platform === 'android') {
    const mobileText = `${metaText} ${name}`;
    if (/\bipad\b|tablet|matepad|mipad|\btab\s*[a-z0-9]|\bpad\b/i.test(mobileText)) {
      return 'tablet';
    }
    return null;
  }

  if (platform === 'darwin') {
    return matchMacFormFactor(model) ?? matchMacFormFactor(name);
  }

  if (platform === 'linux') {
    return (
      matchLinuxSpecialty(metaText) ??
      matchLinuxSpecialty(name) ??
      matchLinuxDistro(metaText) ??
      matchLinuxDistro(name) ??
      matchLinuxFormFactor(metaText, ctx.app) ??
      matchLinuxFormFactor(name, ctx.app)
    );
  }

  if (platform === 'win32') {
    return matchWindowsFormFactor(metaText, ctx.app) ?? matchWindowsFormFactor(name, ctx.app);
  }

  return null;
}
