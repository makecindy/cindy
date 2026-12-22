import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { sessionAgentRunsOnOtherComputer } from '@/session/sessionAgentSwitch';

function readSource(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('任务列表行首的 Agent 图标', () => {
  it('Agent 在另一台电脑时才带远程标识', () => {
    const visuals = readSource('src/session/HomeListVisuals.tsx');
    expect(visuals).toContain('remote={sessionAgentRunsOnOtherComputer(item.session)}');
    expect(sessionAgentRunsOnOtherComputer({ agentDeviceId: 'device-c' })).toBe(true);
    expect(sessionAgentRunsOnOtherComputer({ agentDeviceId: null })).toBe(false);
    expect(sessionAgentRunsOnOtherComputer({})).toBe(false);
  });

  it('与模型胶囊同一个波纹,图标本身不缩放、不移位', () => {
    const icon = readSource('src/components/MobileVendorIcon.tsx');
    expect(icon).toContain("import { RemoteSourceMark } from '@/session/RemoteSourceMark';");
    expect(icon).toContain(
      '<RemoteSourceMark color={color} inset={{ x: (1 - anchor.x) * size, y: anchor.y * size }} size={size} > {mark} </RemoteSourceMark>',
    );
    expect(icon).toContain(') : ( mark )}');
    expect(icon).not.toContain('scale(');
  });

  it('波纹贴字形右上角,位置与桌面 VendorIcon 同一套', () => {
    const icon = readSource('src/components/MobileVendorIcon.tsx');
    const desktop = readSource('../desktop/src/renderer/components/sidebar/VendorIcon.tsx');
    for (const anchor of ["'claude-code': { x: 0.95, y: 0.13 }", 'codex: { x: 0.9, y: 0.1 }']) {
      expect(icon).toContain(anchor);
    }
    expect(desktop).toContain('cc: { x: 0.95, y: 0.13 }');
    expect(desktop).toContain('codex: { x: 0.9, y: 0.1 }');
    expect(icon).toContain('pi: { x: 0.93, y: 0.19 }');
  });

  it('波纹跟随图标取色,随运行中呼吸一起变化', () => {
    const icon = readSource('src/components/MobileVendorIcon.tsx');
    const animated = icon.indexOf('<Animated.View');
    const remote = icon.indexOf('<RemoteSourceMark color={color}');
    expect(animated).toBeGreaterThan(0);
    expect(remote).toBeGreaterThan(animated);
    expect(icon.indexOf('</Animated.View>')).toBeGreaterThan(remote);
  });
});
