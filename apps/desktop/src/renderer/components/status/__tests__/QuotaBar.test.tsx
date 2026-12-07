import { colorRegistry } from '../../../themes/color-registry';
import '../../../themes/colors';
// @vitest-environment jsdom

import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { QuotaBar, quotaSeverity } from '../QuotaBar';

const bootstrapSource = readFileSync(
  resolve(__dirname, '..', '..', '..', 'styles', 'generated', 'tokens.css'),
  'utf8',
).replace(/\r\n/g, '\n');

describe('QuotaBar', () => {
  it.each([
    { usedPercent: -5, expected: '0' },
    { usedPercent: 250, expected: '100' },
    { usedPercent: Number.NaN, expected: '0' },
  ])('clamps $usedPercent to aria-valuenow=$expected', ({ usedPercent, expected }) => {
    const { getByRole } = render(<QuotaBar usedPercent={usedPercent} />);

    expect(getByRole('progressbar').getAttribute('aria-valuenow')).toBe(expected);
  });

  it.each([
    { usedPercent: 69.9, expected: 'normal' },
    { usedPercent: 70, expected: 'warn' },
    { usedPercent: 89.9, expected: 'warn' },
    { usedPercent: 90, expected: 'crit' },
    { usedPercent: 100, expected: 'crit' },
  ])('renders $usedPercent as $expected severity', ({ usedPercent, expected }) => {
    const { getByRole } = render(<QuotaBar usedPercent={usedPercent} />);

    expect(getByRole('progressbar').getAttribute('data-severity')).toBe(expected);
  });

  it.each([
    { usedPercent: 69.9, expected: 'normal' },
    { usedPercent: 70, expected: 'warn' },
    { usedPercent: 89.9, expected: 'warn' },
    { usedPercent: 90, expected: 'crit' },
    { usedPercent: 100, expected: 'crit' },
  ] as const)('derives $usedPercent as $expected severity', ({ usedPercent, expected }) => {
    expect(quotaSeverity(usedPercent)).toBe(expected);
  });

  it('renders distinct regular and mini size classes', () => {
    const { getByRole, rerender } = render(<QuotaBar usedPercent={1} />);
    const regular = getByRole('progressbar');

    expect(regular.classList.contains('h-[7px]')).toBe(true);
    expect(regular.classList.contains('w-full')).toBe(true);
    expect(regular.firstElementChild?.classList.contains('min-w-[7px]')).toBe(true);

    rerender(<QuotaBar usedPercent={1} size="mini" />);
    const mini = getByRole('progressbar');

    expect(mini.classList.contains('h-[5px]')).toBe(true);
    expect(mini.classList.contains('w-[32px]')).toBe(true);
    expect(mini.classList.contains('inline-flex')).toBe(true);
    expect(mini.firstElementChild?.classList.contains('min-w-[4px]')).toBe(true);
  });

  it('hides the fill at zero while keeping the minimum dot for a positive fraction', () => {
    const { getByRole, rerender } = render(<QuotaBar usedPercent={0} />);
    const zeroFill = getByRole('progressbar').firstElementChild as HTMLElement;

    expect(zeroFill.style.width).toBe('0%');
    expect(zeroFill.classList.contains('min-w-[7px]')).toBe(false);

    rerender(<QuotaBar usedPercent={0.5} />);
    const fractionalFill = getByRole('progressbar').firstElementChild as HTMLElement;

    expect(fractionalFill.style.width).toBe('0.5%');
    expect(fractionalFill.classList.contains('min-w-[7px]')).toBe(true);
  });

  it('exposes the progressbar role and rounded aria values', () => {
    const { getByRole } = render(
      <QuotaBar usedPercent={42.6} ariaLabel="5 小时" />,
    );
    const progressbar = getByRole('progressbar', { name: '5 小时' });

    expect(progressbar.getAttribute('aria-valuemin')).toBe('0');
    expect(progressbar.getAttribute('aria-valuemax')).toBe('100');
    expect(progressbar.getAttribute('aria-valuenow')).toBe('43');
  });

  it('renders an upper cycle layer only when showRemaining and cycleRemainingPercent exceeds usable remaining', () => {
    const { container, rerender } = render(
      <QuotaBar usedPercent={85} showRemaining cycleRemainingPercent={64} ariaLabel="混合配额" />,
    );
    const layer = container.querySelector('[data-quota-cycle-layer]') as HTMLElement | null;
    expect(layer).not.toBeNull();
    expect(layer?.getAttribute('data-quota-cycle-layer')).toBe('64');
    expect(layer?.style.width).toBe('64%');

    rerender(<QuotaBar usedPercent={36} showRemaining cycleRemainingPercent={64} ariaLabel="混合配额" />);
    expect(container.querySelector('[data-quota-cycle-layer]')).toBeNull();
  });

  it('Light / Dark 都将额度条收敛到已批准语义色', () => {
    const aliases = {
      'quota-bar-fill': 'text-secondary',
      'quota-bar-warn': 'warning-fg',
      'quota-bar-crit': 'error-flat',
      'quota-bar-track': 'surface-chip',
    } as const;

    for (const [quotaToken, semanticToken] of Object.entries(aliases)) {
      for (const mode of ['light', 'dark'] as const) expect(colorRegistry.resolveDefault(quotaToken, mode)).toBe(`var(--${semanticToken})`);
      expect(
        bootstrapSource.match(
          new RegExp(`--${quotaToken}: var\\(--${semanticToken}\\);`, 'g'),
        ),
      ).toHaveLength(2);
    }
  });
});
