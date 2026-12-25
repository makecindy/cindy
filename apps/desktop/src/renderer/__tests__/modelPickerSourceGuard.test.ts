import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');

const LOCAL_ONLY_ENTRIES: Record<string, string[]> = {
  'cindy-brain/OneshotModelPinPicker.tsx': ['one-shot-local-request'],
  'cindy-brain/PluginTaskPrefs.tsx': ['one-shot-local-request'],
  'components/settings/SubagentModelSection.tsx': ['subagent-in-parent-task'],
  'features/cc-agent/sidebar/BulkSettingsDialog.tsx': ['local-session-batch'],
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
      const reasons = [...text.matchAll(/['"](subagent-in-parent-task|one-shot-local-request|local-session-batch)['"]/g)]
        .map((match) => match[1]);
      if (/localOnlyReason/.test(text)) found[file] = [...new Set(reasons)];
    }
    expect(found).toEqual(LOCAL_ONLY_ENTRIES);
  });

  it('生产代码不能写死 remoteAgent={undefined} 绕过声明', () => {
    expect(sources.filter(({ text }) => /remoteAgent=\{undefined\}/.test(text)).map(({ file }) => file)).toEqual([]);
  });
});

const ENTRY_PURPOSES: Record<string, string[]> = {
  'cindy-brain/GhostFormDialog.tsx': ['one-shot'],
  'cindy-brain/OneshotModelPinPicker.tsx': ['model-only'],
  'cindy-brain/PluginModelPickerViews.tsx': ['one-shot'],
  'cindy-brain/PluginTaskPrefs.tsx': ['model-only', 'task-config'],
  'components/chat/ForkTargetPicker.tsx': ['task-config'],
  'components/chat/GhostCardModelSelect.tsx': ['one-shot'],
  'components/new-chat/ChatInput.tsx': ['chat'],
  'components/settings/HookWorkspacePrefsEditor.tsx': ['im-config'],
  'components/settings/ImChatSettingsSection.tsx': ['im-config'],
  'components/settings/ImDefaultSettingsSection.tsx': ['im-config'],
  'components/settings/ModelGroupsSection.tsx': ['route-source'],
  'components/settings/RemoteWorkerModelField.tsx': ['task-config'],
  'components/settings/SubagentModelSection.tsx': ['model-only'],
  'features/bots/ChatGroupBotControls.tsx': ['im-config'],
  'features/bots/BotModelChainEditor.tsx': ['task-config'],
  'features/cc-agent/ExistingWorkerRuntimeFields.tsx': ['task-config'],
  'features/cc-agent/WorkerFormFields.tsx': ['task-config'],
  'features/cc-agent/sidebar/BulkSettingsDialog.tsx': ['task-config'],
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
