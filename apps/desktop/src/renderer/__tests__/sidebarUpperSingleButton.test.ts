import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const sidebarSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentSidebarUpper.tsx'),
  'utf8',
);

describe('sidebar 顶部 + New 单按钮(delayed-create)', () => {
  it('顶部 + 不再暴露 vendor 下拉选项', () => {
    expect(sidebarSource).not.toMatch(/New Claude Session/);
    expect(sidebarSource).not.toMatch(/New Codex Session/);
  });

  it("源码不再 import VendorReadinessBadge / useVendorReadiness", () => {
    expect(sidebarSource).not.toMatch(/VendorReadinessBadge/);
    expect(sidebarSource).not.toMatch(/useVendorReadiness/);
  });

  it("通用新建进入 /cc-agent/new,并带 generic workspace 提示", () => {
    const matches = sidebarSource.match(/guardedNavigate\(['`]\/cc-agent\/new['`],\s*\{\s*state:\s*makeGenericNewMakerRouteState\(location.pathname\)\s*\}\)/g);
    expect(matches).not.toBeNull();
    expect(matches!.length).toBeGreaterThanOrEqual(1);
    expect(sidebarSource).toContain('makeProjectNewMakerRouteState');
    expect(sidebarSource).not.toContain('requestId: Date.now()');
  });

  it('顶部只保留一个统一新建入口,不再暴露单独的新建对话入口', () => {
    expect(sidebarSource).toContain("t('ccAgent.layout.new')");
    expect(sidebarSource).not.toContain("t('ccAgent.layout.newDialogue')");
    expect(sidebarSource).not.toContain("navigate('/cc-agent/new-dialogue')");
  });

  it('handleNewCCS 不再接收 agentKind 参数(签名不带 vendor)', () => {
    expect(sidebarSource).not.toMatch(/handleNewCCS\s*=\s*useCallback\(\s*async\s*\(\s*agentKind/);
    expect(sidebarSource).not.toMatch(/handleNewCCS\(\s*['`]cc['`]\s*\)/);
    expect(sidebarSource).not.toMatch(/handleNewCCS\(\s*['`]codex['`]\s*\)/);
  });

  it('+ New 不再调 createSession(延迟到 NewMakerDraftRoute → handleSend)', () => {
    const matches = sidebarSource.match(/const handleNewCCS = useStableCallback\([\s\S]*?\}\);/g);
    expect(matches).not.toBeNull();
    expect(matches!.length).toBe(1);
    for (const block of matches!) {
      expect(block).not.toMatch(/createSession\b/);
    }
  });
});

describe('Project 行内 + 也对标统一 New(delayed-create)', () => {
  const projectNodeSource = readFileSync(
    resolve(__dirname, '..', 'features', 'cc-agent', 'sidebar', 'sections', 'ProjectNode.tsx'),
    'utf8',
  );

  it('ProjectNode + 按钮不再用 DropdownMenu 包裹 vendor 选项', () => {
    expect(projectNodeSource).not.toMatch(/New Claude Session/);
    expect(projectNodeSource).not.toMatch(/New Codex Session/);
  });

  it('ProjectNode 不再 import VendorReadinessBadge / Readiness 类型', () => {
    expect(projectNodeSource).not.toMatch(/VendorReadinessBadge/);
    expect(projectNodeSource).not.toMatch(/import\s+type\s+\{\s*Readiness\s*\}/);
  });

  it('Project 行内新建会话使用段头新建对话同款图标', () => {
    expect(projectNodeSource).toContain('SquarePen');
    expect(projectNodeSource).toContain('<SquarePen size={14} strokeWidth={2} />');
  });

  it('已有项目和新建项目均通过带保护的统一路由进入 /cc-agent/new', () => {
    const routes = sidebarSource.match(/guardedNavigate\('\/cc-agent\/new',\s*\{\s*state: makeProjectNewMakerRouteState\(\{[^}]+\}\)/g) ?? [];
    expect(routes).toHaveLength(2);
    expect(routes[0]).toContain('deviceId: project.deviceLinkDeviceId ?? null');
    expect(routes[0]).toContain('workingDir: project.workingDir');
    expect(routes[1]).toContain('deviceId: targetDeviceId');
    expect(routes[1]).toContain('workingDir: directory');
    expect(sidebarSource).not.toMatch(/\bnavigate\('\/cc-agent\/new',\s*\{\s*state: makeProjectNewMakerRouteState\(/);
    expect(sidebarSource).not.toContain('patchNewMakerDraft');
  });


});
