/** Browsing labels for the public marketplace. Keep classification stable across display languages. */
export const pluginMarketCategories = [
  'all', 'productivity', 'communication', 'creative', 'knowledge', 'development', 'assistant', 'lifestyle', 'other',
] as const;
export type PluginMarketCategory = typeof pluginMarketCategories[number];

// Older servers omit the category. Keep their known catalog browsable during rollout.
const publicPlugins = {
  productivity: [
    'closeloop', 'compact-file-browser', 'conversation-map', 'dialogue-cleaner', 'dida365-tasks', 'elyoffice',
    'google-calendar', 'google-drive', 'google-sheets', 'later', 'line-count-checker', 'linear-workbench',
    'multilingual-checker', 'notion-mdplus', 'odoo-suite', 'office-kit', 'omnifocus-manager',
    'onepassword-api', 'open-artifact', 'oss-file-transfer', 'project-board', 'project-groups',
    'session-notes', 'session-title', 'sidecar-studio', 'task-progress', 'tencent-docs', 'ticktick-connector',
    'work-feishu-cli', 'zhixing-dida365',
  ],
  communication: [
    '163-mail', 'allmail', 'cindy-contacts', 'cindy-ping', 'custom-notify', 'desktop-signal',
    'feishu-voice-bridge', 'google-gmail', 'icloud-mail', 'ntfy', 'outlook-mail', 'qq-companion', 'qq-mail',
    'qqbot-for-cindy', 'remote-question-chime', 'session-completion-chime', 'task-voice', 'unified-inbox',
    'x-manager', 'yahoo-mail',
  ],
  creative: [
    'antigravity-imagen', 'character-illustration', 'cindy-art', 'cindy-mermaid', 'daily-spark',
    'extract-sprites', 'flux-draw', 'inkos', 'liangsu', 'libtv', 'local-t2i', 'minimax-voice', 'openart',
    'opendesign-trial', 'spark-board', 'swato-art', 'tapnow', 'task-sketchpad',
  ],
  knowledge: [
    'cindy-academic-skills', 'cindy-notion', 'cindy-web-search', 'ds-note', 'everything-locate',
    'firecrawl-web', 'misakanet', 'nowledge-mem', 'obsidian-vault', 'perplexity', 'podcast-insights',
    'scys-cindy', 'stepfun-search', 'world-bank-open-data',
  ],
  development: [
    'carlos-flow', 'cindy-github', 'cindy-gitlab', 'cindy-simulator', 'cloudflare-api', 'codex-computer-use',
    'gas-bridge', 'gh-market', 'git-flow', 'git-graph', 'herdr-bridge', 'keel', 'live-monitor',
    'local-apifox-docs', 'ponytail', 'pstack', 'sts-mod-toolkit', 'taptap-cli', 'taptap-maker',
    'trajectory-view', 'vercel-mcp', 'virtual-display',
  ],
  assistant: [
    'agent-desktop', 'agentcompass', 'antigravity-acp', 'billion-candy', 'cindy-antigravity-acp',
    'claude-idle-compact', 'claude-warmup', 'decision-gate', 'deepseek-bridge', 'doubao-cindy-acp', 'dsh-acp',
    'egm-runtime', 'ego-card', 'hermes-acp', 'hindsight', 'local-clidex', 'magpie-usage', 'memos-memory',
    'my-browser', 'octop-memory', 'omp-acp', 'opencode-acp', 'openviking-memory', 'prompt-optimizer', 'qoder',
    'quota-glance', 't3-code', 'workbuddy-cindy-acp',
  ],
  lifestyle: [
    'ashare-workbench', 'cycling', 'desktop-pet', 'ext-yfinance', 'incense-temple', 'liang-ledger',
    'mascota-en-tu-escritorio', 'mc-analyze', 'pixel-desktop-companion', 'qpet-desk-pet',
    'tongcheng-chengxin', 'tuya-home', 'xiaochun-companion',
  ],
} satisfies Record<Exclude<PluginMarketCategory, 'all' | 'other'>, string[]>;

const byGhostId = new Map<string, PluginMarketCategory>();
for (const category of pluginMarketCategories) {
  if (category === 'all' || category === 'other') continue;
  for (const id of publicPlugins[category]) byGhostId.set(id, category);
}

export function pluginMarketCategory(item: { ghostId: string; scope: string; sourceType: string; marketCategory?: string }): PluginMarketCategory {
  if (item.scope !== 'public' || item.sourceType !== 'server') return 'other';
  if (item.marketCategory) {
    return pluginMarketCategories.find(category => category !== 'all' && category === item.marketCategory) ?? 'other';
  }
  return byGhostId.get(item.ghostId) ?? 'other';
}
