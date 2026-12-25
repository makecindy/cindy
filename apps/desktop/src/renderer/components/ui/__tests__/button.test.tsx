// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Button, type ButtonVariant } from '../button';

const CONTRACT: Record<ButtonVariant, string[]> = {
  primary: [
    '[--button-face-bg:var(--surface-chip)]',
    'text-[var(--text-primary)]',
    'enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--button-primary-hover)]',
    'enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--button-primary-pressed)]',
  ],
  secondary: [
    '[--button-face-bg:var(--surface-elevated)]',
    '[--button-face-border:var(--border-default)]',
    'text-[var(--text-primary)]',
    'enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--button-secondary-hover)]',
    'enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--button-secondary-pressed)]',
  ],
  cta: [
    '[--button-face-bg:var(--accent-cta-bg-pure)]',
    'text-[var(--accent-pure-cta-fg)]',
    'enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--button-cta-hover)]',
    'enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--button-cta-pressed)]',
  ],
};

const FORBIDDEN = [
  'hover:opacity',
  'settings-btn-secondary',
  'h-10',
  'h-[40px]',
  'rounded-lg',
  'rounded-xl',
];

function classOf(name: string): string {
  return screen.getByRole('button', { name }).className;
}

function missing(cls: string, required: string[]): string[] {
  return required.filter((token) => !cls.includes(token));
}

describe('Button 样式合同', () => {
  afterEach(cleanup);

  for (const variant of Object.keys(CONTRACT) as ButtonVariant[]) {
    it(`${variant}：token 绑定齐全、胶囊圆角、text-13/500`, () => {
      render(<Button variant={variant}>{variant}</Button>);
      const cls = classOf(variant);

      expect(missing(cls, CONTRACT[variant]), `${variant} 缺失 token`).toEqual([]);
      expect(cls).toContain('rounded-full');
      expect(cls).toContain('whitespace-nowrap');
      expect(cls).toContain('[&_svg]:shrink-0');
      expect(cls).toContain('text-13');
      expect(cls).toContain('font-medium');
      for (const banned of FORBIDDEN) {
        expect(cls, `${variant} 不应出现 ${banned}`).not.toContain(banned);
      }
    });
  }

  it('显式传入 whitespace-normal 时覆盖默认单行约束（多行确认按钮等例外）', () => {
    render(<Button className="h-auto min-h-9 whitespace-normal py-1.5">Long action</Button>);
    const cls = classOf('Long action');
    expect(cls).toContain('whitespace-normal');
    expect(cls).not.toContain('whitespace-nowrap');
  });

  it('尺寸为 28 / 32 / 36 三档', () => {
    render(
      <>
        <Button size="sm">Sm</Button>
        <Button size="md">Md</Button>
        <Button size="lg">Lg</Button>
      </>,
    );
    expect(classOf('Sm')).toContain('h-7');
    expect(classOf('Md')).toContain('h-8');
    expect(classOf('Lg')).toContain('h-9');
  });

  it('focus-visible 走 --focus-ring；禁用态走普通指针 + 60% 不透明度', () => {
    render(<Button disabled>Disabled</Button>);
    const cls = classOf('Disabled');
    expect(cls).toContain('focus-visible:ring-[var(--focus-ring)]');
    expect(cls).toContain('disabled:cursor-not-allowed');
    expect(cls).toContain('disabled:opacity-60');
  });

  it('loading retains the action name, hides its label and blocks duplicate submission', () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <Button loading onClick={onClick}>
        Save
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.querySelector('.opacity-0')?.textContent).toBe('Save');
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
    rerender(<Button onClick={onClick}>Save</Button>);
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
    expect(button.querySelector('.opacity-0')).toBeNull();
  });

  it('a progress-view action remains usable while busy, unless explicitly disabled', () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <Button loading allowWhileLoading onClick={onClick}>
        View progress
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'View progress' }) as HTMLButtonElement;
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
    expect(button.querySelector('.opacity-0')?.textContent).toBe('View progress');
    rerender(
      <Button loading allowWhileLoading disabled onClick={onClick}>
        View progress
      </Button>,
    );
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('compact exceptions and danger treatments share the same Button contract', () => {
    render(
      <>
        <Button size="xxs" compact>
          Resume
        </Button>
        <Button size="xs" tone="danger">
          Delete
        </Button>
        <Button palette="confirmation" tone="danger-solid">
          Confirm
        </Button>
      </>,
    );
    expect(classOf('Resume')).toContain('h-[22px]');
    expect(classOf('Delete')).toContain('h-6');
    expect(classOf('Delete')).toContain('text-[var(--text-danger)]');
    expect(classOf('Confirm')).toContain('[--button-face-bg:hsl(var(--destructive))]');
    expect(classOf('Confirm')).not.toContain('[--button-face-bg:var(--confirm-btn-primary-bg)]');
  });

  it('禁用态不得再触发 hover / active 换色（hover 一律带 enabled: 前缀）', () => {
    for (const variant of Object.keys(CONTRACT) as ButtonVariant[]) {
      cleanup();
      render(
        <Button variant={variant} disabled>
          {variant}
        </Button>,
      );
      const cls = classOf(variant);
      const bare = cls
        .split(/\s+/)
        .filter((c) => c.startsWith('hover:') || c.startsWith('active:'));
      expect(bare, `${variant} 存在无 enabled: 前缀的交互态`).toEqual([]);
    }
  });

  it('自证伪：合同表被改错时守卫必然红', () => {
    render(<Button variant="secondary">S</Button>);
    const cls = classOf('S');
    expect(missing(cls, ['bg-[var(--settings-btn-secondary-bg)]'])).toEqual([
      'bg-[var(--settings-btn-secondary-bg)]',
    ]);
    expect('hover:opacity-90').toMatch(/hover:opacity/);
  });
});
