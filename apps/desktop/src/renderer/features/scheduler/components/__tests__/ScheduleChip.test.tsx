// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

// The shared-quota rail observes auth; this component fixture has no auth host.
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  // ScheduleChips 经模型面板的远程位置候选间接加载 i18n 初始化。
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
// These cases mount the timing chip only; device/auth state belongs to the model picker.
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

// Issue 15195, regression: the popover closed only when the pointer landed on the outer
// column, so the gap between the two cards and the empty area under the shorter
// right-hand card — both owned by the inner two-column row — left it stuck open.
// The row is the popover content's second child: the mode card, then the row.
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
