import { describe, expect, it } from 'vitest';

import { describeSessionPermissionScope as describeScope, editRuleFolder, isFileEditToolName } from '../permissionSuggestionScope.js';

const describeSessionPermissionScope = (suggestions: readonly unknown[]) => describeScope(suggestions, {
  editFolder: (path) => `edit ${path}`,
  accessFolder: (path) => `access ${path}`,
});

const sessionRule = (rules: unknown[]) => ({
  type: 'addRules',
  rules,
  behavior: 'allow',
  destination: 'session',
});

describe('editRuleFolder', () => {
  it.each([
    ['//repo/**', '/repo'],
    ['//repo/app/\\[id\\]/a\\*b/c\\\\d/**', '/repo/app/[id]/a*b/c\\d'],
    ['//资料/合同 (1)/**', '/资料/合同 (1)'],
  ])('读出 %s 写明的文件夹', (rule, folder) => { expect(editRuleFolder(rule)).toBe(folder); });

  it.each([undefined, '', '//**', '///**', '///repo/**', '/repo/**', '//repo', '//repo/*/**', '//repo/a?b/**', '//repo/[ab]/**', '~/repo/**'])(
    '%s 没有写明一个具体文件夹', (rule) => { expect(editRuleFolder(rule)).toBeNull(); },
  );

  it('只把改文件的工具算作文件编辑', () => {
    expect(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].every(isFileEditToolName)).toBe(true);
    expect(['Bash', 'Read', 'mcp__files__Write', 'write'].some(isFileEditToolName)).toBe(false);
  });
});

describe('describeSessionPermissionScope', () => {
  it('带 ruleContent 的规则显示成 工具(规则)', () => {
    expect(
      describeSessionPermissionScope([sessionRule([{ toolName: 'Bash', ruleContent: 'curl:*' }])]),
    ).toEqual(['Bash(curl:*)']);
  });

  it('无 ruleContent 的规则只显示工具名(MCP 工具常见)', () => {
    expect(
      describeSessionPermissionScope([sessionRule([{ toolName: 'mcp__feishu__call_tool' }])]),
    ).toEqual(['mcp__feishu__call_tool']);
  });

  it('多条规则全部列出,并按原文去重', () => {
    expect(
      describeSessionPermissionScope([
        sessionRule([
          { toolName: 'Bash', ruleContent: 'curl:*' },
          { toolName: 'Bash', ruleContent: 'git:*' },
        ]),
        sessionRule([{ toolName: 'Bash', ruleContent: 'curl:*' }]),
      ]),
    ).toEqual(['Bash(curl:*)', 'Bash(git:*)']);
  });

  it('只认 addRules + allow,其它类型不描述', () => {
    expect(describeSessionPermissionScope([
      { type: 'removeRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' },
    ])).toBeNull();
    expect(describeSessionPermissionScope([
      { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'deny', destination: 'session' },
    ])).toBeNull();
    expect(describeSessionPermissionScope([
      { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
    ])).toBeNull();
  });

  it('形状不认识时返回 null,不猜也不兜底放宽', () => {
    expect(describeSessionPermissionScope([])).toBeNull();
    expect(describeSessionPermissionScope([null, 'nope', 42])).toBeNull();
    expect(describeSessionPermissionScope([sessionRule([{ ruleContent: 'curl:*' }])])).toBeNull();
    expect(describeSessionPermissionScope([sessionRule([{ toolName: '   ' }])])).toBeNull();
    expect(describeSessionPermissionScope([sessionRule('not-an-array' as unknown as unknown[])])).toBeNull();
  });

  it('任何一项描述不全 → 整体放弃,不做部分声明', () => {
    expect(
      describeSessionPermissionScope([
        sessionRule([{ toolName: 'Bash', ruleContent: 'curl:*' }, { notAToolRule: true }]),
      ]),
    ).toBeNull();
    expect(
      describeSessionPermissionScope([
        sessionRule([{ toolName: 'Bash', ruleContent: 'curl:*' }]),
        { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
      ]),
    ).toBeNull();
    expect(
      describeSessionPermissionScope([
        sessionRule([{ toolName: 'Bash', ruleContent: 'curl:*' }]),
        { type: 'replaceRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' },
      ]),
    ).toBeNull();
  });

  it('文件夹授权写明能改或能访问的文件夹', () => {
    expect(describeSessionPermissionScope([
      sessionRule([{ toolName: 'Edit', ruleContent: '//repo/app/\\[id\\]/**' }, { toolName: 'Edit', ruleContent: '/.claude/**' }]),
      { type: 'addDirectories', directories: ['/shared'], destination: 'session' },
    ])).toEqual(['edit /repo/app/[id]', 'Edit(/.claude/**)', 'access /shared']);
    expect(describeSessionPermissionScope([{ type: 'addDirectories', directories: [], destination: 'session' }])).toBeNull();
  });

  it('rules 为空数组也算描述不出来', () => {
    expect(describeSessionPermissionScope([sessionRule([])])).toBeNull();
  });
});
