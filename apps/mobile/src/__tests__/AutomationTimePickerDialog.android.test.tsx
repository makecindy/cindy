// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { AutomationTimePickerDialog } from '@/scheduler/AutomationTimePickerDialog.android';

const nativePicker = vi.hoisted(() => ({ props: null as null | Record<string, unknown> }));

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@expo/ui/jetpack-compose', () => ({
  Host: ({ children }: { children?: React.ReactNode }) => children,
  TimePickerDialog: (props: Record<string, unknown>) => {
    nativePicker.props = props;
    return null;
  },
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', () => ({
  useTheme: () => ({
    colors: {
      surfaceElevated: 'surfaceElevated',
      surfaceChip: 'surfaceChip',
      ctaText: 'ctaText',
      textPrimary: 'textPrimary',
      cta: 'cta',
    },
    mode: 'light',
  }),
}));

afterEach(() => {
  nativePicker.props = null;
  vi.useRealTimers();
});

it.each([
  new Date(2026, 2, 8, 1, 59, 0, 0),
  new Date(2026, 9, 4, 1, 59, 0, 0),
])('anchors the native picker to the same local clock across today changes', (today) => {
  vi.useFakeTimers();
  vi.setSystemTime(today);
  const onSelect = vi.fn();
  const onDismiss = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);

  try {
    act(() => root.render(
      <AutomationTimePickerDialog visible clock="02:15" onSelect={onSelect} onDismiss={onDismiss} />,
    ));

    const initialDate = nativePicker.props?.initialDate;
    expect(initialDate).toBe(new Date(2026, 0, 1, 2, 15, 0, 0).toISOString());

    act(() => {
      (nativePicker.props?.onDateSelected as (date: Date) => void)(new Date(String(initialDate)));
    });

    expect(onSelect).toHaveBeenCalledExactlyOnceWith('02:15');
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith();
  } finally {
    act(() => root.unmount());
  }
});

it('dismisses without selecting when the native picker is cancelled', () => {
  const onSelect = vi.fn();
  const onDismiss = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);

  try {
    act(() => root.render(
      <AutomationTimePickerDialog visible clock="02:15" onSelect={onSelect} onDismiss={onDismiss} />,
    ));

    act(() => (nativePicker.props?.onDismissRequest as () => void)());

    expect(onSelect).not.toHaveBeenCalled();
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith();
  } finally {
    act(() => root.unmount());
  }
});
