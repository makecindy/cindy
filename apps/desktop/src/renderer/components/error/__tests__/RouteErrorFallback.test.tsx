// @vitest-environment jsdom
import { useState } from 'react';
import { transferableAbortController } from 'node:util';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router-dom';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key} ${JSON.stringify(values)}` : key,
  }),
}));

import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
import { clearDraft, getDraft } from '@/lib/composerDraftStore';
import { RouteErrorFallback } from '../RouteErrorFallback';
import { captureRouteError, routeDepthTrace } from '../routeCrashDiagnostics';

function Bomb(): never {
  throw new Error('boom: element type is invalid');
}

function renderWithError(variant?: 'fullscreen' | 'section') {
  const router = createMemoryRouter([
    {
      path: '/',
      errorElement: <RouteErrorFallback variant={variant} />,
      element: <Bomb />,
    },
  ]);
  return render(<RouterProvider router={router} />);
}

const NativeAbortController = transferableAbortController().constructor;
beforeEach(() => vi.stubGlobal('AbortController', NativeAbortController));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clearDraft(NEW_MAKER_DRAFT_KEY);
  clearDraft(remoteNewMakerDraftKey('device-1'));
});

describe('RouteErrorFallback', () => {
  it('子树渲染抛错时展示可恢复错误页(标题 + 两个动作 + 详情折叠)', () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      renderWithError();
      expect(screen.getByText('appError.title')).toBeTruthy();
      expect(screen.getByText('appError.reload')).toBeTruthy();
      expect(screen.getByText('appError.backHome')).toBeTruthy();
      expect(screen.queryByText(/boom: element type is invalid/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
      expect(screen.getByText(/boom: element type is invalid/)).toBeTruthy();
    } finally {
      silence.mockRestore();
    }
  });

  it('section 变体同样渲染完整动作(挂在 MainLayout 内容区的场景)', () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      renderWithError('section');
      expect(screen.getByText('appError.title')).toBeTruthy();
      expect(screen.getByText('appError.reload')).toBeTruthy();
    } finally {
      silence.mockRestore();
    }
  });

  it.each([
    { path: '/cc-agent/crashed-session', link: 'session/crashed-session', deviceId: null, draftKey: NEW_MAKER_DRAFT_KEY },
    { path: '/bots/remote/device-1/bot-1/session/bot-session', link: 'session/bot-session?device=device-1', deviceId: 'device-1', draftKey: remoteNewMakerDraftKey('device-1') },
  ])('诊断把崩溃详情和出错任务链接预填进新建任务并离开崩溃页: $path', ({ path, link, deviceId, draftKey }) => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    let capturedState: unknown = null;
    function CaptureNewTask() {
      capturedState = useLocation().state;
      return <div>new-task-page</div>;
    }
    try {
      const router = createMemoryRouter([
        {
          path: '/',
          errorElement: <RouteErrorFallback variant="section" />,
          children: [
            { path: 'cc-agent/new', element: <CaptureNewTask /> },
            { path: 'cc-agent/:sessionId', element: <Bomb /> },
            { path: 'bots/remote/:deviceId/:botId/session/:sessionId', element: <Bomb /> },
          ],
        },
      ], { initialEntries: [path] });
      render(<RouterProvider router={router} />);
      fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
      fireEvent.click(screen.getByRole('button', { name: /chat\.errorBanner\.diagnose/ }));

      expect(screen.getByText('new-task-page')).toBeTruthy();
      expect(screen.queryByText('appError.title')).toBeNull();
      const prompt = JSON.stringify(getDraft(draftKey)?.text);
      expect(prompt).toContain('chat.errorBanner.diagnosePrompt');
      expect(prompt).toContain(link);
      expect(prompt).toContain('boom: element type is invalid');
      expect(prompt).toContain(`page: ${path}`);
      expect(capturedState).toMatchObject({
        workspacePrompt: 'dialogue',
        workspaceTargetRequest: {
          deviceId,
          workingDir: null,
          explicitNoProject: true,
        },
      });
    } finally {
      silence.mockRestore();
    }
  });
});

it('records one controlled React depth trace per minute through the router boundary', () => {
  const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
  const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  const logToMain = vi.fn();
  vi.stubGlobal('electronAPI', { logToMain });
  function TooltipTrigger() {
    const [, setAnchor] = useState(0);
    return <button ref={node => { if (node) setAnchor(value => value + 1); }} />;
  }
  function MessageStream(): never {
    throw new Error('Minified React error #185; https://example.org/?token=private');
  }
  function renderCrash(element = <TooltipTrigger />) {
    const router = createMemoryRouter([{
      path: '/',
      errorElement: <RouteErrorFallback variant="section" />,
      element,
    }]);
    render(<RouterProvider router={router} />, { onCaughtError: captureRouteError });
  }
  try {
    renderCrash();
    now.mockReturnValue(159_999);
    renderCrash(<MessageStream />);
    const crashes = () => logToMain.mock.calls.filter(([, scope]) => scope === 'route-error-fallback');
    expect(crashes()).toHaveLength(1);
    expect(crashes()[0][2]).toBe('route render crashed ' + JSON.stringify({
      variant: 'section', errorName: 'Error', code: 'REACT_185', componentStack: ['button', 'TooltipTrigger'],
    }));
    now.mockReturnValue(160_000);
    renderCrash(<MessageStream />);
    expect(crashes()).toHaveLength(2);
    expect(crashes()[1][2]).toBe('route render crashed ' + JSON.stringify({
      variant: 'section', errorName: 'Error', code: 'REACT_185', componentStack: ['MessageStream'],
    }));
  } finally {
    silence.mockRestore();
    now.mockRestore();
  }
});

it('drops arbitrary names, paths and query strings and caps known frames', () => {
  const error = new Error('Maximum update depth exceeded. private message');
  error.name = 'PrivateName';
  captureRouteError(error, { componentStack: [
    '    at PrivateName (/Users/example/file.ts:1:2)',
    '    at PopperAnchor (https://example.org/?token=private)',
    '    at TooltipTrigger?private',
    ...Array(30).fill('    at MessageStream (C:/private/file.js:1:2)'),
  ].join('\n') });
  expect(routeDepthTrace(error)).toEqual({
    errorName: 'Error', code: 'REACT_185', componentStack: ['PopperAnchor', ...Array(15).fill('MessageStream')],
  });
});

it('keeps known components beyond a deep run of host frames in stack order', () => {
  const error = new Error('Minified React error #185');
  captureRouteError(error, { componentStack: [
    '    at button',
    ...Array(15).fill('    at div'),
    '    at TooltipTrigger',
    '    at PrivateName (/private/path)',
    '    at MessageStream',
    '    at span',
  ].join('\n') });
  expect(routeDepthTrace(error)?.componentStack).toEqual([
    'button', ...Array(13).fill('div'), 'TooltipTrigger', 'MessageStream',
  ]);
});
