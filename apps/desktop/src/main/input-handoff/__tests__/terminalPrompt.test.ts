import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InputHandoffSnapshot } from '@cindy/device-link';
import { InputHandoffService } from '../service.js';
import { TerminalPromptSession, buildTerminalPromptStep } from '../terminalPrompt.js';

describe('terminal prompt card', () => {
  it('maps common prompts to the right standard field', () => {
    const field = (prompt: string, program: 'sudo' | 'ssh' | 'git' = 'ssh') =>
      buildTerminalPromptStep(prompt, program).controls[0];
    expect(field('[sudo] password for someone:', 'sudo')).toMatchObject({ kind: 'text', contentType: 'password' });
    expect(field("Enter passphrase for key '/Users/someone/.ssh/id_ed25519':")).toMatchObject({ contentType: 'password' });
    expect(field('(someone@host) Verification code:')).toMatchObject({ contentType: 'one-time-code' });
    expect(field("Username for 'https://git.example':", 'git')).toMatchObject({ contentType: 'username' });
  });

  it.each([
    'https://demo@git.example/repo',
    'https://demo@otp.example/repo',
    'https://otp@git.example/repo',
    'http://demo@git.example/otp/repo',
    'https://demo@git.example/team one-time/repo',
    "https://demo@git.example/team's/authenticator",
  ])('keeps Git credential fields independent of the address %s', (address) => {
    for (const field of ['Password', 'Username']) {
      const prompt = `${field} for '${address}':`;
      const step = buildTerminalPromptStep(prompt, 'git');
      expect(step.controls[0].contentType).toBe(field.toLowerCase());
      expect(step.purpose).toBe(prompt);
      expect(step.source.origin).toBe(new URL(address).origin);
    }
  });

  it('keeps an actual one-time password request visible for Git', () => {
    expect(buildTerminalPromptStep("One-time password for 'https://git.example':", 'git').controls[0].contentType)
      .toBe('one-time-code');
  });

  it('ignores verification words in unquoted Git addresses', () => {
    expect(buildTerminalPromptStep("Password for https://otp.example/repo:", 'git').controls[0].contentType)
      .toBe('password');
  });

  it('shows where a git credential goes and warns about plain http', () => {
    expect(buildTerminalPromptStep("Password for 'https://someone@git.example':", 'git').source)
      .toEqual({ app: 'git', origin: 'https://git.example' });
    expect(buildTerminalPromptStep("Password for 'http://git.example':", 'git').source)
      .toEqual({ app: 'git', origin: 'http://git.example', warning: 'insecure' });
  });

  it('asks for a typed yes / no for an unknown ssh host key', () => {
    const step = buildTerminalPromptStep('Are you sure you want to continue connecting (yes/no/[fingerprint])?', 'ssh');
    expect(step.controls).toEqual([expect.objectContaining({ kind: 'text', contentType: 'text', placeholder: 'yes / no' })]);
  });

  const fingerprint = 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU';
  const hostLine = "The authenticity of host 'ec2-198-51-100-42.ap-northeast-1.compute.amazonaws.com (198.51.100.42)' can't be established.";
  const fingerprintLine = `ED25519 key fingerprint is ${fingerprint}.`;
  const questionLine = 'Are you sure you want to continue connecting (yes/no/[fingerprint])?';
  const opensshPrompt = (middle: string) => [hostLine, fingerprintLine, middle, questionLine].join('\n');
  const namesLines = (count: number) => Array.from(
    { length: count },
    (_, index) => `This key is not known by any other names (${index + 1}).`,
  ).join('\n');

  it('keeps OpenSSH host confirmations around 300 and 700 characters as plain text fields', () => {
    const about311 = opensshPrompt('This key is not known by any other names.');
    const about700 = opensshPrompt(namesLines(9));
    expect(about311.length).toBeGreaterThan(300);
    expect(about311.length).toBeLessThan(340);
    expect(about700.length).toBeGreaterThan(650);
    expect(about700.length).toBeLessThan(750);
    for (const prompt of [about311, about700]) {
      const step = buildTerminalPromptStep(prompt, 'ssh');
      expect(step.controls).toEqual([expect.objectContaining({ kind: 'text', contentType: 'text', placeholder: 'yes / no' })]);
      expect(step.purpose).toBe(prompt);
      expect(step.purpose).toContain(fingerprintLine);
      expect(step.purpose).toContain(questionLine);
    }
  });

  it('shortens prompts over 1000 characters while keeping the final question', () => {
    const longPrompt = opensshPrompt(namesLines(24));
    expect(longPrompt.length).toBeGreaterThan(1000);
    const step = buildTerminalPromptStep(longPrompt, 'ssh');
    expect(step.controls).toEqual([expect.objectContaining({ kind: 'text', contentType: 'text', placeholder: 'yes / no' })]);
    expect(step.purpose.length).toBeLessThanOrEqual(1000);
    expect(step.purpose).toContain('…');
    expect(step.purpose.startsWith(hostLine)).toBe(true);
    expect(step.purpose).toContain(fingerprintLine);
    expect(step.purpose.endsWith(questionLine)).toBe(true);
  });

  it.each(['', 'a'])('does not split emoji when shortening a prompt (prefix %j)', (prefix) => {
    const step = buildTerminalPromptStep(`${prefix}${'🔑'.repeat(600)}\nPassword:`, 'ssh');
    expect(step.purpose.length).toBeLessThanOrEqual(1000);
    expect(step.purpose).toContain('…');
    expect(step.purpose).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it('keeps a long password prompt a password field', () => {
    const longPasswordPrompt = `The server at ${'very-long-host-segment.'.repeat(50)} requires authentication.\nPassword:`;
    expect(longPasswordPrompt.length).toBeGreaterThan(1000);
    const step = buildTerminalPromptStep(longPasswordPrompt, 'ssh');
    expect(step.controls[0]).toMatchObject({ kind: 'text', contentType: 'password' });
    expect(step.controls[0].placeholder).toBeUndefined();
    expect(step.purpose.length).toBeLessThanOrEqual(1000);
  });

  it('recognizes a URL at the end of a prompt longer than 1000 characters', () => {
    const longUrlPrompt = `Please authenticate with the code printed by the administrator. ${
      'A long note. '.repeat(100)}Open https://git.example/login to continue.`;
    expect(longUrlPrompt.length).toBeGreaterThan(1000);
    const step = buildTerminalPromptStep(longUrlPrompt, 'git');
    expect(step.source).toEqual({ app: 'git', origin: 'https://git.example' });
    expect(step.purpose.length).toBeLessThanOrEqual(1000);
    expect(step.purpose).toContain('https://git.example/login');
  });

  it('submits yes unchanged from an OpenSSH confirmation session', async () => {
    const rawPrompt = opensshPrompt(namesLines(9));
    const snapshots: InputHandoffSnapshot[] = [];
    const answers: Array<string | null> = [];
    const results: Array<{ status: string }> = [];
    const session = new TerminalPromptSession({
      requestId: 'ssh-host-confirm',
      prompt: rawPrompt,
      program: 'ssh',
      timeoutMs: 60_000,
      remoteInput: false,
      publish: (snapshot) => snapshots.push(snapshot),
      finish: (result) => results.push(result),
      answer: (value) => answers.push(value),
    });
    try {
      await session.start();
      const ready = snapshots[snapshots.length - 1];
      expect(ready.controls).toEqual([expect.objectContaining({ kind: 'text', contentType: 'text', placeholder: 'yes / no' })]);
      expect(ready.purpose).toBe(rawPrompt);
      expect(await session.submit({
        expectedRevision: ready.revision,
        values: { answer: 'yes' },
        action: { kind: 'submit' },
      })).toBe(true);
      expect(answers).toEqual(['yes']);
      expect(results).toEqual([expect.objectContaining({ status: 'succeeded' })]);
    } finally {
      session.cancel();
    }
  });
});

const services: InputHandoffService[] = [];
afterEach(() => {
  services.splice(0).forEach((s) => s.cleanupAll());
  vi.useRealTimers();
});

function harness() {
  const snapshots: InputHandoffSnapshot[] = [];
  const continued: string[] = [];
  const service = new InputHandoffService({
    broadcast: (_channel, payload) => {
      const request = (payload as { request?: InputHandoffSnapshot }).request;
      if (request) snapshots.push(request);
    },
    createDriver: () => null,
    hostPid: 1,
    remoteInputAvailable: () => true,
    captureWakeRoute: () => undefined,
    continueAgent: async (_s, _r, message) => { continued.push(message); },
    terminalRetentionMs: 0,
  });
  services.push(service);
  const answers: Array<string | null> = [];
  const ask = (sessionId = 'task', prompt = '[sudo] password for someone:') => service.startTerminalPrompt({
    sessionId, prompt, program: 'sudo', command: 'sudo -A true', answer: (value) => answers.push(value),
  });
  return { service, snapshots, continued, answers, ask, latest: () => snapshots[snapshots.length - 1] };
}

describe('terminal prompt handoff', () => {
  it('closes host input on caller cancellation and rejects a late secret', async () => {
    const h = harness();
    const controller = new AbortController();
    h.service.startHostSecretPrompt({ sessionId: 'task', signal: controller.signal, step: {
      purpose: 'API key', source: { app: 'Cindy' }, controls: [{ id: 'answer', kind: 'text', label: 'Key', contentType: 'password' }],
    }, answer: value => h.answers.push(value) });
    const snapshot = h.latest();
    controller.abort();
    expect(h.answers).toEqual([null]);
    expect(h.latest()).toMatchObject({ terminal: true, phase: 'cancelled' });
    expect(await h.service.submit(snapshot.requestId, { expectedRevision: snapshot.revision,
      values: { answer: 'late-key' }, action: { kind: 'submit' } }, { deviceId: 'phone-1' })).toBe(false);
    expect(h.answers).toEqual([null]);
    expect(h.continued).toEqual([]);
  });
  it('expires successive host input cards at the original call deadline', async () => {
    vi.useFakeTimers();
    const h = harness();
    const deadline = Date.now() + 9 * 60_000;
    const ask = () => h.service.startHostSecretPrompt({ sessionId: 'task', deadline, step: {
      purpose: 'API key', source: { app: 'Cindy' }, controls: [{ id: 'answer', kind: 'text', label: 'Key', contentType: 'password' }],
    }, answer: value => h.answers.push(value) });
    ask();
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    const first = h.latest();
    expect(await h.service.submit(first.requestId, { expectedRevision: first.revision,
      values: { answer: 'first-key' }, action: { kind: 'submit' } }, { deviceId: 'phone-1' })).toBe(true);
    expect(ask().ok).toBe(true);
    const second = h.latest();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.answers).toEqual(['first-key', null]);
    expect(h.latest()).toMatchObject({ terminal: true, phase: 'expired' });
    expect(await h.service.submit(second.requestId, { expectedRevision: second.revision,
      values: { answer: 'late-key' }, action: { kind: 'submit' } }, { deviceId: 'phone-1' })).toBe(false);
  });
  it('delivers a host API key only to Main, with origin and no fake terminal command', async () => {
    const h = harness();
    h.service.startHostSecretPrompt({ sessionId: 'task', step: {
      purpose: 'Example API key', source: { app: 'Cindy', origin: 'https://example.test' },
      controls: [{ id: 'answer', kind: 'text', label: 'API key', contentType: 'password' }],
    }, answer: value => h.answers.push(value) });
    const snapshot = h.latest();
    expect(snapshot).toMatchObject({ remoteInput: true, source: { app: 'Cindy', origin: 'https://example.test' } });
    expect(snapshot.command).toBeUndefined();
    const submission = { expectedRevision: snapshot.revision, values: { answer: 'synthetic-api-key' }, action: { kind: 'submit' as const } };
    expect(await h.service.submit(snapshot.requestId, submission, { deviceId: 'phone-1' })).toBe(true);
    expect(h.answers).toEqual(['synthetic-api-key']);
    expect(JSON.stringify(h.snapshots)).not.toContain('synthetic-api-key');
    expect(h.continued).toEqual([]);
  });
  it('gives the typed answer to the program only, and the agent gets no message', async () => {
    const h = harness();
    const started = h.ask();
    expect(started.ok).toBe(true);
    await vi.waitFor(() => expect(h.latest()?.phase).toBe('ready'));
    expect(h.latest()).toMatchObject({ command: 'sudo -A true', source: { app: 'sudo' } });

    const ok = await h.service.submit(h.latest().requestId, {
      expectedRevision: h.latest().revision,
      values: { answer: 'synthetic-pass' },
      action: { kind: 'submit' },
    }, { deviceId: 'phone-1' });
    expect(ok).toBe(true);
    expect(h.answers).toEqual(['synthetic-pass']);
    expect(h.latest().phase).toBe('succeeded');
    expect(JSON.stringify(h.snapshots)).not.toContain('synthetic-pass');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(h.continued).toEqual([]);
  });

  it('fails the program when the owner cancels', async () => {
    const h = harness();
    h.ask();
    await vi.waitFor(() => expect(h.latest()?.phase).toBe('ready'));
    h.service.resolve(h.latest().requestId, { kind: 'input_handoff', action: 'cancel', expectedRevision: h.latest().revision });
    await vi.waitFor(() => expect(h.answers).toEqual([null]));
  });

  it('ends quietly when the program stops waiting', async () => {
    const h = harness();
    const started = h.ask();
    await vi.waitFor(() => expect(h.latest()?.phase).toBe('ready'));
    if (started.ok) started.abandon?.();
    expect(h.latest()).toMatchObject({ phase: 'failed', failure: 'target_gone', terminal: true });
    expect(h.answers).toEqual([]);
  });
});
