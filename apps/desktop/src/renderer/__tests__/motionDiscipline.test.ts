import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const RENDERER_ROOT = join(__dirname, '..');

const PATTERNS: Array<{ rule: string; re: RegExp }> = [
  { rule: 'tailwind-duration', re: /(?<![\w-])duration-(?!0(?![\d.]))\d+(?![\w-])/g },
  { rule: 'arbitrary-duration', re: /(?<![\w-])duration-\[\d+(?:\.\d+)?m?s\]/g },
  { rule: 'cubic-bezier', re: /(?<!--motion-[\w-]+,\s*)cubic-bezier\(/g },
  { rule: 'arbitrary-animation', re: /(?<![\w-])animate-\[[^\]\s'"`]*?_\d+(?:\.\d+)?m?s/g },
  { rule: 'bare-duration', re: /['"`]\d+(?:\.\d+)?m?s['"`]/g },
  {
    rule: 'inline-transition',
    re: /['"`][^'"`\n]*\b[a-z-]+ \d+(?:\.\d+)?m?s(?: |,|['"`])[^'"`\n]*['"`]/g,
  },
];

const recommendedClass = (prefix: string, token: string) =>
  [prefix, '-', '[var(', token, '-*', ')]'].join('');

const MOTION_LITERAL_DEBT: Record<string, number> = {
  'cindy-brain/ghostCardLive.ts': 1,
  'components/chat/CopyAsImageBlock.tsx': 1,
  'components/chat/GhostToolCard.tsx': 3,
  'components/chat/ImageLightbox.tsx': 2,
  'components/chat/MarkdownMermaidBlock.tsx': 1,
  'components/chat/MermaidLightbox.tsx': 2,
  'components/chat/ModelLightbox.tsx': 1,
  'components/chat/SessionHandoffCard.tsx': 4,
  'components/chat/TextLightbox.tsx': 1,
  'components/chat/ToolPayloadLightbox.tsx': 1,
  'components/chat/VideoLightbox.tsx': 1,
  'components/diff-panel/DiffPanelShell.tsx': 3,
  'components/layout/FadeSwitcher.tsx': 2,
  'components/login/LoginCaptchaOverlay.tsx': 1,
  'components/markdown/codemirrorGithubTheme.ts': 2,
  'components/new-chat/FastModeToggle.tsx': 2,
  'components/new-chat/HomeUsageDashboard.tsx': 1,
  'components/new-chat/ModelSelector.tsx': 2,
  'components/new-chat/ThinkingToggle.tsx': 2,
  'components/new-chat/UnifiedFlyoutHost.tsx': 1,
  'components/settings/ComputerPermissionGuideWindow.tsx': 2,
  'components/settings/ComputerUseSection.tsx': 1,
  'components/settings/RelayServicePanel.tsx': 1,
  'components/settings/SettingsSidebar.tsx': 1,
  'components/settings/UnifiedModelList.tsx': 2,
  'components/settings/VoiceSpeakerEnrollmentDialog.tsx': 1,
  'components/sidebar/GhostMainViewNavEntries.tsx': 1,
  'components/sidebar/Sidebar.tsx': 6,
  'components/sidebar/SidebarTopNav.tsx': 1,
  'components/sidebar/UserInfoSection.tsx': 2,
  'components/splash/SplashScreen.tsx': 2,
  'components/ui/effort-slider.tsx': 2,
  'components/ui/morph-popover.tsx': 2,
  'components/ui/toast/ToastContainer.tsx': 1,
  'contexts/LoginHandoffContext.tsx': 3,
  'features/billing/BillingPage.tsx': 1,
  'features/bots/BotGlancePopover.tsx': 1,
  'features/bots/TeammatesSection.tsx': 1,
  'features/cc-agent/CCAgentSidebarUpper.tsx': 2,
  'features/cc-agent/sidebar/MainListScopeHeader.tsx': 1,
  'features/cc-agent/sidebar/RailNav.tsx': 2,
  'features/cc-agent/sidebar/SessionCard.tsx': 1,
  'features/cc-agent/sidebar/SessionItem.tsx': 1,
  'features/cc-agent/sidebar/sections/DialogueSection.tsx': 1,
  'features/cc-agent/sidebar/sections/PinnedSection.tsx': 1,
  'features/cc-agent/sidebar/sections/ProjectNode.tsx': 2,
  'features/cc-agent/sidebar/sections/ProjectsSection.tsx': 1,
  'features/cc-agent/workdir-browse/FileTabsBar.tsx': 1,
  'features/cc-agent/workdir-browse/SessionTabsBar.tsx': 1,
  'features/plugin/GhostPagePanelHost.tsx': 1,
  'features/plugin/GhostPluginDetailView.tsx': 3,
  'features/plugin/GhostPluginPage.tsx': 3,
  'features/plugin/PluginManagementLayout.tsx': 1,
  'features/scheduler/components/TaskListCell.tsx': 1,
  'features/scheduler/components/TemplateCard.tsx': 1,
  'features/skillhub/SkillhubHomeView.tsx': 2,
  'features/skillhub/components/HomeMarketCard.tsx': 1,
  'features/skillhub/components/SkillDetailLayout.tsx': 1,
};

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, lead: string) => lead + ' '.repeat(m.length - lead.length));
}

function collectFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === '__tests__' || name === 'node_modules' || name === 'generated') continue;
      if (dir === RENDERER_ROOT && name === 'themes') continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) files.push(p);
    }
  };
  walk(RENDERER_ROOT);
  return files;
}

export function findMotionLiterals(source: string): Array<{ rule: string; match: string; index: number }> {
  const code = stripComments(source);
  const hits: Array<{ rule: string; match: string; index: number }> = [];
  for (const { rule, re } of PATTERNS) {
    for (const m of code.matchAll(re)) hits.push({ rule, match: m[0], index: m.index ?? 0 });
  }
  return hits;
}

describe('motion discipline (DESIGN.md §14.4 motion tokens, D-04)', () => {
  it('flags hardcoded durations and curves, and accepts motion tokens', () => {
    const bad = [
      "'transition-[width] duration-[250ms] ease-[cubic-bezier(0.4,0,0.2,1)]'",
      "el.style.transition = 'transform 300ms ease-out';",
      "'transition-opacity duration-150'",
      "{ transition: 'left 250ms cubic-bezier(0.4, 0, 0.2, 1)' }",
      "{ transition: 'transform var(--motion-base) cubic-bezier(0.4,0,0.2,1)' }",
      "{ transitionDuration: '300ms' }",
      "el.animate(frames, { duration: PULSE_MS, easing: 'cubic-bezier(0, 0, 0.2, 1)' })",
      "'animate-[sidebar-peek-in_200ms_ease-out]'",
    ];
    for (const line of bad) expect(findMotionLiterals(line), line).not.toHaveLength(0);
    const good = [
      "'transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:duration-0'",
      "el.style.transition = 'transform var(--motion-base) var(--motion-ease-move)';",
      "{ transition: 'left var(--motion-base) var(--motion-ease-move)' }",
      '// 旧值 duration-[250ms] 只出现在注释里',
      'const timeoutMs = 250;',
      "'transition-transform duration-[var(--motion-base,200ms)] ease-[var(--motion-ease-move,cubic-bezier(0.4,0,0.2,1))]'",
      "'animate-[spin_var(--motion-spinner-cycle)_linear_infinite]'",
    ];
    for (const line of good) expect(findMotionLiterals(line), line).toHaveLength(0);
  });

  it('keeps hardcoded motion literals at or below the registered baseline (shrink-only)', () => {
    const actual = new Map<string, number>();
    const details: string[] = [];
    for (const file of collectFiles()) {
      const hits = findMotionLiterals(readFileSync(file, 'utf8'));
      if (hits.length === 0) continue;
      const key = relative(RENDERER_ROOT, file).split(sep).join('/');
      actual.set(key, hits.length);
      details.push(...hits.map((h) => `${key} [${h.rule}] ${h.match}`));
    }
    const problems: string[] = [];
    for (const [file, count] of actual) {
      const allowed = MOTION_LITERAL_DEBT[file] ?? 0;
      if (count > allowed) {
        problems.push(
          `${file}: ${count} 处写死时长/曲线（登记 ${allowed}）。改用 ${recommendedClass('duration', '--motion')} / ${recommendedClass('ease', '--motion-ease')}，见 DESIGN.md §14.4。`,
        );
      }
    }
    for (const [file, allowed] of Object.entries(MOTION_LITERAL_DEBT)) {
      const count = actual.get(file) ?? 0;
      if (count < allowed) problems.push(`${file}: 实际 ${count} 处，少于登记的 ${allowed}，请同步下调或删除 MOTION_LITERAL_DEBT 登记。`);
    }
    expect(problems, details.join('\n')).toEqual([]);
  });
});
