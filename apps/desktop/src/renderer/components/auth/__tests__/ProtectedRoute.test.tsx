// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  current: {
    mode: 'cloud' as 'signed-out' | 'local' | 'cloud',
    isInitializing: false,
    dataOwnerId: 'user-1' as string | null,
    canEnterApp: true,
  },
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => authState.current,
}));

import { ProtectedRoute } from '../ProtectedRoute';

function LoginProbe() {
  return <div data-testid="login-page">{JSON.stringify(useLocation().state)}</div>;
}

function renderAt(pathname: string, state?: unknown) {
  return render(
    <MemoryRouter initialEntries={[{ pathname, state }]}>
      <Routes>
        <Route path="/login" element={<LoginProbe />} />
        <Route element={<ProtectedRoute />}>
          <Route path="/" element={<div data-testid="app-shell" />} />
          <Route path="/add-account" element={<div data-testid="app-shell" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('ProtectedRoute', () => {
  afterEach(() => {
    cleanup();
    authState.current = {
      mode: 'cloud',
      isInitializing: false,
      dataOwnerId: 'user-1',
      canEnterApp: true,
    };
  });

  it('keeps the shell mounted while same-owner refresh still allows entry', () => {
    authState.current = {
      mode: 'cloud',
      isInitializing: false,
      dataOwnerId: 'user-1',
      canEnterApp: true,
    };
    renderAt('/');
    expect(screen.getByTestId('app-shell')).toBeTruthy();
    expect(screen.queryByTestId('login-page')).toBeNull();
  });

  it('leaves the shell during a real owner-change window', () => {
    authState.current = {
      mode: 'cloud',
      isInitializing: false,
      dataOwnerId: 'user-1',
      canEnterApp: false,
    };
    renderAt('/');
    expect(screen.getByTestId('login-page')).toBeTruthy();
    expect(screen.queryByTestId('app-shell')).toBeNull();
  });

  it('sends a real signed-out session to login', () => {
    authState.current = {
      mode: 'signed-out',
      isInitializing: false,
      dataOwnerId: null,
      canEnterApp: false,
    };
    renderAt('/');
    expect(screen.getByTestId('login-page')).toBeTruthy();
    expect(screen.queryByTestId('app-shell')).toBeNull();
  });

  it('lets local mode enter the app without a Cindy account', () => {
    authState.current = {
      mode: 'local',
      isInitializing: false,
      dataOwnerId: 'local-v1',
      canEnterApp: true,
    };
    renderAt('/');
    expect(screen.getByTestId('app-shell')).toBeTruthy();
  });

  describe('while adding an account closes the current one', () => {
    const loginStateFrom = (pathname: string, state?: unknown) => {
      authState.current = { mode: 'signed-out', isInitializing: false, dataOwnerId: null, canEnterApp: false };
      renderAt(pathname, state);
      return JSON.parse(screen.getByTestId('login-page').textContent!);
    };

    it.each([
      ['/settings', '/settings'],
      ['/settings?tab=providers', '/settings?tab=providers'],
      ['/settings?imConn=a&tab=im-bot&plugin=b&openPanel=c#d', '/settings?tab=im-bot'],
      ['/settings?plugin=b', '/settings'],
      ['/settings?tab=%2F%2Fexample.com%26plugin%3Db', '/settings?tab=%2F%2Fexample.com%26plugin%3Db'],
    ])('carries %s to login as %s', (returnTo, expected) => {
      expect(loginStateFrom('/add-account', { returnTo })).toEqual({ returnTo: expected });
    });

    it.each([
      '/cc-agent/previous-session',
      '/settings/../cc-agent/previous-session',
      '/settings-other?tab=providers',
      '//example.com/settings',
      'https://example.com/settings?tab=providers',
      'settings?tab=providers',
      42,
      undefined,
    ])('drops %s', (returnTo) => {
      expect(loginStateFrom('/add-account', { returnTo })).toBeNull();
    });

    it('ignores a return route left on any other page', () => {
      expect(loginStateFrom('/', { returnTo: '/settings?tab=providers' })).toBeNull();
    });
  });
});
