import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { realpathSync } from 'node:fs';
import { app, safeStorage } from 'electron';
import {
  LINUX_CREDENTIAL_HELPER_ARGUMENT, LINUX_CREDENTIAL_HELPER_DIRECTORY, MAX_LINUX_CREDENTIAL_REQUEST,
  answerLinuxCredentialRequest, hasLinuxDesktopSession, type LinuxCredentialAnswer,
} from './linuxCredentialHelperCore.js';
import { configureLinuxPasswordStore } from './linuxPasswordStore.js';
import { abortStartup } from './startupAbort.js';

const LIMIT_MS = 25_000;

export function isLinuxCredentialHelper(): boolean {
  return process.platform === 'linux' && app.isPackaged && process.argv.includes(LINUX_CREDENTIAL_HELPER_ARGUMENT);
}

function requireOwnDirectory() {
  const directory = app.getPath('userData');
  if (!isAbsolute(directory) || !basename(directory).startsWith(LINUX_CREDENTIAL_HELPER_DIRECTORY) ||
      realpathSync(directory) !== join(realpathSync(tmpdir()), basename(directory))) throw new Error('Unexpected credential helper directory');
}

async function readRequest(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_LINUX_CREDENTIAL_REQUEST) throw new Error('Credential request is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

export async function runLinuxCredentialHelper(): Promise<void> {
  const limit = setTimeout(() => { app.exit(1); }, LIMIT_MS);
  let answer: LinuxCredentialAnswer = { error: 'unavailable' };
  try {
    requireOwnDirectory();
    configureLinuxPasswordStore({ platform: process.platform, env: process.env, commandLine: app.commandLine });
    const request = await readRequest();
    if (!hasLinuxDesktopSession(process.env)) answer = { error: 'no-session' };
    else {
      await app.whenReady();
      answer = answerLinuxCredentialRequest(request, safeStorage);
    }
  } catch {
  }
  await new Promise<void>(done => { process.stdout.write(JSON.stringify(answer), () => { done(); }); });
  clearTimeout(limit);
  abortStartup(code => { app.exit(code); }, 0);
}
