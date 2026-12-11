import { describe, expect, it, vi } from 'vitest';
import { createPrReadSupport, refusedPrReadChannel } from '../prReadSupport';

function deviceLinkError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

describe('refusedPrReadChannel', () => {
  it('recognises a remote computer that does not offer PR reads', () => {
    expect(refusedPrReadChannel(new Error(
      "Error invoking remote method 'device-link:invoke': Error: [CHANNEL_NOT_ALLOWED] channel 'git-context:pr-refs:list' not allowed remotely",
    ))).toBe('git-context:pr-refs:list');
    expect(refusedPrReadChannel(
      "[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'git-context:pr-status' not allowed remotely",
    )).toBe('git-context:pr-status');
    expect(refusedPrReadChannel(deviceLinkError(
      'CHANNEL_NOT_ALLOWED',
      "channel 'git-context:mr-status' not allowed remotely",
    ))).toBe('git-context:mr-status');
    expect(refusedPrReadChannel({
      code: 'IPC_ERROR',
      message: 'GITHUB_READ_UNSUPPORTED: update the target computer to use GitHub queries',
    })).toBe('git-context:github-read');
  });

  it('leaves passing failures and unrelated refusals to be retried', () => {
    expect(refusedPrReadChannel(new Error('[TIMEOUT] request timed out'))).toBeNull();
    expect(refusedPrReadChannel(deviceLinkError('PEER_OFFLINE', 'peer offline'))).toBeNull();
    expect(refusedPrReadChannel(new Error('[IPC_ERROR] 502 Bad Gateway'))).toBeNull();
    expect(refusedPrReadChannel(deviceLinkError('CHANNEL_NOT_ALLOWED', 'Untrusted transport mode'))).toBeNull();
    expect(refusedPrReadChannel(deviceLinkError('CHANNEL_NOT_ALLOWED', 'Transport disabled by current host policy'))).toBeNull();
    expect(refusedPrReadChannel(new Error("channel 'git-context:pr-status' not allowed remotely"))).toBeNull();
    expect(refusedPrReadChannel(
      "[CHANNEL_NOT_ALLOWED] channel 'maker:goal:set' not allowed remotely",
    )).toBeNull();
    expect(refusedPrReadChannel(undefined)).toBeNull();
  });
});

describe('createPrReadSupport', () => {
  const refusal = "[CHANNEL_NOT_ALLOWED] channel 'git-context:pr-refs:list' not allowed remotely";

  it('stops asking a computer that refused the read until its link changes', async () => {
    const support = createPrReadSupport();
    const read = vi.fn(() => Promise.reject(new Error(refusal)));
    await expect(support.guard('host', 'a', 'git-context:pr-refs:list', read)).rejects.toThrow(refusal);
    await expect(support.guard('host', 'a', 'git-context:pr-refs:list', read)).rejects.toMatchObject({
      code: 'CHANNEL_NOT_ALLOWED',
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(support.isRefused('host', 'a', 'git-context:pr-status')).toBe(false);
    expect(support.isRefused('other', 'a', 'git-context:pr-refs:list')).toBe(false);

    read.mockResolvedValueOnce([] as never);
    await expect(support.guard('host', 'b', 'git-context:pr-refs:list', read)).resolves.toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('keeps asking after passing failures', async () => {
    const support = createPrReadSupport();
    const read = vi.fn(() => Promise.reject(new Error('[TIMEOUT] request timed out')));
    await expect(support.guard('host', 'a', 'git-context:pr-status', read)).rejects.toThrow('TIMEOUT');
    await expect(support.guard('host', 'a', 'git-context:pr-status', read)).rejects.toThrow('TIMEOUT');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('ignores a refusal that was asked on a link that has since been replaced', async () => {
    const support = createPrReadSupport();
    let refuse!: (error: Error) => void;
    const stale = support.guard('host', 'a', 'git-context:pr-status', () => new Promise((_, reject) => {
      refuse = reject;
    }));
    expect(support.isRefused('host', 'b', 'git-context:pr-status')).toBe(false);
    refuse(new Error("[CHANNEL_NOT_ALLOWED] channel 'git-context:pr-status' not allowed remotely"));
    await expect(stale).rejects.toThrow('not allowed remotely');
    expect(support.isRefused('host', 'b', 'git-context:pr-status')).toBe(false);
  });

  it('ignores a refusal that lands after the computer was forgotten', () => {
    const support = createPrReadSupport();
    expect(support.isRefused('host', 'a', 'git-context:pr-status')).toBe(false);
    expect(support.forget('host')).toBe(false);
    expect(support.noteFailure('host', 'a', new Error(refusal))).toBe('git-context:pr-refs:list');
    expect(support.isRefused('host', 'a', 'git-context:pr-refs:list')).toBe(false);
  });

  it('forgets one computer or every computer', () => {
    const support = createPrReadSupport();
    support.isRefused('host', 'a', 'git-context:pr-refs:list');
    support.isRefused('other', 'a', 'git-context:pr-refs:list');
    support.noteFailure('host', 'a', new Error(refusal));
    support.noteFailure('other', 'a', new Error(refusal));
    expect(support.forget('host')).toBe(true);
    expect(support.isRefused('host', 'a', 'git-context:pr-refs:list')).toBe(false);
    expect(support.isRefused('other', 'a', 'git-context:pr-refs:list')).toBe(true);
    expect(support.forget()).toBe(true);
    expect(support.isRefused('other', 'a', 'git-context:pr-refs:list')).toBe(false);
  });

  it('passes other channels straight through', async () => {
    const support = createPrReadSupport();
    const read = vi.fn(() => Promise.reject(new Error("[CHANNEL_NOT_ALLOWED] channel 'maker:goal:set' not allowed remotely")));
    await expect(support.guard('host', 'a', 'maker:goal:set', read)).rejects.toThrow();
    await expect(support.guard('host', 'a', 'maker:goal:set', read)).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(2);
  });
});
