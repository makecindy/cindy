import config from '../../../tailwind.config';
import { UI_TEXT_TOKEN_SIZES, SCALED_TAILWIND_TOKENS, NUMERIC_TEXT_CLASSES } from '../styles/generated/token-mappings';
import { cn } from '../lib/utils';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..');
const SCAN_DIR = join(ROOT, 'src');

const SIZE_WHITELIST = [10, 11, 12, 13, 14, 15, 16, 18, 20, 24, 28] as const;
const SIZE_SET = new Set<number>(SIZE_WHITELIST);
const SEMANTIC_TOKEN_VALUES = {
  xs: 12,
  sm: 14,
  base: 16,
  lg: 18,
  xl: 20,
  '2xl': 24,
  '3xl': 30,
  '4xl': 36,
  '5xl': 48,
} as const;
const WEIGHT_SET = new Set([400, 500, 600]);

const SKIP_FILES = [
  /__tests__\//,
  /\.test\.(ts|tsx)$/,
  /^src\/renderer\/components\/login\/loginDesignTokens\.ts$/,
  /^src\/renderer\/vendor\//,
];

interface Exemption {
  file: string;
  rule: string;
  reason: string;
  signatures: ReadonlyArray<{ match: string; expected: number; context?: string }>;
  debt?: true;
}

const EXEMPTIONS: Exemption[] = [
  {
    file: 'src/renderer/features/region-screenshot/LiveCapturePanel.tsx',
    rule: 'inline-size',
    reason: 'DESIGN.md §3: user-approved 64px recording countdown, centered in a 160px indicator; ordinary controls keep token sizes.',
    signatures: [{ match: 'fontSize …64', expected: 1 }],
  },
  {
    file: 'src/renderer/components/chat/MarkdownRenderer.tsx',
    rule: 'tw-weight',
    reason: 'DESIGN §3: content strong is absolute 700, including nested strong; ordinary UI weights remain capped at 600.',
    signatures: [{ match: 'font-bold', expected: 1 }],
  },
  {
    file: 'src/main/windowsBadgeRenderProcess.ts',
    rule: 'inline-size',
    reason: 'DESIGN.md §2 Windows taskbar attention badge: 16px 系统图标内的 8–12px 拟合数字',
    signatures: [
      { match: 'fontSize …1', expected: 1 },
      { match: 'fontSize …2', expected: 1 },
      { match: 'fontSize …8', expected: 1 },
    ],
  },
  {
    file: 'src/renderer/components/login/LoginControls.tsx',
    rule: 'tw-weight',
    reason: '登录品牌画布 Bold(§16)',
    signatures: [{ match: 'font-bold', expected: 7 }],
  },
  {
    file: 'src/renderer/components/login/LoginControls.tsx',
    rule: 'inline-weight',
    reason: '登录品牌画布 Bold(§16,含 filled/focus 态三元与 style 赋值)',
    signatures: [{ match: 'fontWeight …700', expected: 5 }],
  },
  {
    file: 'src/renderer/components/auth/LegacyMigrationDialog.tsx',
    rule: 'inline-weight',
    reason: '登录品牌画布家族(680→490 缩放),字重按 #1505 拍板豁免',
    signatures: [{ match: 'fontWeight …700', expected: 2 }],
  },
  {
    file: 'src/renderer/components/markdown/codemirrorGithubTheme.ts',
    rule: 'inline-weight',
    reason: 'markdown 内容域:编辑器 strong 语法节点(§3 豁免表「markdown 内容」行)',
    signatures: [{ match: 'fontWeight …bold', expected: 1 }],
  },
  {
    file: 'src/main/oauthResultPage.ts',
    rule: 'string-weight',
    reason: '登录品牌画布家族(自包含品牌页生成器,§3 豁免表)',
    signatures: [{ match: 'font-weight:700', expected: 2 }],
  },
  {
    file: 'src/renderer/styles/globals.css',
    rule: 'css-weight',
    reason: 'hljs 语法高亮主题移植(§3 豁免表,保真优先)',
    signatures: [
      { match: 'font-weight: bold', context: '.dark .hljs-section', expected: 1 },
      { match: 'font-weight: bold', context: '.dark .hljs-strong', expected: 1 },
      {
        match: 'font-weight: bold',
        context: "[data-theme='solarized-light'] .hljs-strong",
        expected: 1,
      },
      {
        match: 'font-weight: bold',
        context:
          "[data-theme='solarized-light'] .hljs-meta .hljs-keyword, [data-theme='solarized-light'] .hljs-meta-keyword",
        expected: 1,
      },
    ],
  },
  {
    file: 'src/renderer/features/first-run-guide/cindy-3d/Cindy3DOnboarding.css',
    rule: 'css-weight',
    reason: '3D onboarding 原型标题的视觉字重（保留同事交付的视觉层）',
    signatures: [{ match: 'font-weight: 730', expected: 1 }],
  },
  {
    file: 'src/renderer/components/chat/chatChrome.ts',
    rule: 'arb-size',
    reason: 'DS-9 将既有代码字号与紧凑派生值集中到共享样式；仅迁移签名，不扩大值域',
    signatures: [
      { match: 'text-[length:var(--app-code-font-size)]', expected: 1 },
      { match: 'text-[length:calc(var(--app-code-font-size)_-_1px)]', expected: 1 },
    ],
  },
  {
    file: 'src/renderer/components/chat/GhostSummonCard.tsx',
    rule: 'arb-size',
    reason: '紧凑代码字号派生值',
    signatures: [{ match: 'text-[length:calc(var(--app-code-font-size)_-_1px)]', expected: 1 }],
  },
  {
    file: 'src/renderer/components/chat/MarkdownDiffBlock.tsx',
    rule: 'arb-size',
    reason: '紧凑代码字号派生值',
    signatures: [{ match: 'text-[length:calc(var(--app-code-font-size)_-_1px)]', expected: 1 }],
  },
  {
    file: 'src/renderer/components/chat/MarkdownMermaidBlock.tsx',
    rule: 'arb-size',
    reason: '代码字号变量',
    signatures: [{ match: 'text-[length:var(--app-code-font-size)]', expected: 2 }],
  },
  {
    file: 'src/renderer/components/chat/MarkdownSvgBlock.tsx',
    rule: 'arb-size',
    reason: '代码字号变量',
    signatures: [{ match: 'text-[length:var(--app-code-font-size)]', expected: 1 }],
  },
  {
    file: 'src/renderer/components/chat/MarkdownRenderer.tsx',
    rule: 'arb-size',
    reason: '代码字号变量',
    signatures: [{ match: 'text-[length:var(--app-code-font-size)]', expected: 1 }],
  },
  {
    file: 'src/renderer/components/chat/SystemCard.tsx',
    rule: 'arb-size',
    reason: '紧凑代码字号派生值',
    signatures: [
      { match: 'text-[length:calc(var(--app-code-font-size)_-_1.5px)]', expected: 1 },
      { match: 'text-[length:calc(var(--app-code-font-size)_-_1px)]', expected: 2 },
    ],
  },
  {
    file: 'src/renderer/components/markdown/MermaidSourceEditor.tsx',
    rule: 'arb-size',
    reason: '紧凑代码字号派生值',
    signatures: [{ match: 'text-[length:calc(var(--app-code-font-size)_-_1px)]', expected: 1 }],
  },
  {
    file: 'src/renderer/components/new-chat/PermissionPrompt.tsx',
    rule: 'arb-size',
    reason: '紧凑代码字号派生值',
    signatures: [{ match: 'text-[length:calc(var(--app-code-font-size)_-_1px)]', expected: 1 }],
  },
  {
    file: 'src/renderer/features/skillhub/SkillhubDetailView.tsx',
    rule: 'arb-size',
    reason: '代码字号变量',
    signatures: [{ match: 'text-[length:var(--app-code-font-size)]', expected: 1 }],
  },
];

const fixedLeadingDebt = (file: string, counts: Record<string, number>): Exemption => ({
  file,
  rule: 'fixed-leading',
  reason: 'DESIGN.md §3 固定行高存量债务,分批迁移为无单位比例',
  debt: true,
  signatures: Object.entries(counts).map(([match, expected]) => ({ match, expected })),
});

const FIXED_LEADING_DEBT: Exemption[] = [
  fixedLeadingDebt('src/renderer/cindy-brain/GhostInstallConsentHost.tsx', { 'leading-5': 6 }),
  fixedLeadingDebt('src/renderer/cindy-brain/GhostSettingsWebview.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/cindy-brain/PluginTaskPrefs.tsx', { 'leading-4': 2, 'leading-5': 2 }),
  fixedLeadingDebt('src/renderer/components/chat/AgentTaskCard.tsx', { 'leading-4': 3, 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/components/chat/AgentTaskLiveDetails.tsx', { 'leading-4': 4 }),
  fixedLeadingDebt('src/renderer/components/chat/BotStartedTasks.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/components/chat/GeneratedFilesCard.tsx', { 'leading-5': 4 }),
  fixedLeadingDebt('src/renderer/components/chat/InlineReferenceChip.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/components/chat/SessionHandoffCard.tsx', { 'leading-4': 4, 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/components/chat/UserMessage.tsx', { 'leading-5': 2 }),
  fixedLeadingDebt('src/renderer/components/log-support/StartupLogSupport.tsx', { 'leading-4': 1 }),
  fixedLeadingDebt('src/renderer/components/new-chat/AskUserQuestionPrompt.tsx', { 'leading-5': 2 }),
  fixedLeadingDebt('src/renderer/components/new-chat/FullAccessConfirmContent.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/components/new-chat/GoalIndicator.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/components/new-chat/MentionChipNode.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/components/new-chat/ModelHarnessPicker.tsx', { 'leading-4': 2 }),
  fixedLeadingDebt('src/renderer/components/new-chat/NewGoalDialog.tsx', { 'leading-5': 2 }),
  fixedLeadingDebt('src/renderer/components/new-chat/PastedTextChipNode.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/components/new-chat/PluginConnectionForm.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/components/new-chat/PluginOauthDeviceCode.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/components/new-chat/PluginSetupPrompt.tsx', { 'leading-4': 1, 'leading-5': 8 }),
  fixedLeadingDebt('src/renderer/components/new-chat/RemoteOauthSetupCard.tsx', { 'leading-5': 2 }),
  fixedLeadingDebt('src/renderer/components/settings/AccountDeletionSection.tsx', { 'leading-5': 4 }),
  fixedLeadingDebt('src/renderer/components/settings/ModelAdvancedDrawer.tsx', { 'leading-4': 1, 'leading-5': 4 }),
  fixedLeadingDebt('src/renderer/components/settings/MyDevicesPanel.tsx', { 'leading-4': 1 }),
  fixedLeadingDebt('src/renderer/components/settings/ProviderConnectionDialog.tsx', { 'leading-4': 2, 'leading-5': 3 }),
  fixedLeadingDebt('src/renderer/components/settings/RelayServicePanel.tsx', { 'leading-5': 7 }),
  fixedLeadingDebt('src/renderer/components/settings/SessionShareImportWizard.tsx', { 'leading-8': 1 }),
  fixedLeadingDebt('src/renderer/components/settings/UserProfileCard.tsx', { 'leading-4': 1, 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/components/status/QuotaHoverCard.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/components/title-bar/WindowControls.tsx', { 'leading-6': 1 }),
  fixedLeadingDebt('src/renderer/features/billing/BillingCheckoutDialog.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/billing/BillingPage.tsx', { 'leading-4': 1, 'leading-5': 11, 'leading-7': 1 }),
  fixedLeadingDebt('src/renderer/features/billing/CreditPoolRowView.tsx', { 'leading-4': 1 }),
  fixedLeadingDebt('src/renderer/features/billing/PlanChangeDialog.tsx', { 'leading-5': 2 }),
  fixedLeadingDebt('src/renderer/features/bots/BotAutomationsSettings.tsx', { 'leading-6': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotBasicProfileFields.tsx', { 'leading-6': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotCapabilitySettings.tsx', { 'leading-5': 3 }),
  fixedLeadingDebt('src/renderer/features/bots/BotDmThreadPreview.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotDmThreadViews.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotGlancePopover.tsx', { 'leading-4': 1, 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotGroupChatView.tsx', { 'leading-4': 2, 'leading-5': 2 }),
  fixedLeadingDebt('src/renderer/features/bots/BotGroupLivePreview.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotGroupLiveStatus.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotGroupMentionCard.tsx', { 'leading-4': 2, 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotGroupPlan.tsx', { 'leading-4': 2, 'leading-5': 2, 'leading-6': 2 }),
  fixedLeadingDebt('src/renderer/features/bots/BotGroupSidebarRow.tsx', { 'leading-4': 4, 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotGroupTaskCard.tsx', { 'leading-5': 1, 'leading-6': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotGroupThreadViews.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotGroupTimelineItem.tsx', { 'leading-5': 2 }),
  fixedLeadingDebt('src/renderer/features/bots/BotInvitationWelcome.tsx', { 'leading-6': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotLifecycleSettings.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotMarketDialog.tsx', { 'leading-5': 1, 'leading-6': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotMarketModules.tsx', { 'leading-5': 4 }),
  fixedLeadingDebt('src/renderer/features/bots/BotModelChainEditor.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotProjectsSettings.tsx', { 'leading-5': 3, 'leading-6': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotRosterView.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/BotSettingsBlock.tsx', { 'leading-5': 2 }),
  fixedLeadingDebt('src/renderer/features/bots/BotSettingsDrawer.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/ChatGroupNotificationSettings.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/CindyDeviceRow.tsx', { 'leading-4': 1, 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/RemoteBotSettings.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/RemoteTeammateSettings.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/bots/TeammatesSection.tsx', { 'leading-4': 2, 'leading-5': 3 }),
  fixedLeadingDebt('src/renderer/features/bots/TeammateStatusDot.tsx', { 'leading-4': 1 }),
  fixedLeadingDebt('src/renderer/features/cc-agent/OrcaRemoteLeadBadge.tsx', { 'leading-4': 1 }),
  fixedLeadingDebt('src/renderer/features/cc-agent/SessionBranchTreeDialog.tsx', { 'leading-4': 2, 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/cc-agent/SessionEntryError.tsx', { 'leading-6': 1 }),
  fixedLeadingDebt('src/renderer/features/cc-agent/sidebar/MachineSwitcherMenu.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/cc-agent/sidebar/sections/PinnedSection.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/cc-agent/sidebar/TaskRuntimePluginsDialog.tsx', { 'leading-5': 3 }),
  fixedLeadingDebt('src/renderer/features/plugin/GhostLibrarySection.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/plugin/GhostPluginDetailView.tsx', { 'leading-5': 6 }),
  fixedLeadingDebt('src/renderer/features/plugin/GhostPluginPage.tsx', { 'leading-5': 3 }),
  fixedLeadingDebt('src/renderer/features/plugin/MarketplaceDiscoveryNotice.tsx', { 'leading-4': 3, 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/plugin/MarketplaceGuideDialog.tsx', { 'leading-4': 1, 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/plugin/MarketPluginDetailView.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/plugin/MyPluginsPage.tsx', { 'leading-6': 3 }),
  fixedLeadingDebt('src/renderer/features/plugin/PluginBackgroundTasksSection.tsx', { 'leading-5': 4 }),
  fixedLeadingDebt('src/renderer/features/plugin/PluginControlPointsSection.tsx', { 'leading-5': 2 }),
  fixedLeadingDebt('src/renderer/features/plugin/PluginManagementLayout.tsx', { 'leading-5': 2 }),
  fixedLeadingDebt('src/renderer/features/plugin/PluginPublishDialog.tsx', { 'leading-6': 1 }),
  fixedLeadingDebt('src/renderer/features/plugin/PluginPublisherBadge.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/plugin/PluginScopePicker.tsx', { 'leading-4': 1 }),
  fixedLeadingDebt('src/renderer/features/plugin/RemotePluginConfiguration.tsx', { 'leading-5': 7 }),
  fixedLeadingDebt('src/renderer/features/plugin/RemotePluginCatalogSource.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/plugin/RemotePluginReadOnlyDetail.tsx', { 'leading-5': 4 }),
  fixedLeadingDebt('src/renderer/features/plugin/RetiredFeatureDetail.tsx', { 'leading-5': 2, 'leading-6': 2 }),
  fixedLeadingDebt('src/renderer/features/provider-group/SessionRebalanceChoices.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/right-sidebar/EmptyState.tsx', { 'leading-5': 2 }),
  fixedLeadingDebt('src/renderer/features/right-sidebar/plugins/background-tasks/BackgroundTasksBody.tsx', { 'leading-4': 1, 'leading-5': 3 }),
  fixedLeadingDebt('src/renderer/features/right-sidebar/plugins/background-tasks/WorkflowAgentStrip.tsx', { 'leading-4': 1 }),
  fixedLeadingDebt('src/renderer/features/right-sidebar/plugins/background-tasks/WorkflowProgressTree.tsx', { 'leading-4': 5, 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/right-sidebar/plugins/retired-feature/RetiredFeatureTabBody.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/right-sidebar/plugins/review/DiffViewer/PlainUnifiedDiff.tsx', { 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/right-sidebar/plugins/side-chat/SideChatTabBody.tsx', { 'leading-5': 3 }),
  fixedLeadingDebt('src/renderer/features/right-sidebar/plugins/subagents/DetailView.tsx', { 'leading-4': 4, 'leading-5': 6 }),
  fixedLeadingDebt('src/renderer/features/right-sidebar/plugins/subagents/RunList.tsx', { 'leading-4': 3, 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/right-sidebar/plugins/subagents/SubagentChrome.tsx', { 'leading-4': 3, 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/scheduler/components/ScheduleChips.tsx', { 'leading-4': 5 }),
  fixedLeadingDebt('src/renderer/features/skillhub/SkillhubDetailView.tsx', { 'leading-4': 1, 'leading-5': 1 }),
  fixedLeadingDebt('src/renderer/features/skillhub/SkillhubHomeView.tsx', { 'leading-4': 1, 'leading-5': 3, 'leading-6': 1 }),
  fixedLeadingDebt('src/renderer/features/skillhub/SkillPublishUpdateHint.tsx', { 'leading-4': 1 }),
  fixedLeadingDebt('src/renderer/features/task-tags/TaskTags.tsx', { 'leading-5': 1, 'leading-6': 1 }),
  fixedLeadingDebt('src/renderer/voice-input/VoiceInputDictionaryToast.tsx', { 'leading-5': 2 }),
  fixedLeadingDebt('src/renderer/voice-input/VoiceInputOverlay.tsx', { 'leading-5': 4, 'leading-6': 2 }),
];

const inlineSizeDebt = (file: string, counts: Record<string, number>): Exemption => ({
  file,
  rule: 'inline-literal-size',
  reason: 'DESIGN.md §3 内联字号存量债务,分批迁移为 text-<n>',
  debt: true,
  signatures: Object.entries(counts).map(([match, expected]) => ({ match, expected })),
});

const INLINE_SIZE_DEBT: Exemption[] = [
  inlineSizeDebt('src/renderer/features/skillhub/SkillhubMarketListView.tsx', {
    'fontSize …13': 1,
    'fontSize …12': 2,
    'fontSize …11': 1,
  }),
  inlineSizeDebt('src/renderer/features/skillhub/SkillhubMarketDetailView.tsx', { 'fontSize …11': 1 }),
  inlineSizeDebt('src/renderer/features/maker-experimental/MakerExperimentalView.tsx', {
    'fontSize …13': 1,
    'fontSize …12': 1,
    'fontSize …11': 2,
  }),
  inlineSizeDebt('src/renderer/components/chat/ModelLightbox.tsx', { 'fontSize …13': 1 }),
  inlineSizeDebt('src/renderer/components/markdown/codemirrorGithubTheme.ts', {
    'fontSize …16': 1,
    'fontSize …15': 1,
    'fontSize …13': 2,
    'fontSize …12': 2,
  }),
];

const INLINE_SIZE_EXEMPTIONS: Exemption[] = [
  {
    file: 'src/renderer/components/login/LoginControls.tsx',
    rule: 'inline-literal-size',
    reason: '登录品牌画布(§3 豁免表「登录 / Splash 品牌画布」行):设计 px 字号',
    signatures: [
      { match: 'fontSize …24', expected: 1 },
      { match: 'fontSize …20', expected: 1 },
    ],
  },
  {
    file: 'src/renderer/components/auth/LegacyMigrationDialog.tsx',
    rule: 'inline-literal-size',
    reason: '登录品牌画布家族(680→490 缩放,§3 豁免表):设计 px 字号',
    signatures: [
      { match: 'fontSize …24', expected: 1 },
      { match: 'fontSize …18', expected: 1 },
      { match: 'fontSize …16', expected: 1 },
    ],
  },
  {
    file: 'src/renderer/components/login/LoginCaptchaOverlay.tsx',
    rule: 'inline-literal-size',
    reason: '登录品牌画布家族(§3 豁免表):设计 px 字号',
    signatures: [
      { match: 'fontSize …16', expected: 1 },
      { match: 'fontSize …13', expected: 4 },
    ],
  },
  {
    file: 'src/renderer/lib/shareConversationImage.ts',
    rule: 'inline-literal-size',
    reason: '生成分享图片的离屏 DOM,按图片像素排版,不跟随 UI 字号(§3 内联字号守卫条)',
    signatures: [{ match: 'fontSize …14', expected: 1 }],
  },
];

const INLINE_SIZE_FIX = '改用 text-<n> 类或 var(--text-<n>),见 docs/design-rules/exceptions/typography.md「内联字号守卫」';

const FIXED_LEADING_FIX =
  '(比例 = 原行高 px ÷ 默认字号 px,精度以乘回默认字号仍得原 px 为准,如 text-13 leading-5 → leading-[1.54]、' +
  'text-12 leading-5 → leading-[1.667];见 docs/design-rules/exceptions/typography.md 行高例外)';

const MONO_NUMERAL_FIX =
  '数字读数用界面字体:去掉 font-mono、保留 tabular-nums;内容是代码、路径或编号时保留 font-mono、去掉 tabular-nums(DESIGN.md §3 Numbers and time)';

function hintFor(rule: string): string {
  if (rule === 'fixed-leading') return ` —— 改成无单位比例${FIXED_LEADING_FIX}`;
  if (rule === 'inline-literal-size') return ` —— ${INLINE_SIZE_FIX}`;
  if (rule === 'mono-numeral') return ` —— ${MONO_NUMERAL_FIX}`;
  return '';
}

export function prepareTsLine(line: string): string | null {
  const t = line.trim();
  if (t.startsWith('//') || t.startsWith('/*')) return null;
  if (t.startsWith('*') && !/^\*\s*[{,]/.test(t)) return null;
  return line.replace(/\s\/\/.*$/, '');
}

export function prepareTsContent(raw: string): string {
  return raw
    .split('\n')
    .map((line) => prepareTsLine(line) ?? '')
    .join('\n');
}

export function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

interface Hit {
  match: string;
  index: number;
  context?: string;
}

export function findTwWeightViolations(text: string): Hit[] {
  return [
    ...[...text.matchAll(/\bfont-(?:thin|extralight|light|bold|extrabold|black)\b/g)],
    ...[...text.matchAll(/\bfont-\[[^\]\n]*\]/g)],
  ].map((m) => ({ match: m[0], index: m.index ?? 0 }));
}

export function findArbitrarySizes(text: string): Hit[] {
  return [
    ...text.matchAll(
      /\btext-\[(?:(?:\d+(?:\.\d+)?|\.\d+)[^\]\n]*|length:[^\]\n]+|(?:calc|clamp|min|max)\([^\]\n]+\)|[a-z-]+)\]/gi,
    ),
    ...text.matchAll(/\[(?:font-size):[^\]\n]+\]/gi),
  ].map((m) => ({ match: m[0], index: m.index ?? 0 }));
}

export function findOffLadderTokenSizes(text: string): Hit[] {
  const hits: Hit[] = [];
  for (const m of text.matchAll(/\btext-(\d+)\b/g)) {
    if (!SIZE_SET.has(Number(m[1]))) hits.push({ match: m[0], index: m.index ?? 0 });
  }
  for (const m of text.matchAll(/\btext-(xl|[2-9]xl)\b/g)) {
    hits.push({ match: m[0], index: m.index ?? 0 });
  }
  return hits;
}

function segmentsAfter(text: string, keyword: string): Hit[] {
  const segments: Hit[] = [];
  for (const m of text.matchAll(new RegExp(`\\b${keyword}\\b\\s*[:=]?\\s*`, 'g'))) {
    const rest = text.slice((m.index ?? 0) + m[0].length);
    const first = rest[0];
    let segment: string;
    if (first === '"' || first === "'" || first === '`') {
      const end = rest.indexOf(first, 1);
      segment = end === -1 ? rest.slice(1) : rest.slice(1, end);
    } else if (first === '{') {
      const end = rest.indexOf('}', 1);
      segment = end === -1 ? rest.slice(1) : rest.slice(1, end);
    } else {
      segment = rest.split(/[,;}\n]/, 1)[0] ?? '';
    }
    segments.push({ match: segment, index: m.index ?? 0 });
  }
  return segments;
}

export function findInlineWeightViolations(text: string): Hit[] {
  const hits: Hit[] = [];
  for (const seg of segmentsAfter(text, 'fontWeight')) {
    let scannable = seg.match;
    let prev: string;
    do {
      prev = scannable;
      scannable = scannable.replace(/[A-Za-z_$][\w$]*\s*\([^()]*\)/g, ' ');
    } while (scannable !== prev);
    for (const m of scannable.matchAll(/\b(\d+(?:\.\d+)?)\b|\b(?:bold(?:er)?|lighter)\b/gi)) {
      if (m[1] && WEIGHT_SET.has(Number(m[1]))) continue;
      hits.push({ match: `fontWeight …${m[0]}`, index: seg.index });
    }
  }
  return hits;
}

export function findInlineSizeViolations(text: string): Hit[] {
  const hits: Hit[] = [];
  for (const seg of segmentsAfter(text, 'fontSize')) {
    if (/[*/]/.test(seg.match)) continue;
    for (const m of seg.match.matchAll(
      /(?<![\w.])(\d+(?:\.\d+)?|\.\d+)(px|r?em|%|pt|pc|ch|ex|q|cm|mm|in|vw|vh|vmin|vmax)?\b/gi,
    )) {
      const unit = m[2]?.toLowerCase();
      if (unit === 'em' || unit === 'rem' || unit === '%') continue;
      if (unit && unit !== 'px') {
        hits.push({ match: `fontSize …${m[0]}(非 px 单位)`, index: seg.index });
        continue;
      }
      if (!SIZE_SET.has(Number(m[1]))) hits.push({ match: `fontSize …${m[1]}`, index: seg.index });
    }
  }
  return hits;
}

export function findInlineLiteralSizes(text: string): Hit[] {
  const hits: Hit[] = [];
  for (const m of text.matchAll(/(\.)?(['"]?)\bfontSize\b\2\s*(:|=(?!=))\s*/g)) {
    if (m[3] === '=' && (!m[1] || m[2])) continue;
    const rest = text.slice((m.index ?? 0) + m[0].length);
    const first = rest[0];
    let value: string;
    if (first === '"' || first === "'" || first === '`') {
      const end = rest.indexOf(first, 1);
      value = end === -1 ? rest.slice(1) : rest.slice(1, end);
    } else {
      value = rest.split(/[,;}\n]/, 1)[0] ?? '';
    }
    if (/[*/]/.test(value)) continue;
    let scannable = value;
    let prev: string;
    do {
      prev = scannable;
      scannable = scannable.replace(/[A-Za-z_$][\w$]*\s*\([^()]*\)/g, ' ');
    } while (scannable !== prev);
    for (const n of scannable.matchAll(/(?<![\w.$-])(\d+(?:\.\d+)?)(px)?(?![\w.%])/gi)) {
      if (SIZE_SET.has(Number(n[1]))) hits.push({ match: `fontSize …${n[1]}`, index: m.index ?? 0 });
    }
  }
  return hits;
}

function cssSelectorContextAt(text: string, index: number): string | undefined {
  const before = text.slice(0, index);
  const blockStart = before.lastIndexOf('{');
  const blockEnd = before.lastIndexOf('}');
  if (blockStart <= blockEnd) return undefined;
  const selector = before
    .slice(blockEnd + 1, blockStart)
    .trim()
    .replace(/\s+/g, ' ');
  return selector || undefined;
}

export function findStringWeightViolations(
  text: string,
  options: { includeSelectorContext?: boolean } = {},
): Hit[] {
  const hits: Hit[] = [];
  for (const m of text.matchAll(/font-weight\s*:\s*([^;}\n]+)/gi)) {
    const value = m[1]
      .replace(/\s*!important\s*$/i, '')
      .trim()
      .toLowerCase();
    if (!value) continue;
    if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) {
      if (WEIGHT_SET.has(Number(value))) continue;
    } else if (!/^(?:bold(?:er)?|lighter)$/.test(value)) {
      continue;
    }
    const index = m.index ?? 0;
    hits.push({
      match: m[0].replace(/\s+/g, ' ').slice(0, 60),
      index,
      ...(options.includeSelectorContext ? { context: cssSelectorContextAt(text, index) } : {}),
    });
  }
  return hits;
}

export function findFontShorthands(text: string): Hit[] {
  const hits: Hit[] = [];
  const candidates: Hit[] = [];
  for (const m of text.matchAll(/\bfont\s*:\s*(['"`])([^'"`\n]*)\1/gi)) {
    candidates.push({ match: m[2], index: m.index ?? 0 });
  }
  for (const m of text.matchAll(/\bfont\s*:\s*([^;,}'"]*)/gi)) {
    candidates.push({ match: m[1], index: m.index ?? 0 });
  }
  for (const c of candidates) {
    const value = c.match.replace(/\s+/g, ' ').trim();
    if (!value || value === 'inherit' || /&&|\|\|/.test(value)) continue;
    const unitForm =
      /(?:\d+(?:\.\d+)?|\.\d+)(?:px|r?em|pt|pc|ch|ex|q|cm|mm|in|vw|vh|vmin|vmax)\b/i.test(value);
    const systemKeyword = /^(?:caption|icon|menu|message-box|small-caption|status-bar)\b/i.test(
      value,
    );
    const sizeKeywordShorthand =
      /^(?:xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large|smaller|larger)\b\s+\S/i.test(
        value,
      );
    const styleKeywordShorthand =
      /^(?:normal|italic|oblique|bold|bolder|lighter|small-caps|(?:ultra-|extra-|semi-)?(?:condensed|expanded)|[+-]?(?:\d+(?:\.\d+)?|\.\d+))\s+\S/i.test(
        value,
      );
    const varForm = /^var\(/i.test(value);
    const globalKeyword = /^(?:initial|unset|revert(?:-layer)?)\b/i.test(value);
    if (
      unitForm ||
      systemKeyword ||
      sizeKeywordShorthand ||
      styleKeywordShorthand ||
      varForm ||
      globalKeyword
    ) {
      hits.push({ match: `font: ${value}`.slice(0, 60), index: c.index });
    }
  }
  return hits;
}

const SIZE_TOKEN_IN_CLASS = /\btext-(?:\d+|xs|sm|base|lg)\b/;
const FIXED_LEADING_IN_CLASS = /(?<![\w-])leading-(?:\[\d*\.?\d+(?:px|rem)\]|(?:10|[3-9])(?![\w.[-]))/g;

function matchBalanced(text: string, openIndex: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === open) depth += 1;
    else if (text[i] === close) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

function classValueRegions(text: string): Array<{ start: number; end: number }> {
  const regions: Array<{ start: number; end: number }> = [];
  for (const m of text.matchAll(/className\s*=\s*/g)) {
    const at = (m.index ?? 0) + m[0].length;
    const ch = text[at];
    if (ch === '{') {
      regions.push({ start: at, end: matchBalanced(text, at, '{', '}') });
    } else if (ch === '"' || ch === "'" || ch === '`') {
      const end = text.indexOf(ch, at + 1);
      regions.push({ start: at, end: end === -1 ? text.length : end + 1 });
    }
  }
  for (const m of text.matchAll(/\b(?:cn|clsx|twMerge)\s*\(/g)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    regions.push({ start: open, end: matchBalanced(text, open, '(', ')') });
  }
  for (const m of text.matchAll(/(['"`])(?:(?!\1)[^\\\n]|\\.)*\1/g)) {
    regions.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  }
  return regions;
}

function findFixedLeadingWithScalingToken(text: string): Hit[] {
  const byIndex = new Map<number, Hit>();
  for (const region of classValueRegions(text)) {
    const slice = text.slice(region.start, region.end);
    const token = SIZE_TOKEN_IN_CLASS.exec(slice);
    if (!token) continue;
    for (const m of slice.matchAll(FIXED_LEADING_IN_CLASS)) {
      const index = region.start + (m.index ?? 0);
      if (!byIndex.has(index)) byIndex.set(index, { match: m[0], index, context: token[0] });
    }
  }
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

function findMonoNumerals(text: string): Hit[] {
  const hits: Hit[] = [];
  for (const literal of text.matchAll(/(['"`])(?:(?!\1)[^\\\n]|\\.)*\1/g)) {
    if (!/(?<![\w-])tabular-nums(?![\w-])/.test(literal[0])) continue;
    for (const m of literal[0].matchAll(/(?<![\w-])font-mono(?![\w-])/g)) {
      hits.push({ match: m[0], index: (literal.index ?? 0) + (m.index ?? 0) });
    }
  }
  return hits;
}

function collectFiles(exts: RegExp): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        walk(p);
        continue;
      }
      if (!exts.test(name)) continue;
      const rel = relative(ROOT, p).split(sep).join('/');
      if (!SKIP_FILES.some((re) => re.test(rel))) files.push(rel);
    }
  };
  walk(SCAN_DIR);
  return files;
}

interface Violation {
  file: string;
  line: number;
  rule: string;
  match: string;
  context?: string;
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function scan(): Violation[] {
  const violations: Violation[] = [];
  const push = (file: string, text: string, rule: string, hits: Hit[]) => {
    for (const h of hits)
      violations.push({
        file,
        line: lineOf(text, h.index),
        rule,
        match: h.match,
        ...(h.context ? { context: h.context } : {}),
      });
  };

  for (const rel of collectFiles(/\.(ts|tsx|html)$/)) {
    const text = prepareTsContent(readFileSync(join(ROOT, rel), 'utf8'));
    push(rel, text, 'tw-weight', findTwWeightViolations(text));
    push(rel, text, 'arb-size', findArbitrarySizes(text));
    push(rel, text, 'token-size', findOffLadderTokenSizes(text));
    push(rel, text, 'inline-weight', findInlineWeightViolations(text));
    push(rel, text, 'inline-size', findInlineSizeViolations(text));
    if (rel.startsWith('src/renderer/')) {
      push(rel, text, 'inline-literal-size', findInlineLiteralSizes(text));
    }
    push(rel, text, 'string-weight', findStringWeightViolations(text));
    push(rel, text, 'font-shorthand', findFontShorthands(text));
    push(rel, text, 'fixed-leading', findFixedLeadingWithScalingToken(text));
    push(rel, text, 'mono-numeral', findMonoNumerals(text));
  }
  for (const rel of collectFiles(/\.css$/)) {
    const text = stripCssComments(readFileSync(join(ROOT, rel), 'utf8'));
    push(
      rel,
      text,
      'css-weight',
      findStringWeightViolations(text, { includeSelectorContext: true }),
    );
    push(rel, text, 'font-shorthand', findFontShorthands(text));
  }
  return violations;
}

export function parseNumericConfigMappings(config: string): Array<readonly [number, number]> {
  const fontSizeBlock = /fontSize:\s*\{([\s\S]*?)^\s*\},\s*borderRadius:/m.exec(config)?.[1] ?? '';
  return [...fontSizeBlock.matchAll(/^\s*(\d+):\s*['"]var\(--text-(\d+)\)['"]/gm)]
    .map((m) => [Number(m[1]), Number(m[2])] as const)
    .sort(([a], [b]) => a - b);
}

export function parseNumericCssMappings(css: string): Array<readonly [number, number]> {
  return [...css.matchAll(/--text-(\d+):\s*(\d+)px;/g)]
    .map((m) => [Number(m[1]), Number(m[2])] as const)
    .sort(([a], [b]) => a - b);
}

describe('typography discipline (DESIGN.md §3, #1505)', () => {
  it('keeps weights and sizes on the ladder; exemption hit counts stay exact', () => {
    const violations = scan();
    const keyOf = (file: string, rule: string) => `${file} ${rule}`;
    const allExemptions = [
      ...EXEMPTIONS,
      ...FIXED_LEADING_DEBT,
      ...INLINE_SIZE_DEBT,
      ...INLINE_SIZE_EXEMPTIONS,
    ];
    const exemptionByKey = new Map(allExemptions.map((e) => [keyOf(e.file, e.rule), e]));
    expect(exemptionByKey.size).toBe(allExemptions.length);
    for (const e of FIXED_LEADING_DEBT) {
      expect(e.file).not.toMatch(/^src\/renderer\/components\/ui\//);
      for (const s of e.signatures) expect(s.match).not.toMatch(/px\]$/);
    }

    const signatureKey = (match: string, context?: string) => `${match} @ ${context ?? '<any>'}`;
    const counts = new Map<string, Map<string, number>>();
    const unexempted: string[] = [];
    for (const v of violations) {
      const key = keyOf(v.file, v.rule);
      const exemption = exemptionByKey.get(key);
      if (exemption) {
        const signature = exemption.signatures.find(
          (s) => s.match === v.match && (!s.context || s.context === v.context),
        );
        if (!signature) {
          unexempted.push(
            `${v.file}:${v.line} [${v.rule}] ${v.match}（未登记的豁免命中）${hintFor(v.rule)}`,
          );
          continue;
        }
        const bucket = counts.get(key) ?? new Map<string, number>();
        bucket.set(
          signatureKey(v.match, signature.context),
          (bucket.get(signatureKey(v.match, signature.context)) ?? 0) + 1,
        );
        counts.set(key, bucket);
      } else {
        unexempted.push(`${v.file}:${v.line} [${v.rule}] ${v.match}${hintFor(v.rule)}`);
      }
    }

    const exemptionDrift: string[] = [];
    for (const e of allExemptions) {
      const actual = counts.get(keyOf(e.file, e.rule)) ?? new Map<string, number>();
      for (const signature of e.signatures) {
        const hits = actual.get(signatureKey(signature.match, signature.context)) ?? 0;
        if (hits !== signature.expected) {
          const debtList = e.rule === 'inline-literal-size' ? 'INLINE_SIZE_DEBT' : 'FIXED_LEADING_DEBT';
          const fix =
            e.rule === 'inline-literal-size' ? INLINE_SIZE_FIX : `改无单位比例${FIXED_LEADING_FIX}`;
          const advice = e.debt
            ? hits > signature.expected
              ? `存量债务只减不增,新增处请${fix}`
              : `债务已减少,请同步下调 ${debtList} 基线(归零即删整条)`
            : hits > signature.expected
              ? '有人蹭豁免,新增处必须自证或归梯'
              : '豁免已过期,请同步删登记';
          exemptionDrift.push(
            `${e.file} [${e.rule}] ${signature.match} 登记 ${signature.expected} 次,实测 ${hits} 次 —— ${advice}`,
          );
        }
      }
    }

    expect(unexempted).toEqual([]);
    expect(exemptionDrift).toEqual([]);
  });

  it('mirrors the independent size ladder across generated values and actual consumers', () => {
    const expected = [...SIZE_WHITELIST].sort((a, b) => a - b);
    expect(Object.entries(UI_TEXT_TOKEN_SIZES).map(([key, value]) => [Number(key), value])).toEqual(expected.map(n => [n, n]));
    expect(SCALED_TAILWIND_TOKENS).toEqual({ xs: 12, sm: 14, base: 16, lg: 18, xl: 20, '2xl': 24, '3xl': 30, '4xl': 36, '5xl': 48 });
    const TAILWIND_FONT_SIZE = config.theme?.extend?.fontSize as Record<string, unknown>;
    for (const n of expected) expect(TAILWIND_FONT_SIZE[n]).toBe(`var(--text-${n})`);
    for (const key of Object.keys(SCALED_TAILWIND_TOKENS)) expect(TAILWIND_FONT_SIZE[key]).toEqual([`var(--text-${key})`, { lineHeight: `var(--text-${key}-line-height)` }]);
    const css = readFileSync(join(ROOT, 'src/renderer/styles/generated/tokens.css'), 'utf8');
    expect(parseNumericCssMappings(css)).toEqual(expected.map(n => [n, n]));
    const globals = readFileSync(join(ROOT, 'src/renderer/styles/globals.css'), 'utf8');
    expect(globals).toContain("@import './generated/tokens.css'");
    expect(parseNumericCssMappings(globals)).toEqual([]);
    const hook = readFileSync(join(ROOT, 'src/renderer/hooks/useFontSettings.ts'), 'utf8');
    expect(hook).toContain("from '../styles/generated/token-mappings'");
    expect(hook).not.toMatch(/UI_TEXT_TOKEN_SIZES\s*=/);
  });

  it('keeps the actual tailwind-merge font-size consumer in sync', () => {
    const expected = [...SIZE_WHITELIST];
    expect(NUMERIC_TEXT_CLASSES.map(Number)).toEqual(expected);
    for (const a of expected) for (const b of expected) {
      expect(cn(`text-${a}`, `text-${b}`)).toBe(`text-${b}`);
    }
  });

  describe('checker fixtures', () => {
    const matches = (hits: Hit[]) => hits.map((h) => h.match);

    it('flags red samples', () => {
      expect(matches(findTwWeightViolations('className="text-12 font-bold"'))).toEqual([
        'font-bold',
      ]);
      expect(matches(findTwWeightViolations('font-[550]'))).toEqual(['font-[550]']);
      expect(findTwWeightViolations('cn("font-bold font-black")')).toHaveLength(2);
      expect(matches(findArbitrarySizes('className="text-[12.5px]"'))).toEqual(['text-[12.5px]']);
      expect(matches(findFixedLeadingWithScalingToken('className="text-14 leading-[18px]"'))).toEqual(
        ['leading-[18px]'],
      );
      expect(
        findFixedLeadingWithScalingToken('className="text-sm leading-[18px]"'),
      ).toHaveLength(1);
      expect(
        findFixedLeadingWithScalingToken(
          ['className={cn(', "  'text-14 flex-1',", "  'leading-[22px]',", ')}'].join('\n'),
        ),
      ).toHaveLength(1);
      expect(
        findFixedLeadingWithScalingToken('className={cn("text-13", "leading-[16px]")}'),
      ).toHaveLength(1);
      expect(
        matches(findFixedLeadingWithScalingToken('className="text-13 leading-5 md:leading-10"')),
      ).toEqual(['leading-5', 'leading-10']);
      expect(matches(findFixedLeadingWithScalingToken('className="text-12 leading-3"'))).toEqual([
        'leading-3',
      ]);
      expect(
        matches(findFixedLeadingWithScalingToken('className="text-sm leading-[1.25rem]"')),
      ).toEqual(['leading-[1.25rem]']);
      expect(
        findFixedLeadingWithScalingToken("const ROW = 'flex text-13 leading-5 text-[var(--x)]';"),
      ).toHaveLength(1);
      expect(findFixedLeadingWithScalingToken('const ROW = `text-13 leading-5`;')).toHaveLength(1);
      expect(
        findFixedLeadingWithScalingToken('const ROW = `text-13 ${active ? "font-medium" : ""} leading-5`;'),
      ).toHaveLength(1);
      expect(findArbitrarySizes('text-[9px] text-[8px]')).toHaveLength(2);
      expect(findArbitrarySizes('text-[0.75rem]')).toHaveLength(1);
      expect(findArbitrarySizes('text-[.75rem]')).toHaveLength(1);
      expect(findArbitrarySizes('text-[length:calc(9px+1vw)]')).toHaveLength(1);
      expect(findArbitrarySizes('text-[length:env(safe-area-inset-top,_9px)]')).toHaveLength(1);
      expect(findArbitrarySizes('text-[9dvh] text-[1lh] text-[1cqw]')).toHaveLength(3);
      expect(findArbitrarySizes('text-[calc(9px+1vw)] text-[clamp(9px,1vw,12px)]')).toHaveLength(2);
      expect(findArbitrarySizes('text-[length:var(--app-code-font-size)]')).toHaveLength(1);
      expect(findArbitrarySizes('[font-size:9px] [font-size:17px]')).toHaveLength(2);
      expect(findArbitrarySizes('text-[50%] text-[xx-small] text-[future-size-keyword]')).toHaveLength(3);
      expect(findArbitrarySizes('text-[.12px]')).toHaveLength(1);
      expect(findArbitrarySizes('text-[12PX]')).toHaveLength(1);
      expect(findArbitrarySizes('text-[17pt]')).toHaveLength(1);
      expect(findArbitrarySizes('text-[length:.75rem]')).toHaveLength(1);
      expect(matches(findOffLadderTokenSizes('className="text-17 font-medium"'))).toEqual([
        'text-17',
      ]);
      expect(matches(findOffLadderTokenSizes('text-xl text-2xl text-3xl text-9xl'))).toEqual([
        'text-xl',
        'text-2xl',
        'text-3xl',
        'text-9xl',
      ]);
      expect(findInlineWeightViolations('fontWeight: 700,')).toHaveLength(1);
      expect(findInlineWeightViolations("fontWeight: 'bold' }")).toHaveLength(1);
      expect(findInlineWeightViolations('fontWeight: 550,')).toHaveLength(1);
      expect(findInlineWeightViolations("fontWeight: '650' }")).toHaveLength(1);
      expect(findInlineWeightViolations('fontWeight: 999,')).toHaveLength(1);
      expect(findInlineWeightViolations('fontWeight: 1000,')).toHaveLength(1);
      expect(findInlineWeightViolations('fontWeight: 50,')).toHaveLength(1);
      expect(findInlineWeightViolations('fontWeight: filled ? 700 : 400,')).toHaveLength(1);
      expect(findInlineWeightViolations("el.style.fontWeight = '700';")).toHaveLength(1);
      expect(findInlineWeightViolations('<Text fontWeight="800">')).toHaveLength(1);
      expect(findInlineWeightViolations('const s = {\n  fontWeight:\n    800,\n};')).toHaveLength(
        1,
      );
      expect(findInlineSizeViolations('const s = {\n  fontSize:\n    17,\n};')).toHaveLength(1);
      expect(findStringWeightViolations('.x {\n  font-weight:\n    900;\n}')).toHaveLength(1);
      expect(findFontShorthands('font:\n  normal 700 12px/22px sans-serif;')).toHaveLength(1);
      expect(findInlineSizeViolations('fontSize: 17,')).toHaveLength(1);
      expect(findInlineSizeViolations("fontSize: '.12px',")).toHaveLength(1);
      expect(findInlineSizeViolations("fontSize: '12.5px' }")).toHaveLength(1);
      expect(findInlineSizeViolations('fontSize={17}')).toHaveLength(1);
      expect(findInlineSizeViolations("fontSize: '17pt',")).toHaveLength(1);
      expect(findInlineSizeViolations("fontSize: '17ch',")).toHaveLength(1);
      expect(findInlineSizeViolations("fontSize: '17PX',")).toHaveLength(1);
      expect(findInlineSizeViolations("fontSize: '13pt',")).toHaveLength(1);
      expect(matches(findInlineLiteralSizes('style={{ fontSize: 13 }}'))).toEqual(['fontSize …13']);
      expect(matches(findInlineLiteralSizes("style={{ padding: 4, fontSize: '12px' }}"))).toEqual([
        'fontSize …12',
      ]);
      expect(matches(findInlineLiteralSizes("marker.style.fontSize = '14px';"))).toEqual([
        'fontSize …14',
      ]);
      expect(findInlineLiteralSizes('fontSize: active ? 13 : 12,')).toHaveLength(2);
      expect(matches(findInlineLiteralSizes("style={{ 'fontSize': 13 }}"))).toEqual(['fontSize …13']);
      expect(matches(findInlineLiteralSizes('style={{ "fontSize": "13px" }}'))).toEqual(['fontSize …13']);
      expect(matches(findStringWeightViolations('font-weight:700;color:red'))).toEqual([
        'font-weight:700',
      ]);
      expect(findStringWeightViolations('h1{font-weight:700} h2{font-weight:900}')).toHaveLength(2);
      expect(findStringWeightViolations('font-weight: bold;')).toHaveLength(1);
      const selectorBound = findStringWeightViolations(
        '.hljs-strong { font-weight: bold; } .ordinary-ui { font-weight: bold; }',
        { includeSelectorContext: true },
      );
      expect(selectorBound.map((hit) => hit.context)).toEqual(['.hljs-strong', '.ordinary-ui']);
      expect(findStringWeightViolations(stripCssComments('* { font-weight: 900; }'))).toHaveLength(
        1,
      );
      expect(
        findStringWeightViolations(prepareTsContent('const css = `\n* { font-weight: 900; }\n`;')),
      ).toHaveLength(1);
      expect(
        findStringWeightViolations(
          prepareTsContent('const css = `\n*{box-sizing:border-box}\n.a{font-weight:900}\n`;'),
        ),
      ).toHaveLength(1);
      expect(findFontShorthands('font: 600 12px/22px sans-serif;')).toHaveLength(1);
      expect(findFontShorthands('font: normal 700 12px/22px sans-serif;')).toHaveLength(1);
      expect(findFontShorthands('font : 900 12px sans-serif;')).toHaveLength(1);
      expect(findFontShorthands('font: bold 1.2em serif;')).toHaveLength(1);
      expect(findFontShorthands('font: caption;')).toHaveLength(1);
      expect(findFontShorthands('font: bold medium system-ui;')).toHaveLength(1);
      expect(findFontShorthands('font: medium serif;')).toHaveLength(1);
      expect(findFontShorthands('font: large Arial;')).toHaveLength(1);
      expect(findFontShorthands('font: var(--marker-font);')).toHaveLength(1);
      expect(findFontShorthands('font: initial;')).toHaveLength(1);
      expect(findFontShorthands('font: unset;')).toHaveLength(1);
      expect(findFontShorthands('font: revert;')).toHaveLength(1);
      expect(findFontShorthands("style={{ font: 'bold 12px system-ui' }}")).toHaveLength(1);
      expect(findFontShorthands('style={{ font: "caption" }}')).toHaveLength(1);
      expect(findFontShorthands('font: CAPTION;')).toHaveLength(1);
      expect(findFontShorthands('FONT: medium serif;')).toHaveLength(1);
      expect(findStringWeightViolations('FONT-WEIGHT: 900;')).toHaveLength(1);
      expect(findStringWeightViolations('font-weight: BOLD;')).toHaveLength(1);
      expect(findStringWeightViolations('font-weight: lighter;')).toHaveLength(1);
      expect(findStringWeightViolations('font-weight: 400.5;')).toHaveLength(1);
      expect(findStringWeightViolations('font-weight: 500.5;')).toHaveLength(1);
      expect(findStringWeightViolations('font-weight: 600.5;')).toHaveLength(1);
      expect(findStringWeightViolations('font-weight: 900 !important;')).toHaveLength(1);
      expect(findInlineWeightViolations("fontWeight: 'lighter' }")).toHaveLength(1);
      expect(findInlineWeightViolations("fontWeight: 'BOLD' }")).toHaveLength(1);
      expect(findInlineWeightViolations("fontWeight: 'Bolder' }")).toHaveLength(1);
      expect(findInlineWeightViolations('fontWeight: (700),')).toHaveLength(1);
      expect(findInlineWeightViolations('fontWeight: active ? 700 : toWeight(500),')).toHaveLength(
        1,
      );
      expect(findInlineWeightViolations('fontWeight: active ? toWeight(500) : 800,')).toHaveLength(
        1,
      );
      expect(findFontShorthands('font: 50 medium serif;')).toHaveLength(1);
      expect(findFontShorthands('font: 1000 medium serif;')).toHaveLength(1);
      expect(findFontShorthands('font: 700.5 medium serif;')).toHaveLength(1);
      expect(findFontShorthands('font: +700 medium serif;')).toHaveLength(1);
      expect(findStringWeightViolations('font-weight: +700;')).toHaveLength(1);
      expect(findStringWeightViolations('font-weight: .5;')).toHaveLength(1);
      expect(
        parseNumericConfigMappings(`fontSize: {\n  12: 'var(--text-9)',\n},\nborderRadius: {}`),
      ).not.toEqual([[12, 12]]);
      expect(parseNumericCssMappings(':root { --text-12: 9px; }')).not.toEqual([[12, 12]]);
      expect(parseNumericCssMappings(':root { --text-12: 12px; --text-17: 17px; }')).not.toEqual([
        [12, 12],
      ]);
      expect(
        matches(findMonoNumerals('className="shrink-0 font-mono text-12 tabular-nums"')),
      ).toEqual(['font-mono']);
      expect(findMonoNumerals("cn('tabular-nums text-11 font-mono', open && 'x')")).toHaveLength(1);
    });

    it('passes green samples', () => {
      expect(findTwWeightViolations('className="font-medium font-semibold font-normal"')).toEqual(
        [],
      );
      expect(findArbitrarySizes('text-[var(--md-h1-fg)]')).toEqual([]);
      expect(findFixedLeadingWithScalingToken('className="text-14 leading-[1.571]"')).toEqual([]);
      expect(findFixedLeadingWithScalingToken('className="leading-[22px] text-[var(--x)]"')).toEqual(
        [],
      );
      expect(findFixedLeadingWithScalingToken('className="text-14 leading-snug"')).toEqual([]);
      expect(
        findFixedLeadingWithScalingToken(
          'className="text-13 leading-none leading-[1.5em] leading-1 x-leading-5 leading-5x"',
        ),
      ).toEqual([]);
      expect(findFixedLeadingWithScalingToken("const A = 'text-13'; const B = 'leading-5';")).toEqual(
        [],
      );
      expect(findArbitrarySizes('text-[var(--app-code-font-size)]')).toEqual([]);
      expect(
        findOffLadderTokenSizes('className="text-xs text-sm text-base text-lg text-12 text-28"'),
      ).toEqual([]);
      expect(findInlineWeightViolations('fontWeight: 500,')).toEqual([]);
      expect(findInlineWeightViolations('fontWeight: active ? 600 : 500,')).toEqual([]);
      expect(findInlineWeightViolations('fontWeight: 500, width: 300 }')).toEqual([]);
      expect(findInlineSizeViolations('fontSize: 13,')).toEqual([]);
      expect(findInlineSizeViolations("fontSize: '13px' }")).toEqual([]);
      expect(findInlineSizeViolations('fontSize: CONTROL.fontSize,')).toEqual([]);
      expect(findInlineLiteralSizes("fontSize: 'var(--text-13)',")).toEqual([]);
      expect(findInlineLiteralSizes('fontSize: CONTROL.fontSize,')).toEqual([]);
      expect(findInlineLiteralSizes("fontSize: '0.92em',")).toEqual([]);
      expect(findInlineLiteralSizes('fontSize: size * 0.86,')).toEqual([]);
      expect(findInlineLiteralSizes('<text fontSize="10" />')).toEqual([]);
      expect(findInlineLiteralSizes('const fontSize = 12;')).toEqual([]);
      expect(findInlineLiteralSizes('if (terminal.options.fontSize === 13) {}')).toEqual([]);
      expect(findInlineLiteralSizes('fontSize: 64,')).toEqual([]);
      expect(findInlineSizeViolations("fontSize: '2.15em',")).toEqual([]);
      expect(findInlineSizeViolations('fontSize: size * 0.86,')).toEqual([]);
      expect(
        findInlineSizeViolations(
          '<text\n  fontSize="10"\n  fontWeight="500"\n  letterSpacing="0.3"\n/>',
        ),
      ).toEqual([]);
      expect(
        findInlineWeightViolations(
          '<text\n  fontSize="10"\n  fontWeight="500"\n  letterSpacing="0.3"\n/>',
        ),
      ).toEqual([]);
      expect(findStringWeightViolations('font-weight: 600;')).toEqual([]);
      expect(findStringWeightViolations('font-weight: normal;')).toEqual([]);
      expect(findStringWeightViolations('font-weight: NORMAL;')).toEqual([]);
      expect(findStringWeightViolations('font-weight: inherit;')).toEqual([]);
      expect(findStringWeightViolations('font-weight: var(--w);')).toEqual([]);
      expect(findStringWeightViolations('font-weight: 500 !important;')).toEqual([]);
      expect(findFontShorthands("font: 'inherit'")).toEqual([]);
      expect(findFontShorthands('font: inherit;')).toEqual([]);
      expect(findFontShorthands('font: 20,')).toEqual([]);
      expect(findFontShorthands('font: markerFont,')).toEqual([]);
      expect(findFontShorthands('const x = { font: bold && medium };')).toEqual([]);
      expect(findFontShorthands('font: caption || fallback,')).toEqual([]);
      expect(findInlineWeightViolations('fontWeight: toWeight(550),')).toEqual([]);
      expect(findInlineWeightViolations('fontWeight: getWeight(active ? 700 : 500),')).toEqual([]);
      expect(findInlineWeightViolations('fontWeight: f(g(550)),')).toEqual([]);
      expect(findStringWeightViolations('font-weight: +400;')).toEqual([]);
      expect(findInlineWeightViolations('fontWeight: 5e2,')).toEqual([]);
      expect(findInlineWeightViolations('fontWeight: 6_50,')).toEqual([]);
      expect(
        findInlineSizeViolations(prepareTsContent('fontSize: 13, // 对齐 xterm 2024 默认')),
      ).toEqual([]);
      expect(prepareTsLine('  // font-weight: 700 in prose')).toBeNull();
      expect(prepareTsLine(' * jsdoc 续行 font-weight: 700 也是注释')).toBeNull();
      const stripped = stripCssComments('/* font-weight: 900 */\na { font-weight: 900; }');
      const hits = findStringWeightViolations(stripped);
      expect(hits).toHaveLength(1);
      expect(stripped.slice(0, hits[0].index).split('\n')).toHaveLength(2);
      expect(findMonoNumerals('className="text-12 tabular-nums"')).toEqual([]);
      expect(findMonoNumerals('className="truncate font-mono text-11"')).toEqual([]);
      expect(findMonoNumerals("cn(mono && 'font-mono text-11', tabular && 'tabular-nums')")).toEqual([]);
    });
  });
});
