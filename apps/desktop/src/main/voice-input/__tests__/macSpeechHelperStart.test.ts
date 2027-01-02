import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const helpers = vi.hoisted(() => ({
  children: [] as Array<EventEmitter & Record<'stdin' | 'stdout', import('node:stream').PassThrough>>,
  answersReady: true,
  spawn: vi.fn(),
}));

vi.mock('electron', () => ({ app: { isPackaged: true, getAppPath: () => '', getPath: () => '' } }));
vi.mock('node:child_process', () => ({ execFile: vi.fn(), spawn: helpers.spawn }));

import {
  __macOnDeviceAsrTesting,
  checkMacOnDeviceSpeechAvailability,
  createMacOnDeviceAsrProvider,
  shutdownMacOnDeviceSpeechHelper,
} from '../MacOnDeviceAsrProvider.js';

function spawnFakeHelper() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
    killed: false,
    kill: () => {
      child.killed = true;
      return true;
    },
  });
  const reply = (message: Record<string, unknown>) => stdout.write(`${JSON.stringify(message)}\n`);
  stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const { cmd, id } = JSON.parse(line) as { cmd: string; id?: string };
      if (cmd === 'availability') reply({ type: 'availability', id, status: 'ready' });
      if (cmd === 'start') reply({ type: 'started', id, ok: true });
      if (cmd === 'shutdown') queueMicrotask(() => child.emit('exit', 0, null));
    }
  });
  if (helpers.answersReady) queueMicrotask(() => reply({ type: 'ready' }));
  helpers.children.push(child);
  return child;
}

describe('macOS speech helper start', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const resourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  let resources = '';

  beforeEach(() => {
    vi.useFakeTimers();
    resources = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-speech-helper-'));
    const binary = path.join(resources, 'tools', 'voice-input', 'xdt-macos-speech-recognition-helper');
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, '');
    Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true });
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.spyOn(os, 'release').mockReturnValue('25.0.0');
    helpers.children.length = 0;
    helpers.answersReady = true;
    helpers.spawn.mockReset().mockImplementation(spawnFakeHelper);
    __macOnDeviceAsrTesting.reset(undefined);
  });

  afterEach(() => {
    __macOnDeviceAsrTesting.reset(undefined);
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(process, 'platform', platform);
    if (resourcesPath) Object.defineProperty(process, 'resourcesPath', resourcesPath);
    else delete (process as { resourcesPath?: string }).resourcesPath;
    fs.rmSync(resources, { recursive: true, force: true });
  });

  it.each(['availability', 'recording'])('shares one helper when %s asks first', async (first) => {
    const provider = createMacOnDeviceAsrProvider({ locale: 'en-US' })!;
    const availability = () => checkMacOnDeviceSpeechAvailability('en-US');
    const recording = () => provider.start().then(() => 'started', (error: Error) => error.message);
    const early = first === 'recording' ? recording() : null;
    const available = availability();
    const pending = Promise.all([available, early ?? recording()]);

    await vi.advanceTimersByTimeAsync(2_500);

    await expect(pending).resolves.toEqual(['ready', 'started']);
    expect(helpers.spawn).toHaveBeenCalledTimes(1);
  });

  it('starts again after a helper that never became ready', async () => {
    helpers.answersReady = false;
    const failed = Promise.all([
      checkMacOnDeviceSpeechAvailability('en-US'),
      checkMacOnDeviceSpeechAvailability('ja-JP'),
    ]);
    await vi.advanceTimersByTimeAsync(2_500);
    await expect(failed).resolves.toEqual(['unsupported', 'unsupported']);
    expect(helpers.spawn).toHaveBeenCalledTimes(1);

    helpers.answersReady = true;
    await expect(checkMacOnDeviceSpeechAvailability('en-US')).resolves.toBe('ready');
    expect(helpers.spawn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['before the process is spawned', false],
    ['while it waits for the helper to be ready', true],
  ])('leaves no helper behind when shut down %s', async (_name, spawned) => {
    helpers.answersReady = false;
    const interrupted = checkMacOnDeviceSpeechAvailability('en-US');
    if (spawned) await vi.advanceTimersByTimeAsync(0);
    shutdownMacOnDeviceSpeechHelper();
    await vi.advanceTimersByTimeAsync(2_500);
    await expect(interrupted).resolves.toBe('unsupported');
    expect(helpers.spawn).toHaveBeenCalledTimes(spawned ? 1 : 0);

    helpers.answersReady = true;
    await expect(checkMacOnDeviceSpeechAvailability('en-US')).resolves.toBe('ready');
    expect(helpers.spawn).toHaveBeenCalledTimes(spawned ? 2 : 1);
  });

  it('keeps the new helper when a replaced one exits late', async () => {
    helpers.answersReady = false;
    const failed = checkMacOnDeviceSpeechAvailability('en-US');
    await vi.advanceTimersByTimeAsync(2_500);
    await expect(failed).resolves.toBe('unsupported');

    helpers.answersReady = true;
    const provider = createMacOnDeviceAsrProvider({ locale: 'en-US' })!;
    const heard: string[] = [];
    provider.onEvent((event) => {
      if (event.type === 'partial') heard.push(event.text);
    });
    const started = provider.start();
    helpers.children[0].emit('exit', null, 'SIGTERM');
    await vi.advanceTimersByTimeAsync(0);
    await started;

    const sent: string[] = [];
    helpers.children[1].stdin.on('data', (chunk) => sent.push(String(chunk)));
    provider.appendAudio(new ArrayBuffer(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    const { sessionId } = JSON.parse(sent[0]) as { sessionId: string };
    helpers.children[1].stdout.write(`${JSON.stringify({ type: 'transcript', sessionId, text: 'hello' })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(heard).toEqual(['hello']);

    await expect(checkMacOnDeviceSpeechAvailability('ja-JP')).resolves.toBe('ready');
    expect(helpers.spawn).toHaveBeenCalledTimes(2);
  });
});
