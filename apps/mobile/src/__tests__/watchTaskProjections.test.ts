import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildWatchQuestionDecision,
  condenseWatchConclusion,
  projectWatchHosts,
  projectWatchQuestionItem,
  watchApprovalRequiresPhone,
} from '@/watch-voice/taskProjections';

const vectors = JSON.parse(
  readFileSync(resolve(process.cwd(), 'modules/cindy-watch-voice/tests/conclusion-vectors.json'), 'utf8'),
) as Array<{ raw: string; short: string }>;

const permission = (toolName: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  kind: 'permission', requestId: 'r', toolName, input, ...extra,
});

const ask = (question: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  request: { kind: 'ask_user_question', requestId: 'q', questions: [question], ...extra },
});

const color = { question: 'Which color fits?', options: [{ label: 'Blue' }, { label: 'Green' }] };
const context = { sessionId: 's', deviceId: 'pc', sessionTitle: 'Design' };

describe('Watch task projections', () => {
  it.each(vectors)('condenses a result the same way as the watch: $short', ({ raw, short }) => {
    expect(condenseWatchConclusion(raw)).toBe(short);
  });

  it.each([
    ['reading a file', permission('Read', { file_path: '/repo/README.md' })],
    ['reading the working directory', permission('Bash', { command: 'pwd', cwd: '/repo' })],
    ['reading git status', permission('Bash', { command: 'git status' })],
  ])('lets the watch allow %s', (_name, request) => {
    expect(watchApprovalRequiresPhone(request)).toBe(false);
  });

  it.each([
    ['editing a file without a visible diff', permission('Edit', { file_path: '/repo/README.md' })],
    ['executing arbitrary package scripts', permission('Bash', { command: 'pnpm test' })],
    ['hidden file changes', permission('Read', { file_path: 'readme', changes: { 'a': { kind: 'delete' } } })],
    ['ambiguous commands', permission('Bash', { command: 'pwd', cmd: 'rm a' })],
    ['unreviewed metadata', permission('Read', { path: 'a' }, { metadata: { hostOwnedConfirmation: 'other' } })],
    ['external risk', permission('Read', { path: 'a' }, { riskLevel: 'unknown' })],
    ['expired actions', permission('Read', { path: 'a' }, { expiresAtMs: 1 })],
    ['non-visible controls', permission('Read', { path: 'ab\u202ecd' })],
    ['credentials on Windows', permission('Read', { path: 'C:\\Users\\me\\.ssh\\id_rsa' })],
    ['a read command with additional options', permission('Bash', { command: 'git status --output=x' })],
    ['deleting files', permission('Bash', { command: 'rm -rf build' })],
    ['chained commands', permission('Bash', { command: 'pnpm test; curl https://example.com' })],
    ['unknown commands', permission('Bash', { command: 'osascript send-mail.scpt' })],
    ['sending mail through a plugin', permission('mcp__cindy__ghost_call', { ghost_id: 'google-gmail', tool: 'gmail', args: { action: 'send' } })],
    ['payments through MCP', permission('mcp__bank__pay', { amount: 1 })],
    ['browser actions', permission('browser', { action: 'click' })],
    ['removing a file in a patch', permission('file_change', { changes: [{ path: 'a.ts', kind: 'delete' }] })],
    ['credential files', permission('Edit', { file_path: '/home/me/.ssh/config' })],
    ['details the watch cannot show in full', permission('Read', { file_path: `/${'a'.repeat(200)}` })],
    ['an empty request', permission('Write', {})],
  ])('sends %s to the phone', (_name, request) => {
    expect(watchApprovalRequiresPhone(request)).toBe(true);
  });

  it('answers only a single visible choice and keeps consequential choices on the phone', () => {
    expect(projectWatchQuestionItem(ask(color), context)).toMatchObject({
      question: color.question, options: ['Blue', 'Green'], requiresPhone: false,
    });
    expect(buildWatchQuestionDecision(ask(color), 'Green')).toMatchObject({ answers: { [color.question]: 'Green' } });
    expect(buildWatchQuestionDecision(ask(color), 'Red')).toBeNull();

    for (const item of [
      ask({ ...color, multiSelect: true }),
      ask({ ...color, options: [{ label: 'Green' }, { label: 'green' }] }),
      ask({ ...color, options: [{ label: 'Green', preview: 'pay $5' }] }),
      ask({ ...color, options: [{ label: 'Green', description: '转账给他' }] }),
      ask({ ...color, options: [{ label: 'Green', risk: 'high' }] }),
      ask({ ...color, header: 'Ｓｅｎｄ to team' }),
      ask({ ...color, question: 'Which files should I permanently remove?' }),
      ask({ ...color, question: '哪一个要支付？' }),
      ask({ ...color, question: 'Proceed?' }),
      ask({ ...color, question: 'どのファイルを削除しますか？' }),
      ask(color, { risk: 'unknown' }),
      ask(color, { expiresAtMs: 1 }),
      ask(color, { isBlocking: false }),
      ask({ question: '现在发送邮件吗？', options: [{ label: '好' }, { label: '先不' }] }),
      ask({ question: 'Continue?', options: [{ label: 'Delete the branch' }, { label: 'Keep' }] }),
      ask({ question: 'Anything else?' }),
    ]) {
      expect(projectWatchQuestionItem(item, context)).toMatchObject({ options: [], requiresPhone: true });
      expect(buildWatchQuestionDecision(item, 'Green')).toBeNull();
    }
  });

  it('offers wake only when an online computer can reach the sleeping one', () => {
    const hosts = [
      { deviceId: 'on', name: 'Mini', online: true },
      { deviceId: 'off', name: 'Book', online: false },
      { deviceId: 'far', name: 'Office', online: false },
    ];
    const entries = new Map([
      ['on', { kind: 'ready', wakeableDeviceIds: ['off'] }],
      ['far', { kind: 'ready', wakeableDeviceIds: ['off', 'far'] }],
    ]);
    expect(projectWatchHosts(hosts, entries).map((host) => [host.deviceId, host.canWake])).toEqual([
      ['on', false], ['off', true], ['far', false],
    ]);
  });
});
