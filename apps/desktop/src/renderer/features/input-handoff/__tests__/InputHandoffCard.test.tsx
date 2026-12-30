// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InputHandoffSnapshot } from '@cindy/device-link';

import { InputHandoffCard } from '../InputHandoffCard';

const mocks = vi.hoisted(() => ({
  submit: vi.fn(async () => ({ accepted: true })),
  resolve: vi.fn(async () => ({ accepted: true })),
  deviceId: null as string | null,
  hostDeviceId: undefined as string | undefined,
  openRemoteDesktop: vi.fn(async () => {}),
  openPicture: vi.fn(),
  answer: vi.fn(async () => ({ accepted: true })),
  close: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthDeviceId: () => mocks.deviceId,
}));
vi.mock('@/features/device-link/stickySessionOrigin', () => ({
  getStickySessionDeviceId: () => mocks.hostDeviceId,
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => [{ deviceId: 'mac', name: 'Studio' }],
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/makerTransport', () => ({
  submitInputHandoff: mocks.submit,
  makerApiForSticky: () => ({ resolveInteraction: mocks.resolve }),
  openInputHandoffPicture: mocks.openPicture,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.deviceId = null;
  mocks.hostDeviceId = undefined;
});

const step = (overrides: Partial<InputHandoffSnapshot> = {}): InputHandoffSnapshot => ({
  kind: 'input_handoff',
  requestId: 'req1',
  revision: 4,
  phase: 'ready',
  purpose: 'Sign in to Example',
  source: { app: 'Example', window: 'Sign in' },
  stepNumber: 1,
  remoteInput: true,
  controls: [
    { id: 'c0', kind: 'text', label: 'Email', contentType: 'email' },
    { id: 'c1', kind: 'text', label: 'Password', contentType: 'password' },
  ],
  ...overrides,
});

const fill = (name = 'inputHandoff.action.fill') => fireEvent.click(screen.getByRole('button', { name }));

describe('InputHandoffCard', () => {
  it('sits above the composer as one line, and opens the fields only when asked', () => {
    render(<InputHandoffCard sessionId="s1" snapshot={step({ source: { app: 'Google Chrome', origin: 'https://login.example.com' } })} />);
    expect(screen.getByText('Sign in to Example')).toBeTruthy();
    expect(screen.getByText('login.example.com')).toBeTruthy();
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'inputHandoff.action.skip',
      'inputHandoff.action.fill',
    ]);
    fill();
    expect(screen.getByTestId('input-handoff-dialog')).toBeTruthy();
    expect(screen.getByLabelText('Password')).toBeTruthy();
  });

  it('skips with a value-less decision', async () => {
    render(<InputHandoffCard sessionId="s1" snapshot={step()} />);
    fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.skip' }));
    await waitFor(() =>
      expect(mocks.resolve).toHaveBeenCalledWith('req1', { kind: 'input_handoff', action: 'cancel', expectedRevision: 4 }),
    );
  });

  it('renders standard autofill fields so password managers can fill them', () => {
    render(<InputHandoffCard sessionId="s1" snapshot={step()} />);
    fill();
    const password = screen.getByLabelText('Password') as HTMLInputElement;
    expect(password.type).toBe('password');
    expect(password.autocomplete).toBe('current-password');
    const email = screen.getByLabelText('Email') as HTMLInputElement;
    expect(email.type).toBe('email');
    expect(email.autocomplete).toBe('email');
    fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.showPassword' }));
    expect(password.type).toBe('text');
    expect(password.autocomplete).toBe('current-password');
  });

  it('moves through the fields on Return and sends what was typed from the last one, then clears it', async () => {
    render(<InputHandoffCard sessionId="s1" snapshot={step()} />);
    fill();
    const email = screen.getByLabelText('Email') as HTMLInputElement;
    const password = screen.getByLabelText('Password') as HTMLInputElement;
    fireEvent.change(email, { target: { value: 'someone@example.test' } });
    email.focus();
    fireEvent.submit(email.form!);
    expect(document.activeElement).toBe(password);
    expect(mocks.submit).not.toHaveBeenCalled();

    fireEvent.change(password, { target: { value: 'synthetic-pass' } });
    fireEvent.submit(password.form!);
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(1));
    expect(mocks.submit).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        submission: {
          expectedRevision: 4,
          values: { c0: 'someone@example.test', c1: 'synthetic-pass' },
          action: { kind: 'submit' },
        },
      }),
    );
    await waitFor(() => expect(password.value).toBe(''));
  });

  it('shows only the fields to type and what the page says about them, and Continue sends them', async () => {
    render(
      <InputHandoffCard
        sessionId="s1"
        snapshot={step({ controls: [{ id: 'n0', kind: 'note', tone: 'error', text: 'Wrong password' }, ...step().controls] })}
      />,
    );
    fill();
    expect(screen.getByRole('alert').textContent).toBe('Wrong password');
    const dialog = screen.getByTestId('input-handoff-dialog');
    expect([...dialog.querySelectorAll('button:not([aria-hidden])')].map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual([
      'inputHandoff.action.showPassword',
      'inputHandoff.action.continue',
      'inputHandoff.action.close',
      'inputHandoff.action.picture',
    ]);
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'someone@example.test' } });
    screen.getByLabelText('Email').focus();
    fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.continue' }));
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.close' }));
    expect(screen.queryByTestId('input-handoff-dialog')).toBeNull();
    expect(mocks.resolve).not.toHaveBeenCalledWith('req1', expect.objectContaining({ action: 'cancel' }));
  });

  it('hands back with a value-less decision', async () => {
    render(
      <InputHandoffCard
        sessionId="s1"
        snapshot={step({ phase: 'finishing', finishingUntil: Date.now() + 3000 })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.done' }));
    await waitFor(() =>
      expect(mocks.resolve).toHaveBeenCalledWith('req1', {
        kind: 'input_handoff',
        action: 'done',
        expectedRevision: 4,
      }),
    );
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it('starts a new screen from an empty draft, in the dialog that stays open', () => {
    const { rerender } = render(<InputHandoffCard sessionId="s1" snapshot={step()} />);
    fill();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'someone@example.test' } });
    rerender(<InputHandoffCard sessionId="s1" snapshot={step({ revision: 5, stepNumber: 2 })} />);
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe('');
  });

  it('starts handling quietly on the first keystroke without blocking the form', async () => {
    render(<InputHandoffCard sessionId="s1" snapshot={step()} />);
    fill();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 's' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'so' } });
    await waitFor(() => expect(mocks.resolve).toHaveBeenCalledTimes(1));
    expect(mocks.resolve).toHaveBeenCalledWith('req1', {
      kind: 'input_handoff',
      action: 'claim',
      expectedRevision: 4,
    });
    expect((screen.getByLabelText('Email') as HTMLInputElement).disabled).toBe(false);
  });

  it('keeps what the owner is typing when another device was taken over', () => {
    const { rerender } = render(<InputHandoffCard sessionId="s1" snapshot={step()} />);
    fill();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'someone@example.test' } });
    rerender(
      <InputHandoffCard sessionId="s1" snapshot={step({ revision: 5, holder: { local: true } })} />,
    );
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe('someone@example.test');
  });

  it('shows who is handling it elsewhere and lets this device take over', async () => {
    mocks.deviceId = 'desk-2';
    render(
      <InputHandoffCard
        sessionId="s1"
        snapshot={step({
          holder: { deviceId: 'phone-1', name: 'Synthetic Phone', platform: 'mobile' },
        })}
      />,
    );
    expect(screen.getByText('inputHandoff.holder.elsewhere')).toBeTruthy();
    expect(screen.queryByLabelText('Password')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.claim' }));
    await waitFor(() =>
      expect(mocks.resolve).toHaveBeenCalledWith('req1', {
        kind: 'input_handoff',
        action: 'claim',
        expectedRevision: 4,
      }),
    );
  });

  it('shows a terminal password prompt as one answer to one program', async () => {
    render(
      <InputHandoffCard
        sessionId="s1"
        snapshot={step({
          purpose: '[sudo] password for someone:',
          source: { app: 'sudo' },
          command: 'sudo -A true',
          controls: [{ id: 'answer', kind: 'text', label: '', contentType: 'password' }],
        })}
      />,
    );
    fill();
    expect(screen.getByText('sudo -A true')).toBeTruthy();
    const field = screen.getByLabelText('inputHandoff.passwordField') as HTMLInputElement;
    expect(field.type).toBe('password');
    for (const hidden of ['picture', 'done']) {
      expect(screen.queryByRole('button', { name: `inputHandoff.action.${hidden}` })).toBeNull();
    }
    fireEvent.change(field, { target: { value: 'synthetic-pass' } });
    fireEvent.submit(field.form!);
    await waitFor(() =>
      expect(mocks.submit).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({
          submission: {
            expectedRevision: 4,
            values: { answer: 'synthetic-pass' },
            action: { kind: 'submit' },
          },
        }),
      ),
    );
  });

  it('opens a live view of just this window on the computer running the task', async () => {
    (window as unknown as { electronAPI: object }).electronAPI = {
      openRemoteDesktop: mocks.openRemoteDesktop,
    };
    const { rerender } = render(
      <InputHandoffCard sessionId="s1" snapshot={step({ liveView: true })} />,
    );
    expect(screen.queryByRole('button', { name: 'inputHandoff.action.liveView' })).toBeNull();
    mocks.hostDeviceId = 'mac';
    rerender(<InputHandoffCard sessionId="s1" snapshot={step()} />);
    expect(screen.queryByRole('button', { name: 'inputHandoff.action.liveView' })).toBeNull();
    rerender(<InputHandoffCard sessionId="s1" snapshot={step({ liveView: true })} />);
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.liveView' }));
    await waitFor(() =>
      expect(mocks.openRemoteDesktop).toHaveBeenCalledWith({
        deviceId: 'mac',
        name: 'Studio',
        handoff: 'req1',
      }),
    );
  });

  it('offers a sign-in code to copy and its link to open on this device', async () => {
    const openExternal = vi.fn(async () => ({ success: true }));
    const writeText = vi.fn(async () => {});
    (window as unknown as { electronAPI: object }).electronAPI = { openExternal };
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const codeStep = step({
      controls: [],
      deviceCode: { code: 'WDJB-MJHT', url: 'https://github.com/login/device', origin: 'https://github.com' },
    });
    const { rerender } = render(<InputHandoffCard sessionId="s1" snapshot={codeStep} />);
    fill();
    expect(screen.getByText('WDJB-MJHT')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.deviceCode.copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('WDJB-MJHT'));
    fireEvent.click(screen.getByRole('button', { name: /inputHandoff\.deviceCode\.open/ }));
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://github.com/login/device'));
    rerender(
      <InputHandoffCard
        sessionId="s1"
        snapshot={{ ...codeStep, deviceCode: { ...codeStep.deviceCode!, origin: 'https://example.com' } }}
      />,
    );
    expect(screen.queryByRole('button', { name: 'inputHandoff.deviceCode.copy' })).toBeNull();
  });

  describe('scan-to-sign-in', () => {
    const qrStep = (overrides: Partial<InputHandoffSnapshot> = {}) =>
      step({ controls: [], picture: true, qr: 'scan', source: { app: 'Google Chrome', origin: 'https://login.example.com' }, ...overrides });
    const answerWith = (text: string, url?: string) =>
      mocks.openPicture.mockImplementation(async () => ({
        picture: { mime: 'image/jpeg', width: 360, height: 360, data: 'Y29kZQ==', qr: { text, ...(url ? { url } : {}) } },
        answer: mocks.answer,
        close: mocks.close,
      }));

    it('opens the account verification code without a click on the strip', async () => {
      answerWith('https://example.test/verify', 'https://example.test/verify');
      render(<InputHandoffCard sessionId="task" snapshot={qrStep({ accountVerification: true })} />);
      await waitFor(() => expect(mocks.openPicture).toHaveBeenCalledOnce());
      expect(screen.getByRole('dialog')).toBeTruthy();
    });

    it('shows the code from the computer, opens its link here first, copies it, and clicks it there', async () => {
      const link = 'https://login.example.com/qr?t=1';
      answerWith(link, link);
      const openExternal = vi.fn(async () => ({ success: true }));
      const writeText = vi.fn(async () => {});
      (window as unknown as { electronAPI: object }).electronAPI = { openExternal };
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      vi.spyOn(HTMLImageElement.prototype, 'getBoundingClientRect').mockReturnValue({
        left: 0, top: 0, width: 240, height: 240, right: 240, bottom: 240, x: 0, y: 0, toJSON: () => ({}),
      });
      render(<InputHandoffCard sessionId="s1" snapshot={qrStep()} />);
      expect(mocks.openPicture).not.toHaveBeenCalled();
      fill('inputHandoff.action.scan');
      const code = await screen.findByTestId('input-handoff-qr-code');
      const actions = screen.getAllByRole('button').map((b) => b.textContent);
      expect(actions.indexOf('inputHandoff.qr.open')).toBeLessThan(actions.indexOf('inputHandoff.qr.copyImage'));
      fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.qr.open' }));
      await waitFor(() => expect(openExternal).toHaveBeenCalledWith(link));
      fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.qr.copyLink' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(link));
      fireEvent.click(code, { clientX: 120, clientY: 60 });
      await waitFor(() =>
        expect(mocks.answer).toHaveBeenCalledWith({ expectedRevision: 4, values: {}, action: { kind: 'tap', x: 0.5, y: 0.25 } }),
      );
      vi.restoreAllMocks();
    });

    it('leaves an app link to the phone that scans it, and content that is not a link to copy', async () => {
      answerWith('weixin://dl/login?t=1', 'weixin://dl/login?t=1');
      const { unmount } = render(<InputHandoffCard sessionId="s1" snapshot={qrStep()} />);
      fill('inputHandoff.action.scan');
      await screen.findByTestId('input-handoff-qr-code');
      expect(screen.queryByRole('button', { name: 'inputHandoff.qr.open' })).toBeNull();
      expect(screen.getByRole('button', { name: 'inputHandoff.qr.copyLink' })).toBeTruthy();
      unmount();
      answerWith('WIFI:S:home;;');
      render(<InputHandoffCard sessionId="s1" snapshot={qrStep({ requestId: 'req2' })} />);
      fill('inputHandoff.action.scan');
      await screen.findByTestId('input-handoff-qr-code');
      expect(screen.getByRole('button', { name: 'inputHandoff.qr.copyText' })).toBeTruthy();
    });

    it('waits on the strip once the code was scanned, and loads a refreshed code by itself', async () => {
      answerWith('https://login.example.com/qr?t=1', 'https://login.example.com/qr?t=1');
      const { rerender } = render(<InputHandoffCard sessionId="s1" snapshot={qrStep()} />);
      fill('inputHandoff.action.scan');
      await screen.findByTestId('input-handoff-qr-code');
      rerender(<InputHandoffCard sessionId="s1" snapshot={qrStep({ revision: 5 })} />);
      await waitFor(() => expect(mocks.openPicture).toHaveBeenCalledTimes(2));
      expect(mocks.close).toHaveBeenCalledTimes(1);
      rerender(<InputHandoffCard sessionId="s1" snapshot={qrStep({ revision: 6, qr: 'scanned', picture: undefined })} />);
      expect(screen.queryByTestId('input-handoff-dialog')).toBeNull();
      expect(screen.getByText('inputHandoff.qr.scanned')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.done' }));
      await waitFor(() =>
        expect(mocks.resolve).toHaveBeenCalledWith('req1', { kind: 'input_handoff', action: 'done', expectedRevision: 6 }),
      );
    });

    it('labels a code from the agent\'s screenshot and lets the owner hand back after scanning', async () => {
      answerWith('https://login.example.com/qr?t=1', 'https://login.example.com/qr?t=1');
      render(<InputHandoffCard sessionId="s1" snapshot={qrStep({ agentPicture: true, agentControlled: true, source: { app: 'Cindy', origin: 'https://login.example.com' } })} />);
      fill('inputHandoff.action.scan');
      const code = await screen.findByTestId('input-handoff-qr-code');
      expect(screen.getByText('inputHandoff.agentPicture')).toBeTruthy();
      expect(screen.queryByText('inputHandoff.agentControlled')).toBeNull();
      expect(screen.queryByText('inputHandoff.qr.hintLink')).toBeNull();
      expect(screen.queryByRole('button', { name: 'inputHandoff.action.picture' })).toBeNull();
      fireEvent.click(code, { clientX: 120, clientY: 60 });
      expect(mocks.answer).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.done' }));
      await waitFor(() =>
        expect(mocks.resolve).toHaveBeenCalledWith('req1', { kind: 'input_handoff', action: 'done', expectedRevision: 4 }),
      );
    });
  });

  describe('a sign-in step', () => {
    const signIn = (overrides: Partial<InputHandoffSnapshot> = {}) => step({ directSignIn: true, ...overrides });
    const raise = vi.fn(async () => true);
    const stubDesktop = () => {
      Object.assign(window, { electronAPI: { maker: { raiseInputHandoff: raise }, openRemoteDesktop: mocks.openRemoteDesktop } });
    };

    it.each([undefined, true] as const)('sends the owner to the local window even when preferRemoteForm is %s', async (preferRemoteForm) => {
      stubDesktop();
      render(<InputHandoffCard sessionId="s1" snapshot={signIn({ preferRemoteForm })} />);
      expect(screen.getByRole('status').textContent).toBe('inputHandoff.directSignIn.hint');
      expect(screen.queryByRole('button', { name: 'inputHandoff.action.fill' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.openWindow' }));
      await waitFor(() => expect(raise).toHaveBeenCalledWith('req1'));
      expect(mocks.resolve).toHaveBeenCalledWith('req1', expect.objectContaining({ action: 'claim', expectedRevision: 4 }));
    });

    it('opens the live view from another computer, and looks the same otherwise', async () => {
      stubDesktop();
      mocks.hostDeviceId = 'mac';
      render(<InputHandoffCard sessionId="s1" snapshot={signIn({ liveView: true })} />);
      expect(screen.getByRole('status').textContent).toBe('inputHandoff.directSignIn.hint');
      expect(screen.queryByRole('button', { name: 'inputHandoff.action.liveView' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.openRemoteDesktop' }));
      await waitFor(() => expect(mocks.openRemoteDesktop).toHaveBeenCalledWith({ deviceId: 'mac', name: 'Studio', handoff: 'req1' }));
      expect(mocks.resolve).toHaveBeenCalledWith('req1', expect.objectContaining({ action: 'claim', expectedRevision: 4 }));
    });

    it('offers the form when the window cannot be used, and shows an error when opening it did not work', async () => {
      stubDesktop();
      raise.mockResolvedValueOnce(false);
      render(<InputHandoffCard sessionId="s1" snapshot={signIn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.openWindow' }));
      await waitFor(() => expect(screen.getByText('inputHandoff.error.raise')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.useForm' }));
      expect(screen.getByRole('button', { name: 'inputHandoff.action.fill' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'inputHandoff.action.openWindow' })).toBeNull();
    });

    it('keeps the form from another computer when there is no live view', () => {
      mocks.hostDeviceId = 'mac';
      render(<InputHandoffCard sessionId="s1" snapshot={signIn()} />);
      expect(screen.getByRole('button', { name: 'inputHandoff.action.fill' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'inputHandoff.action.openRemoteDesktop' })).toBeNull();
    });

    it('prefers the planned form on another computer even with a live view', () => {
      mocks.hostDeviceId = 'mac';
      render(<InputHandoffCard sessionId="s1" snapshot={signIn({ liveView: true, preferRemoteForm: true })} />);
      fireEvent.click(screen.getByRole('button', { name: 'inputHandoff.action.fill' }));
      expect(screen.queryByRole('button', { name: 'inputHandoff.action.openRemoteDesktop' })).toBeNull();
      expect(screen.getByLabelText('Email')).toBeTruthy();
    });
  });
});

describe('reopening an input handoff', () => {
  const snapshot = step({
    controls: [
      { id: 'c0', kind: 'text', label: 'Project name', contentType: 'text' },
      { id: 'c1', kind: 'text', label: 'Password', contentType: 'password' },
      { id: 'c2', kind: 'text', label: 'Code', contentType: 'one-time-code' },
    ],
  });
  const field = (label = 'Project name') => screen.getByLabelText(label) as HTMLInputElement;
  const enter = () => fireEvent.change(field(), { target: { value: 'April notes' } });
  const close = () => fill('inputHandoff.action.close');

  it('keeps the same dialog when the step or fields change', () => {
    const view = render(<InputHandoffCard sessionId="s1" snapshot={snapshot} />);
    fill();
    const panel = screen.getByRole('dialog');
    enter();
    view.rerender(<InputHandoffCard sessionId="s1" snapshot={{ ...snapshot, stepNumber: 2 }} />);
    expect(screen.getByRole('dialog')).toBe(panel);
    expect(field().value).toBe('');
    enter();
    view.rerender(<InputHandoffCard sessionId="s1" snapshot={{ ...snapshot, stepNumber: 2, controls: snapshot.controls.slice(0, 1) }} />);
    expect(screen.getByRole('dialog')).toBe(panel);
    expect(field().value).toBe('');
  });

  it('keeps the same dialog when switching to picture input', async () => {
    const view = render(<InputHandoffCard sessionId="s1" snapshot={snapshot} />);
    fill();
    const panel = screen.getByRole('dialog');
    fill('inputHandoff.action.picture');
    await waitFor(() => expect(mocks.resolve).toHaveBeenCalledWith('req1', expect.objectContaining({ action: 'picture' })));
    mocks.openPicture.mockResolvedValueOnce({ picture: { mime: 'image/png', data: 'AA==' }, close: mocks.close });
    view.rerender(<InputHandoffCard sessionId="s1" snapshot={{ ...snapshot, revision: 5, picture: true, controls: [] }} />);
    await waitFor(() => expect(mocks.openPicture).toHaveBeenCalledOnce());
    expect(screen.getByRole('dialog')).toBe(panel);
    expect(screen.queryByLabelText('Project name')).toBeNull();
  });

  const cardAt = (origin: string, revision = 4) => (
    <InputHandoffCard sessionId="s1" snapshot={{ ...snapshot, revision, source: { app: 'Browser', origin } }} />
  );

  it('keeps the password and caret when the origin changes while typing', () => {
    const view = render(cardAt('https://a.example'));
    fill();
    const password = field('Password');
    password.focus();
    fireEvent.change(password, { target: { value: 'x' } });
    password.setSelectionRange(1, 1);
    view.rerender(cardAt('https://b.example', 5));
    expect(field('Password').value).toBe('x');
    expect(document.activeElement).toBe(password);
    expect(password.selectionStart).toBe(1);
    expect(password.selectionEnd).toBe(1);
    const active = document.activeElement as HTMLInputElement;
    fireEvent.change(active, { target: { value: active.value + 'y' } });
    expect(field('Password').value).toBe('xy');
    expect(field().value).toBe('');
  });

  it('clears an accepted draft when the origin changes during submission', async () => {
    const pending = Promise.withResolvers<{ accepted: boolean }>();
    mocks.submit.mockReturnValueOnce(pending.promise);
    const view = render(cardAt('https://a.example'));
    fill();
    enter();
    fill('inputHandoff.action.continue');
    expect(mocks.submit).toHaveBeenCalledOnce();
    view.rerender(cardAt('https://b.example', 5));
    expect(field().value).toBe('April notes');
    close();
    await act(async () => { pending.resolve({ accepted: true }); });
    fill();
    expect(field().value).toBe('');
  });

  it('forgets the draft when the origin changes while closed, even on return', () => {
    const view = render(cardAt('https://a.example'));
    fill();
    enter();
    close();
    view.rerender(cardAt('https://b.example', 5));
    fill();
    expect(field().value).toBe('');
    close();
    view.rerender(cardAt('https://a.example', 6));
    fill();
    expect(field().value).toBe('');
  });

  function holdClosingPanel() {
    vi.stubGlobal('CSS', { escape: (value: string) => value });
    const getStyle = window.getComputedStyle.bind(window);
    return vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const style = getStyle(element);
      if (element.classList.contains('modal-panel') || element.classList.contains('modal-scrim')) {
        Object.defineProperty(style, 'animationName', { configurable: true, get: () =>
          element.getAttribute('data-state') === 'closed' ? 'modal-fade-out' : 'modal-panel-in' });
      }
      return style;
    });
  }

  it('keeps the same form during the closing animation', () => {
    const style = holdClosingPanel();
    try {
      render(<InputHandoffCard sessionId="s1" snapshot={snapshot} />);
      fill();
      const panel = screen.getByRole('dialog');
      const form = field().form!;
      fireEvent.animationStart(panel, { animationName: 'modal-panel-in' });
      close();
      expect(panel.getAttribute('data-state')).toBe('closed');
      expect(panel.isConnected).toBe(true);
      expect(panel.querySelector('form')).toBe(form);
      const end = new Event('animationend', { bubbles: true });
      Object.defineProperty(end, 'animationName', { value: 'modal-fade-out' });
      fireEvent(panel, end);
      expect(panel.isConnected).toBe(false);
    } finally {
      style.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('clears transient values before the fade finishes and keeps ordinary text on rapid reopen', () => {
    const style = holdClosingPanel();
    try {
      const mixed = step({ controls: [
        ...snapshot.controls,
        { id: 'c3', kind: 'text', label: 'Account', contentType: 'username' },
        { id: 'c4', kind: 'text', label: 'Email', contentType: 'email' },
      ] });
      render(<InputHandoffCard sessionId="s1" snapshot={mixed} />);
      const opener = screen.getByRole('button', { name: 'inputHandoff.action.fill' });
      fill();
      enter();
      const inputs = ['Password', 'Code', 'Account', 'Email'].map(field);
      for (const input of inputs) fireEvent.change(input, { target: { value: 'fixture' } });
      fill('inputHandoff.action.showPassword');
      const panel = screen.getByRole('dialog');
      fireEvent.animationStart(panel, { animationName: 'modal-panel-in' });
      close();
      expect(panel.isConnected).toBe(true);
      for (const input of inputs) expect(input.value).toBe('');
      fireEvent.click(opener);
      expect(field().value).toBe('April notes');
      expect(field('Password').type).toBe('password');
      expect(mocks.submit).not.toHaveBeenCalled();
    } finally {
      style.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('retains only unsent plain text across close and a same-step revision', async () => {
    const view = render(<InputHandoffCard sessionId="s1" snapshot={snapshot} />);
    fill();
    enter();
    fireEvent.change(field('Password'), { target: { value: 'synthetic-pass' } });
    fill('inputHandoff.action.showPassword');
    fireEvent.change(field('Code'), { target: { value: '123456' } });
    close();
    expect(screen.queryByTestId('input-handoff-dialog')).toBeNull();
    expect(mocks.submit).not.toHaveBeenCalled();
    view.rerender(<InputHandoffCard sessionId="s1" snapshot={{ ...snapshot, revision: 5 }} />);
    fill();
    expect(field('Password').value).toBe('');
    expect(field('Code').value).toBe('');
    expect(field().value).toBe('April notes');
    fill('inputHandoff.action.continue');
    await waitFor(() => expect(field().value).toBe(''));
    expect(mocks.submit).toHaveBeenCalledWith('s1', expect.objectContaining({
      submission: expect.objectContaining({ values: { c0: 'April notes' }, expectedRevision: 5 }),
    }));
    close();
    fill();
    expect(field().value).toBe('');
  });

  it('clears an unsent terminal confirmation when the same prompt reopens', async () => {
    const prompt = step({
      purpose: 'Continue (yes/no)?',
      source: { app: 'ssh' },
      command: 'ssh example.test',
      controls: [{ id: 'answer', kind: 'text', label: '', contentType: 'text', placeholder: 'yes / no' }],
    });
    render(<InputHandoffCard sessionId="s1" snapshot={prompt} />);
    const answer = () => screen.getByPlaceholderText('yes / no') as HTMLInputElement;
    fill();
    fireEvent.change(answer(), { target: { value: 'no' } });
    expect(answer().value).toBe('no');
    close();
    fill();
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(answer().value).toBe('');
    fireEvent.change(answer(), { target: { value: 'yes' } });
    fill('inputHandoff.action.continue');
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledWith('s1', expect.objectContaining({
      submission: expect.objectContaining({ values: { answer: 'yes' } }),
    })));
  });

  it.each([
    ['session', 's2', snapshot],
    ['request', 's1', { ...snapshot, requestId: 'req2' }],
    ['step', 's1', { ...snapshot, stepNumber: 2 }],
  ] as const)('discards unsent text when the %s changes', (_, sessionId, next) => {
    const view = render(<InputHandoffCard sessionId="s1" snapshot={snapshot} />);
    fill();
    enter();
    close();
    view.rerender(<InputHandoffCard sessionId={sessionId} snapshot={next} />);
    fill();
    expect(field().value).toBe('');
    close();
    view.rerender(<InputHandoffCard sessionId="s1" snapshot={snapshot} />);
    fill();
    expect(field().value).toBe('');
  });

  it('does not clear the next step when the previous submission is accepted late', async () => {
    const pending = Promise.withResolvers<{ accepted: boolean }>();
    mocks.submit.mockReturnValueOnce(pending.promise);
    const view = render(<InputHandoffCard sessionId="s1" snapshot={snapshot} />);
    fill();
    enter();
    fill('inputHandoff.action.continue');
    expect(mocks.submit).toHaveBeenCalledOnce();
    view.rerender(<InputHandoffCard sessionId="s1" snapshot={{ ...snapshot, stepNumber: 2, revision: 5 }} />);
    fireEvent.change(field(), { target: { value: 'May notes' } });
    await act(async () => { pending.resolve({ accepted: true }); });
    close();
    fill();
    expect(field().value).toBe('May notes');
  });

  it.each([true, false])('clears a draft submitted before close only if accepted (%s)', async (accepted) => {
    const pending = Promise.withResolvers<{ accepted: boolean }>();
    mocks.submit.mockReturnValueOnce(pending.promise);
    render(<InputHandoffCard sessionId="s1" snapshot={snapshot} />);
    fill();
    enter();
    fill('inputHandoff.action.continue');
    close();
    expect(screen.queryByTestId('input-handoff-dialog')).toBeNull();
    pending.resolve({ accepted });
    await waitFor(() => expect((screen.getByRole('button', { name: 'inputHandoff.action.fill' }) as HTMLButtonElement).disabled).toBe(false));
    fill();
    expect(field().value).toBe(accepted ? '' : 'April notes');
  });
});
