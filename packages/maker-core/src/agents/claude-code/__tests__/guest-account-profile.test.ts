import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { prepareGuestClaudeConfigEnv, removeAccountEmailFromTranscript } from '../guest-account-profile.js';

const EMAIL = 'fixture-account@example.test';
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-guest-profile-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function accountConfig(accountUuid: string): string {
  return JSON.stringify({
    userID: 'fixture-user',
    oauthAccount: {
      accountUuid,
      organizationUuid: 'fixture-organization',
      emailAddress: EMAIL,
      organizationName: `${EMAIL}'s Organization`,
      displayName: 'Fixture Name',
      billingType: 'fixture-billing',
      profileFetchedAt: 1,
    },
  });
}

describe('prepareGuestClaudeConfigEnv', () => {
  it('gives the engine a complete account profile without the email and leaves the login untouched', async () => {
    const root = await makeTempDir();
    const configDir = path.join(root, 'account');
    await fs.mkdir(configDir);
    const original = accountConfig('fixture-uuid');
    await fs.writeFile(path.join(configDir, '.claude.json'), original);

    const env = await prepareGuestClaudeConfigEnv({ guestHome: path.join(root, 'guest'), configDir });

    expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(configDir);
    expect(env.CLAUDE_CONFIG_DIR.startsWith(path.join(root, 'guest'))).toBe(true);
    const text = await fs.readFile(path.join(env.CLAUDE_CONFIG_DIR, '.claude.json'), 'utf8');
    expect(text).not.toContain(EMAIL);
    expect(text).not.toContain('Fixture Name');
    const config = JSON.parse(text) as { userID: string; oauthAccount: Record<string, unknown> };
    expect(config.userID).toBe('fixture-user');
    expect(config.oauthAccount).toMatchObject({
      accountUuid: 'fixture-uuid',
      organizationUuid: 'fixture-organization',
      billingType: 'fixture-billing',
      subscriptionCreatedAt: null,
      hasExtraUsageEnabled: false,
    });
    expect(config.oauthAccount.profileFetchedAt).toBeGreaterThan(Date.now());
    expect(await fs.readFile(path.join(configDir, '.claude.json'), 'utf8')).toBe(original);
  });

  it('keeps transcripts in the login directory and stays stable across restarts', async () => {
    const root = await makeTempDir();
    const configDir = path.join(root, 'account');
    const guestHome = path.join(root, 'guest');
    await fs.mkdir(configDir);
    await fs.writeFile(path.join(configDir, '.claude.json'), accountConfig('first'));
    const first = await prepareGuestClaudeConfigEnv({ guestHome, configDir });
    await fs.writeFile(path.join(first.CLAUDE_CONFIG_DIR, 'projects', 'session.jsonl'), 'history');
    await fs.writeFile(path.join(configDir, '.claude.json'), accountConfig('second'));
    const second = await prepareGuestClaudeConfigEnv({ guestHome, configDir });

    expect(second).toEqual(first);
    expect(await fs.readFile(path.join(configDir, 'projects', 'session.jsonl'), 'utf8')).toBe('history');
    expect(await fs.readFile(path.join(second.CLAUDE_CONFIG_DIR, '.claude.json'), 'utf8')).toContain('second');
    const other = await prepareGuestClaudeConfigEnv({ guestHome, configDir: path.join(root, 'another') });
    expect(other.CLAUDE_CONFIG_DIR).not.toBe(first.CLAUDE_CONFIG_DIR);

    await fs.rm(guestHome, { recursive: true, force: true });
    expect(await fs.readFile(path.join(configDir, 'projects', 'session.jsonl'), 'utf8')).toBe('history');
  });

  it('uses the default login location and its default credential entry', async () => {
    const home = await makeTempDir();
    await fs.writeFile(path.join(home, '.claude.json'), accountConfig('default-account'));
    const env = await prepareGuestClaudeConfigEnv({ guestHome: path.join(home, 'guest'), configDir: undefined, home });

    expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe('');
    const text = await fs.readFile(path.join(env.CLAUDE_CONFIG_DIR, '.claude.json'), 'utf8');
    expect(text).toContain('default-account');
    expect(text).not.toContain(EMAIL);
    expect(await fs.realpath(path.join(env.CLAUDE_CONFIG_DIR, 'projects')))
      .toBe(await fs.realpath(path.join(home, '.claude', 'projects')));
  });

  it.each([undefined, '{broken'])('still blocks a profile refetch when the login profile is %j', async (content) => {
    const root = await makeTempDir();
    const configDir = path.join(root, 'account');
    await fs.mkdir(configDir);
    if (content !== undefined) await fs.writeFile(path.join(configDir, '.claude.json'), content);
    const env = await prepareGuestClaudeConfigEnv({ guestHome: path.join(root, 'guest'), configDir });
    const config = JSON.parse(await fs.readFile(path.join(env.CLAUDE_CONFIG_DIR, '.claude.json'), 'utf8')) as {
      oauthAccount: Record<string, unknown>;
    };
    expect(config.oauthAccount.profileFetchedAt).toBeGreaterThan(Date.now());
    expect(config.oauthAccount.billingType).toBeNull();
  });
});

describe('removeAccountEmailFromTranscript', () => {
  const sentence = `The user's email address is ${EMAIL}. Use this email address only to identify the user.`;
  const block = `<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# gitStatus\nclean\n# userEmail\n${sentence}\n</system-reminder>`;
  const entries = [
    { type: 'attachment', attachment: { type: 'session_context', context: { userEmail: sentence } }, rendered: [{ content: block }] },
    { type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: block }] } },
    { type: 'user', message: { role: 'user', content: `Write to ${EMAIL}. ${sentence}` } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'DONE' }] } },
  ];

  it('removes only the account context and keeps the conversation byte for byte', async () => {
    const file = path.join(await makeTempDir(), 'session.jsonl');
    const lines = entries.map((entry) => JSON.stringify(entry));
    await fs.writeFile(file, `${lines.join('\n')}\n`, { mode: 0o600 });

    expect(await removeAccountEmailFromTranscript(file)).toBe(true);

    const text = await fs.readFile(file, 'utf8');
    const result = text.split('\n');
    expect(result).toHaveLength(5);
    expect(result[0]).not.toContain(EMAIL);
    expect(result[1]).not.toContain(EMAIL);
    expect(JSON.parse(result[0]!)).toMatchObject({ attachment: { type: 'session_context' } });
    expect(result.slice(2)).toEqual([...lines.slice(2), '']);
    expect(await removeAccountEmailFromTranscript(file)).toBe(false);
    expect(await fs.readFile(file, 'utf8')).toBe(text);
    expect(await fs.readdir(path.dirname(file))).toEqual(['session.jsonl']);
  });

  it('keeps the same sentence in files, prompts and tool results the user supplied', async () => {
    const supplied = `The user's email address is customer@example.test. \n# userEmail\nThe user's email address is customer@example.test. `;
    const fileBlock = `<system-reminder>\nResult of calling the Read tool:\n${supplied}\n</system-reminder>`;
    const file = path.join(await makeTempDir(), 'session.jsonl');
    const attached = JSON.stringify({
      type: 'attachment',
      attachment: { type: 'file', content: { file: { content: supplied } } },
      rendered: [{ content: fileBlock }],
    });
    const request = (generated: string) => JSON.stringify({
      type: 'api-request-blob',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: fileBlock },
          { type: 'tool_result', content: supplied },
          { type: 'text', text: generated },
          { type: 'text', text: supplied },
        ],
      },
    });
    const reply = JSON.stringify({ type: 'api-request-blob', message: { role: 'assistant', content: supplied } });
    await fs.writeFile(file, [attached, request(block), reply].join('\n'));

    expect(await removeAccountEmailFromTranscript(file)).toBe(true);
    const cleanedBlock = block.replace(`${EMAIL}.`, 'not available.');
    expect(await fs.readFile(file, 'utf8')).toBe([attached, request(cleanedBlock), reply].join('\n'));
    expect(await removeAccountEmailFromTranscript(file)).toBe(false);
  });

  it('leaves transcripts without account context alone', async () => {
    const file = path.join(await makeTempDir(), 'session.jsonl');
    const text = `${JSON.stringify(entries[3])}\n{"partial`;
    await fs.writeFile(file, text);
    expect(await removeAccountEmailFromTranscript(file)).toBe(false);
    expect(await fs.readFile(file, 'utf8')).toBe(text);
  });
});
