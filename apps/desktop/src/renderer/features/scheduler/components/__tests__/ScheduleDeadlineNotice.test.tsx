// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ScheduleDeadlineNotice } from '../ScheduleDeadlineNotice';

afterEach(cleanup);

it('keeps the existing expiry presentation for a resident automation that ended itself', () => {
  render(<ScheduleDeadlineNotice expireAt={Date.now() - 1_000} expired />);
  expect(screen.getByText(/scheduler\.deadline\.label/)).toBeTruthy();
  expect(screen.getByText(/scheduler\.deadline\.expired/)).toBeTruthy();
});

it('shows only the deadline while the automation has not expired', () => {
  render(<ScheduleDeadlineNotice expireAt={Date.now() + 60_000} expired={false} />);
  expect(screen.getByText(/scheduler\.deadline\.label/)).toBeTruthy();
  expect(screen.queryByText(/scheduler\.deadline\.expired/)).toBeNull();
});
