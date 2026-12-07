/**
 * 所有模型选择器必须包含远程模型；只有运行时确实不能跑到别的电脑的入口才能列为例外。
 * 类型要求每个入口声明来源，这里再把例外锁成清单：新增例外必须同时改这里和
 * docs/product-rules/model-selector-unified.md。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');

const LOCAL_ONLY_ENTRIES: Record<string, string[]> = {
  'cindy-brain/OneshotModelPinPicker.tsx': ['one-shot-local-request'],
  // 只有快问快答、不能建任务的插件仍只限本机；能建任务的插件与普通任务一样列远程来源。
  'cindy-brain/PluginTaskPrefs.tsx': ['one-shot-local-request'],
  'components/settings/SubagentModelSection.tsx': ['subagent-in-parent-task'],
  'components/settings/CompanionTaskModelSetting.tsx': ['companion-task-on-this-computer'],
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

const sources = sourceFiles(ROOT).map((path) => ({
  file: relative(ROOT, path).split('\\').join('/'),
  text: readFileSync(path, 'utf8'),
}));

describe('模型选择器的来源声明', () => {
  it('只限本机的入口与例外清单完全一致', () => {
    const found: Record<string, string[]> = {};
    for (const { file, text } of sources) {
      if (file === 'components/new-chat/ModelSelector.tsx') continue;
      const reasons = [...text.matchAll(/['"](subagent-in-parent-task|one-shot-local-request|companion-task-on-this-computer)['"]/g)]
        .map((match) => match[1]);
      if (/localOnlyReason/.test(text)) found[file] = [...new Set(reasons)];
    }
    expect(found).toEqual(LOCAL_ONLY_ENTRIES);
  });

  it('生产代码不能写死 remoteAgent={undefined} 绕过声明', () => {
    expect(sources.filter(({ text }) => /remoteAgent=\{undefined\}/.test(text)).map(({ file }) => file)).toEqual([]);
  });
});

/**
 * 每个入口声明用途(model-selector-unified §1.2 入口表)，界面由用途决定。类型要求必填；
 * 这里把「哪个文件是哪种用途」锁成清单，改用途或新增入口必须同时改这里和规格里的入口表。
 */
const ENTRY_PURPOSES: Record<string, string[]> = {
  'cindy-brain/GhostFormDialogHost.tsx': ['one-shot'],
  'cindy-brain/OneshotModelPinPicker.tsx': ['model-only'],
  'cindy-brain/PluginModelPickerHost.tsx': ['one-shot'],
  // 能建任务的插件存完整配置；只有快问快答的插件只选模型。
  'cindy-brain/PluginTaskPrefs.tsx': ['model-only', 'task-config'],
  'components/chat/ForkTargetPicker.tsx': ['task-config'],
  'components/chat/GhostCardModelSelect.tsx': ['one-shot'],
  'components/new-chat/ChatInput.tsx': ['chat'],
  'components/settings/CompanionTaskModelSetting.tsx': ['task-config'],
  'components/settings/HookWorkspacePrefsEditor.tsx': ['im-config'],
  'components/settings/ImChatSettingsSection.tsx': ['im-config'],
  'components/settings/ImDefaultSettingsSection.tsx': ['im-config'],
  'components/settings/ModelGroupsSection.tsx': ['route-source'],
  'components/settings/SubagentModelSection.tsx': ['model-only'],
  'features/bots/ChatGroupBotControls.tsx': ['im-config'],
  'features/bots/BotModelChainEditor.tsx': ['task-config'],
  'features/cc-agent/CreateWorkerPopover.tsx': ['task-config'],
  'features/cloud-settings/CloudImSettings.tsx': ['im-config'],
  'features/scheduler/components/ScheduleChips.tsx': ['task-config'],
};

describe('模型选择器的用途声明', () => {
  it('每个入口都写明用途，且与入口表一致', () => {
    const found: Record<string, string[]> = {};
    const missing: string[] = [];
    for (const { file, text } of sources) {
      if (file === 'components/new-chat/ModelSelector.tsx' || file === 'components/new-chat/ModelRouteSelector.tsx') continue;
      for (const match of text.matchAll(/<(ModelSelector|ModelSelectorContent|ModelRouteSelector|ModelRouteSelectorContent)\b([^]*?)(\/?>)/g)) {
        const declared = /\spurpose=(?:"([a-z-]+)"|\{([^}]*)\})/.exec(match[2] ?? '');
        const purposes = declared?.[1] ? [declared[1]] : [...(declared?.[2] ?? '').matchAll(/'([a-z-]+)'/g)].map((m) => m[1]!);
        if (purposes.length === 0) {
          missing.push(`${file}:${text.slice(0, match.index).split('\n').length}`);
          continue;
        }
        found[file] = [...new Set([...(found[file] ?? []), ...purposes])].sort();
      }
    }
    expect(missing).toEqual([]);
    expect(found).toEqual(ENTRY_PURPOSES);
  });
});
