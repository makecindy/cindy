/**
 * 依据：远程连接提示重设计（旧输入框宽胶囊 ControlledBanner 退场，改由底栏极简计数胶囊、
 * 头像菜单入口、居中 DeviceStatusModal 及新设备一次性提醒承接）。
 * tier: unit
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const R = resolve(__dirname, '..');
const read = (rel: string) => readFileSync(resolve(R, rel), 'utf8').replace(/\r\n?/g, '\n');

const sessionViewSource = read('features/cc-agent/CCAgentSessionView.tsx');
const overlayMetricsSource = read('features/cc-agent/useComposerOverlayMetrics.ts');
const splitViewSource = read('features/cc-agent/OrcaSplitView.tsx');
const routeSource = read('features/cc-agent/OrcaWorkflowRoute.tsx');
const workerPanelSource = read('features/cc-agent/OrcaWorkerPanel.tsx');
const mainLayoutSource = read('components/layout/MainLayout.tsx');
const userInfoSource = read('components/sidebar/UserInfoSection.tsx');
const botGroupSource = read('features/bots/BotGroupChatView.tsx');
const pinnedPlanSource = read('components/new-chat/PinnedPlanPanel.tsx');
const todoListSource = read('components/chat/TodoListCard.tsx');

describe('remote device connection status placement', () => {
  it('retires the legacy composer ControlledBanner from chat and group views', () => {
    expect(sessionViewSource).not.toContain('<ControlledBanner');
    expect(botGroupSource).not.toContain('<ControlledBanner');
    expect(mainLayoutSource).not.toContain('<ControlledBanner');
    expect(routeSource).not.toContain('showControlledBanner');
    expect(splitViewSource).not.toContain('showControlledBanner');
    expect(workerPanelSource).not.toContain('showControlledBanner');
  });

  it('mounts the global DeviceStatusModal, one-time new-device notice, and compact indicators', () => {
    expect(mainLayoutSource).toContain('<DeviceStatusModal />');
    expect(mainLayoutSource).toContain('<NewDeviceArrivalNotice');
    expect(mainLayoutSource).toContain('<DeviceConnectionIndicator variant="header"');
    expect(userInfoSource).toContain('<DeviceConnectionIndicator variant="sidebar"');
    expect(userInfoSource).toContain('<DeviceConnectionIndicator variant="rail"');
    expect(userInfoSource).toContain('openDeviceStatusModal');
  });

  it('keeps the composer center group and plan pill overlay contracts intact', () => {
    expect(sessionViewSource.match(/<PinnedPlanPanel/g)).toHaveLength(1);
    expect(sessionViewSource).toContain(
      'className="mx-auto grid grid-cols-1 grid-rows-1 items-center"',
    );
    expect(sessionViewSource).toContain('className="col-start-1 row-start-1"');
    expect(sessionViewSource).toContain('data-composer-center-group="true"');
    expect(sessionViewSource).toContain('{centeredSlot && <ComposerCenterGroup>{centeredSlot}</ComposerCenterGroup>}');
    expect(sessionViewSource).toContain('className="mb-0"');
    expect(pinnedPlanSource).toContain(
      "cn('mb-1.5 flex h-8 w-auto max-w-full shrink-0 items-center', className)",
    );
    expect(todoListSource).toContain(
      'className="pointer-events-none flex w-auto shrink-0 justify-center"',
    );
    expect(overlayMetricsSource).toContain('const mutationObserver = new MutationObserver(() => {');
    expect(overlayMetricsSource).toContain('ro.unobserve(overlayEl);\n      ro.observe(overlayEl);');
    expect(sessionViewSource).not.toContain('fitContent=');
  });
});
