import { afterEach, beforeEach, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import { projectWatchApprovalItem } from '@/watch-voice/projections';

let language: string;
beforeEach(async () => {
  language = i18n.language;
  await i18n.changeLanguage('zh-CN');
});
afterEach(async () => { await i18n.changeLanguage(language); });

const project = (toolName: string, input: Record<string, unknown>) => projectWatchApprovalItem(
  { request: { kind: 'permission', requestId: 'req-1', toolName, input } },
  { deviceId: 'mac-1', sessionId: 's-1', sessionTitle: 'Task' },
)!;

it('lists every changed file on the watch and says how much is left for the phone', () => {
  const item = project('file_change', { changes: [
    { path: 'README.md', kind: { type: 'update' }, diff: '+x'.repeat(2000) },
    { path: 'backup.sql', kind: { type: 'delete' }, diff: '-x' },
  ] });
  expect(item.detail).toContain('共 2 个文件：\n修改 README.md\n删除 backup.sql');
  expect(item.detail).toMatch(/还有 \d+ 个字没有显示$/);
  expect(item.detail.length).toBeLessThanOrEqual(320);
  expect(item.requiresPhone).toBe(true);
});

it('says how much of a long command the watch leaves out and keeps short ones whole', () => {
  const long = project('Bash', { command: `echo ${'x'.repeat(900)}` });
  expect(long.detail).toMatch(/还有 \d+ 个字没有显示$/);
  expect(long.requiresPhone).toBe(true);
  expect(project('Bash', { command: 'pnpm test' }).detail).toBe('pnpm test');
});

it.each([
  'rm -rf dist', 'rm -r${force} dist', 'echo a\ngit push', "/bin/zsh -lc 'rm -rf dist'", 'mkfs.ext4 /dev/x', 'dd if=a of=b',
])('marks a high-risk command and sends it to the phone: %s', (command) => {
  for (const [toolName, input] of [['Bash', { command, cwd: '/repo' }], ['terminal', { command }]] as const) {
    const item = project(toolName, input);
    expect(item.riskSummary).toBeTruthy();
    expect(item.requiresPhone).toBe(true);
    expect(item.canAlwaysAllow).toBe(false);
  }
});

it.each(['git status', 'rm -f dist.zip', 'echo "rm -rf"', 'command -v sudo', "bash -n -c 'rm -rf dist'", "cat <<'EOF'\nsudo a\nEOF\nbash -c true", "/bin/zsh -lc 'git status'"])(
  'does not mark an ordinary command as high-risk: %s', (command) => {
    expect(project('Bash', { command, cwd: '/repo' }).riskSummary).toBeUndefined();
    expect(project('terminal', { command }).riskSummary).toBeUndefined();
  },
);
