// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { LoginBackButton, LoginInput, LoginMethodRow } from '../LoginControls';

describe('登录控件 hover 叠层', () => {
  afterEach(() => cleanup());

  it('返回钮箭头位于叠层之上', () => {
    render(<LoginBackButton label="Back" onClick={() => {}} />);
    const svg = screen.getByTestId('login-back-button').querySelector('svg');
    expect(svg?.getAttribute('class')).toContain('z-[1]');
  });

  it('方式行图标与文字位于叠层之上', () => {
    render(
      <LoginMethodRow
        top={158}
        title="Sign in with a personal account"
        subtitle="Send a verification code to your email"
        onClick={() => {}}
        testId="row"
      />,
    );
    const contentLayers = [...screen.getByTestId('row').children].filter((child) =>
      child.className.includes('absolute'),
    );
    expect(contentLayers).toHaveLength(3);
    for (const layer of contentLayers) expect(layer.className).toContain('z-[1]');
  });

  it('输入框底色不用 background 简写,hover 的 background-image 叠层得以生效', () => {
    render(<LoginInput value="" onChange={() => {}} placeholder="Email" testId="input" />);
    const input = screen.getByRole('textbox');
    const style = input.getAttribute('style') ?? '';
    expect(style).toContain('background-color');
    expect(style).not.toMatch(/(^|;)\s*background:/);
    expect(input.className).toContain('hover:enabled:[background-image:');
  });
});
