// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { TopLevelErrorBoundary } from '../TopLevelErrorBoundary';

function Bomb(): never {
  throw new Error('provider boom');
}

function StringBomb(): never {
  throw 'string boom';
}

afterEach(() => cleanup());

describe('TopLevelErrorBoundary', () => {
  it('无错误时透传 children', () => {
    render(
      <TopLevelErrorBoundary>
        <div>healthy app</div>
      </TopLevelErrorBoundary>,
    );
    expect(screen.getByText('healthy app')).toBeTruthy();
  });

  it('子树同步渲染抛错时展示可恢复错误页,不炸掉根节点', () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(
        <TopLevelErrorBoundary>
          <Bomb />
        </TopLevelErrorBoundary>,
      );
      expect(screen.getByText('appError.title')).toBeTruthy();
      expect(screen.getByText('appError.reload')).toBeTruthy();
      expect(screen.getByText('appError.backHome')).toBeTruthy();
      expect(screen.queryByText(/provider boom/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
      expect(screen.getByText(/provider boom/)).toBeTruthy();
    } finally {
      silence.mockRestore();
    }
  });

  it('抛出非 Error 值时归一化为字符串展示', () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(
        <TopLevelErrorBoundary>
          <StringBomb />
        </TopLevelErrorBoundary>,
      );
      expect(screen.getByText('appError.title')).toBeTruthy();
      expect(screen.queryByText(/string boom/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
      expect(screen.getByText(/string boom/)).toBeTruthy();
    } finally {
      silence.mockRestore();
    }
  });
});
