import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../..');

type Source = 'remote';

const ENTRIES: Record<string, Source> = {
  'app/sessions/new.tsx': 'remote',
  'app/sessions/[sessionId].tsx': 'remote',
  'src/session/CompanionModelChain.tsx': 'remote',
  'src/plugins/PluginScheduleDraft.tsx': 'remote',
  'src/plugins/PluginModelPicker.tsx': 'remote',
  'src/plugins/PluginTaskSettings.tsx': 'remote',
  'src/scheduler/AutomationModelPickerSheet.tsx': 'remote',
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === '__tests__' || name === 'node_modules' ? [] : sourceFiles(path);
    }
    return /\.tsx?$/.test(name) && !/\.test\./.test(name) ? [path] : [];
  });
}

const callers = [...sourceFiles(join(ROOT, 'app')), ...sourceFiles(join(ROOT, 'src'))]
  .map((path) => ({
    file: relative(ROOT, path).split('\\').join('/'),
    text: readFileSync(path, 'utf8'),
  }))
  .filter(({ file, text }) => file !== 'src/session/ModelPickerSheet.tsx' && /<ModelPickerSheet[\s>]/.test(text));

describe('手机模型选择器的来源声明', () => {
  it('实际调用 ModelPickerSheet 的文件与登记清单完全一致', () => {
    expect(callers.map(({ file }) => file).sort()).toEqual(Object.keys(ENTRIES).sort());
  });

  it.each(callers)('$file 将能力请求去重交给传输层，避免等待自身', ({ text }) => {
    expect(text).not.toMatch(/\bfetchAgentCapabilities\s*\(/);
  });

  it.each(callers)('$file 声明来源', ({ file, text }) => {
    expect(ENTRIES[file]).toBe('remote');
    expect(text).toMatch(/remote: \{|remote: remoteSupported|remote: undefined/);
    expect(text).not.toContain('localOnlyReason');
  });
});
