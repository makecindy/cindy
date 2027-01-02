// @vitest-environment jsdom
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('@/hooks/useModelRouteDevices', () => ({ useModelRouteDevices: () => ({ devices: undefined }) }));

import { ScheduleChip } from '../ScheduleChips';

afterEach(cleanup);

function renderChip(cronExpr: string, intervalMs?: number) {
  const onChange = vi.fn();
  function Harness() {
    const [schedule, setSchedule] = useState({ cronExpr, intervalMs });
    return <ScheduleChip {...schedule} onChangeSchedule={(next) => {
      onChange(next);
      setSchedule({ cronExpr: next.cronExpr, intervalMs: next.intervalMs });
    }} />;
  }
  render(<Harness />);
  fireEvent.click(screen.getByRole('button'));
  return onChange;
}

it.each([5, 28])('labels the %i-minute interval dropdown as an interval, not a clock minute', (minutes) => {
  renderChip(`*/${minutes} * * * *`);
  expect(screen.getByRole('combobox', {
    name: 'scheduler.chips.scheduleField.intervalMinutesAria',
  })).toBeTruthy();
  expect(screen.queryByLabelText('scheduler.chips.scheduleField.scheduleMinuteAria')).toBeNull();
});

it('keeps the clock-minute label for a daily schedule', () => {
  renderChip('30 9 * * *');
  expect(screen.getByRole('textbox', {
    name: 'scheduler.chips.scheduleField.scheduleMinuteAria',
  })).toBeTruthy();
  expect(screen.queryByLabelText('scheduler.chips.scheduleField.intervalMinutesAria')).toBeNull();
});

function timeField(part: 'Hour' | 'Minute') {
  return screen.getByRole<HTMLInputElement>('textbox', {
    name: `scheduler.chips.scheduleField.schedule${part}Aria`,
  });
}

function typeTimeDigits(input: HTMLInputElement, digits: string) {
  for (const digit of digits) {
    if (!fireEvent.keyDown(input, { key: digit })) continue;
    const { value, selectionStart, selectionEnd } = input;
    const start = selectionStart ?? value.length;
    const end = selectionEnd ?? start;
    fireEvent.input(input, {
      inputType: 'insertText', data: digit,
      target: { value: `${value.slice(0, start)}${digit}${value.slice(end)}` },
    });
  }
}

it.each(['* * *', '* * 1-5', '* * 1', '15 * *'])(
  'replaces selected hours and minutes without changing the cron preset (%s)',
  (days) => {
    const onChange = renderChip(`39 18 ${days}`);
    const hour = timeField('Hour');
    const minute = timeField('Minute');
    act(() => { hour.focus(); });
    expect([hour.selectionStart, hour.selectionEnd]).toEqual([0, 2]);
    typeTimeDigits(hour, '08');
    act(() => { minute.focus(); });
    typeTimeDigits(minute, '05');
    expect([hour.value, minute.value]).toEqual(['08', '05']);
    expect(onChange).toHaveBeenLastCalledWith({ cronExpr: `5 8 ${days}`, intervalMs: undefined });
  },
);

it('continues entering digits when the first selected replacement leaves the displayed value unchanged', () => {
  const onChange = renderChip('5 2 * * *');
  const hour = timeField('Hour');
  act(() => { hour.focus(); });
  typeTimeDigits(hour, '2');
  expect(hour.value).toBe('02');
  expect(hour.selectionStart).toBe(hour.selectionEnd);
  typeTimeDigits(hour, '1');
  expect(hour.value).toBe('21');
  expect(onChange).toHaveBeenLastCalledWith({ cronExpr: '5 21 * * *', intervalMs: undefined });
});

it('replaces just the selected digit in each field', () => {
  const onChange = renderChip('39 18 * * *');
  const hour = timeField('Hour');
  const minute = timeField('Minute');
  act(() => { hour.focus(); hour.setSelectionRange(0, 1); });
  typeTimeDigits(hour, '0');
  act(() => { minute.focus(); minute.setSelectionRange(1, 2); });
  typeTimeDigits(minute, '5');
  expect([hour.value, minute.value]).toEqual(['08', '35']);
  expect(onChange).toHaveBeenLastCalledWith({ cronExpr: '35 8 * * *', intervalMs: undefined });
});

it('continues appending at the caret and still caps hours and minutes', () => {
  const onChange = renderChip('37 19 * * *');
  const hour = timeField('Hour');
  const minute = timeField('Minute');
  act(() => { hour.focus(); hour.setSelectionRange(2, 2); });
  typeTimeDigits(hour, '9');
  act(() => { minute.focus(); minute.setSelectionRange(2, 2); });
  typeTimeDigits(minute, '9');
  expect([hour.value, minute.value]).toEqual(['23', '59']);
  expect(onChange).toHaveBeenLastCalledWith({ cronExpr: '59 23 * * *', intervalMs: undefined });
});

it('starts with a fresh minute selection when moving from the hour with Tab', () => {
  const onChange = renderChip('39 18 * * *');
  const hour = timeField('Hour');
  const minute = timeField('Minute');
  act(() => { hour.focus(); hour.setSelectionRange(0, 1); });
  typeTimeDigits(hour, '0');
  fireEvent.keyDown(hour, { key: 'Tab' });
  expect(document.activeElement).toBe(minute);
  expect([minute.selectionStart, minute.selectionEnd]).toEqual([0, 2]);
  typeTimeDigits(minute, '05');
  expect(onChange).toHaveBeenLastCalledWith({ cronExpr: '5 8 * * *', intervalMs: undefined });
});

it('keeps pasting a value and choosing a minute from the time menu', () => {
  const onChange = renderChip('39 18 * * *');
  const hour = timeField('Hour');
  const minute = timeField('Minute');
  act(() => { hour.focus(); });
  fireEvent.input(hour, { inputType: 'insertFromPaste', target: { value: '12' } });
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.chips.scheduleField.openTimePickerAria' }));
  fireEvent.click(screen.getByRole('button', { name: '45' }));
  expect([hour.value, minute.value]).toEqual(['12', '45']);
  expect(onChange).toHaveBeenLastCalledWith({ cronExpr: '45 12 * * *', intervalMs: undefined });
});

it.each([
  { stored: '0 9 * * *', chooseCustom: true },
  { stored: '0 9,18 * * *', chooseCustom: false },
])('lets the user edit the full Cron expression $stored', ({ stored, chooseCustom }) => {
  const onChange = renderChip(stored);
  const customLabel = 'scheduler.chips.scheduleMenu.custom';
  if (chooseCustom) fireEvent.click(screen.getByRole('button', { name: customLabel }));
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: customLabel });
  expect(input.value).toBe(stored);
  expect(onChange).not.toHaveBeenCalled();

  fireEvent.change(input, { target: { value: '' } });
  fireEvent.change(input, { target: { value: '0 9,17 * * *' } });
  expect(input.value).toBe('0 9,17 * * *');
  expect(onChange).toHaveBeenLastCalledWith({ cronExpr: '0 9,17 * * *', intervalMs: undefined });
});

it.each([7, 28, 59])('keeps legacy */%i when the selected minute menu is clicked again', (minutes) => {
  const onChange = renderChip(`*/${minutes} * * * *`);
  const menu = screen.getByRole('button', { name: 'scheduler.chips.scheduleMenu.intervalMinutes' });
  fireEvent.click(menu);
  fireEvent.click(menu);
  expect(onChange).not.toHaveBeenCalled();
  expect(screen.getByRole('combobox').textContent).toContain(`${minutes}*`);
});

it.each([28, 59])('still lets an exact %i-minute interval explicitly enter the supported minute preset', (minutes) => {
  const onChange = renderChip(`*/${minutes} * * * *`, minutes * 60_000);
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.chips.scheduleMenu.intervalMinutes' }));
  expect(onChange).toHaveBeenCalledWith({ cronExpr: '*/5 * * * *', intervalMs: 300_000 });
  onChange.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.chips.scheduleMenu.intervalMinutes' }));
  expect(onChange).not.toHaveBeenCalled();
});

const staleCronValues = ['*/20 * * * *', '0 */8 * * *', '*/28 * * * *', '30 9 * * *'];

it.each(staleCronValues)('starts the minute preset at its default, ignoring exact-interval metadata %s', (cronExpr) => {
  const onChange = renderChip(cronExpr, 28 * 60_000);
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.chips.timingMode.currentExact' }));
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.chips.scheduleMenu.intervalMinutes' }));
  expect(onChange).toHaveBeenCalledWith({ cronExpr: '*/5 * * * *', intervalMs: 300_000 });
});

it.each(staleCronValues)('starts the hour preset at its default, ignoring exact-interval metadata %s', (cronExpr) => {
  const onChange = renderChip(cronExpr, 28 * 60_000);
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.chips.scheduleMenu.interval' }));
  expect(onChange).toHaveBeenCalledWith({ cronExpr: '0 */1 * * *', intervalMs: 3_600_000 });
});

it.each([7, 28, 59])('switches a stale Cron from the current %i-minute interval and keeps the legacy value on menu re-selection', (minutes) => {
  const onChange = renderChip('*/5 * * * *', minutes * 60_000);
  fireEvent.click(screen.getByRole('radio', { name: 'scheduler.chips.timingMode.cron' }));
  expect(onChange).toHaveBeenCalledWith({ cronExpr: `*/${minutes} * * * *`, intervalMs: undefined });
  expect(screen.getByRole('combobox').textContent).toContain(`${minutes}*`);
  onChange.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.chips.scheduleMenu.intervalMinutes' }));
  expect(onChange).not.toHaveBeenCalled();
});

function scheduleChipColumns(): HTMLElement {
  const content = screen.getByRole('dialog');
  return content.firstElementChild!.children[1] as HTMLElement;
}

it('closes the schedule popover when the pointer lands on the two-column row', () => {
  renderChip('30 9 * * *');
  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.pointerDown(scheduleChipColumns());
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps the schedule popover open when the pointer lands inside a card', () => {
  renderChip('30 9 * * *');
  fireEvent.pointerDown(screen.getByRole('textbox', { name: 'scheduler.chips.scheduleField.scheduleMinuteAria' }));
  expect(screen.getByRole('dialog')).toBeTruthy();
});

it.each([
  { stored: '15 9 * * *', part: 'Hour', digits: '12', first: '01', saved: '15 12 * * *' },
  { stored: '58 9 * * *', part: 'Minute', digits: '07', first: '00', saved: '7 9 * * *' },
  { stored: '15 1 * * *', part: 'Hour', digits: '12', first: '01', saved: '15 12 * * *' },
])('replaces the selected clock value while typing $digits into $part ($stored)', ({
  stored, part, digits, first, saved,
}) => {
  const onChange = renderChip(stored);
  const input = screen.getByRole<HTMLInputElement>('textbox', {
    name: `scheduler.chips.scheduleField.schedule${part}Aria`,
  });
  fireEvent.focus(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, 2]);

  fireEvent.keyDown(input, { key: digits[0] });
  expect(input.value).toBe(first);
  expect([input.selectionStart, input.selectionEnd]).toEqual([2, 2]);
  fireEvent.keyDown(input, { key: digits[1] });

  expect(input.value).toBe(digits);
  expect(onChange).toHaveBeenLastCalledWith({ cronExpr: saved, intervalMs: undefined });
});

it.each([
  { stored: '15 1 * * *', digits: '2', atEnd: true, value: '12', saved: '15 12 * * *' },
  { stored: '15 9 * * *', digits: '29', atEnd: false, value: '23', saved: '15 23 * * *' },
])('keeps rolling entry and the hour limit when typing $digits ($stored)', ({
  stored, digits, atEnd, value, saved,
}) => {
  const onChange = renderChip(stored);
  const input = screen.getByRole<HTMLInputElement>('textbox', {
    name: 'scheduler.chips.scheduleField.scheduleHourAria',
  });
  fireEvent.focus(input);
  if (atEnd) input.setSelectionRange(2, 2);
  for (const digit of digits) fireEvent.keyDown(input, { key: digit });

  expect(input.value).toBe(value);
  expect(onChange).toHaveBeenLastCalledWith({ cronExpr: saved, intervalMs: undefined });
});
