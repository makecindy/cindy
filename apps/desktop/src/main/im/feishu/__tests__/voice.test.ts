import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createFeishuVoiceTranscriber } from '../voice';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

const config = {
  CINDY_FEISHU_VOICE_ENABLED: '1',
  CINDY_FEISHU_VOICE_PYTHON: resolve('python'),
  CINDY_FEISHU_VOICE_MODEL: resolve('offline model'),
};

describe('offline Feishu voice', () => {
  it.each([
    { CINDY_FEISHU_VOICE_ENABLED: undefined },
    { CINDY_FEISHU_VOICE_ENABLED: '0' },
    { CINDY_FEISHU_VOICE_PYTHON: 'python' },
    { CINDY_FEISHU_VOICE_MODEL: 'small' },
    { CINDY_FEISHU_VOICE_MODEL: undefined },
  ])('requires opt-in and both absolute paths (%o)', override => {
    expect(createFeishuVoiceTranscriber({ ...config, ...override })).toBeUndefined();
  });

  it('rejects other formats before starting Python', async () => {
    await expect(createFeishuVoiceTranscriber(config)!(Buffer.from('OggS'))).rejects.toThrow();
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each([
    ['ENOENT', false, 'python_unavailable'],
    [20, false, 'python_unavailable'],
    [20, true, 'python_unavailable'],
    [21, false, 'model_unavailable'],
    [21, true, 'model_unavailable'],
    [22, false, 'invalid_audio'],
    [22, true, 'invalid_audio'],
    [1, false, 'recognition_failed'],
    ['SIGKILL', true, 'recognition_timeout'],
  ] as const)('reports a controlled code for subprocess failure %s with killed=%s', async (status, killed, code) => {
    const stdin = new PassThrough();
    vi.mocked(execFile).mockReturnValueOnce({ stdin } as unknown as ReturnType<typeof execFile>);
    const audio = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('OpusHead')]);
    const result = createFeishuVoiceTranscriber(config)!(audio);
    const done = vi.mocked(execFile).mock.lastCall![3]!;
    done(Object.assign(new Error('private'), { code: status, killed }), '', 'private');
    await expect(result).rejects.toMatchObject({ code, message: code });
  });

  it('pipes audio to an isolated, time-limited process without forwarding the host environment', async () => {
    const stdin = new PassThrough();
    vi.mocked(execFile).mockReturnValueOnce({ stdin } as unknown as ReturnType<typeof execFile>);
    const audio = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('OpusHead')]);
    const { signal } = new AbortController();
    const result = createFeishuVoiceTranscriber({ ...config, OTHER_SETTING: 'excluded' })!(audio, signal);
    const [program, args, options, done] = vi.mocked(execFile).mock.lastCall!;
    expect(options?.signal).toBe(signal);
    expect(program).toBe(config.CINDY_FEISHU_VOICE_PYTHON);
    expect(args).toContain(config.CINDY_FEISHU_VOICE_MODEL);
    expect(options).toMatchObject({ timeout: 60_000, env: { HF_HUB_OFFLINE: '1' } });
    expect(options?.env).not.toHaveProperty('OTHER_SETTING');
    expect(stdin.read()).toEqual(audio);
    done!(null, '  hello  ', '');
    await expect(result).resolves.toBe('hello');
  });
});
