// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { UpdateNoticeDialog } from '@/components/UpdateNoticeDialog';
import type { ReleaseNotes } from '@/release-notes';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (!opts) return key;
      const args = Object.entries(opts).map(([k, v]) => `${k}=${String(v)}`).join(',');
      return `${key}(${args})`;
    },
    i18n: { language: 'zh-CN' },
  }),
}));

function notesFor(version: string, date: string): ReleaseNotes {
  return {
    version,
    date,
    contributors: [],
    sections: [],
    topics: [{ title: `条目 ${version}`, text: '正文。', contributors: [] }],
  };
}

const NEWEST = notesFor('0.1.21', '2026-07-29');
const OLDER = notesFor('0.1.20', '2026-07-20');

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderAuto(releaseNotes: ReleaseNotes[]) {
  return render(
    <UpdateNoticeDialog
      open
      mode="auto"
      releaseNotes={releaseNotes}
      allVersions={null}
      loadVersion={vi.fn().mockResolvedValue(null)}
      onDismiss={vi.fn()}
    />,
  );
}

describe('UpdateNoticeDialog auto layout', () => {
  it('single version: version badge in header and content, single-version aria', () => {
    renderAuto([NEWEST]);

    expect(screen.queryByText(/update\.notice\.versionsSpan/)).toBeNull();
    expect(screen.getAllByText(/2026/).length).toBeGreaterThan(0);
    expect(screen.getAllByText('v0.1.21')).toHaveLength(2);
    expect(
      screen.getByText('update.notice.ariaDescription(version=0.1.21)'),
    ).toBeTruthy();
  });

  it('multiple versions: version badge in header, per-version badges, span aria', () => {
    renderAuto([NEWEST, OLDER]);

    expect(screen.queryByText(/update\.notice\.versionsSpan/)).toBeNull();
    expect(screen.getAllByText('v0.1.21')).toHaveLength(2);
    expect(screen.getByText('v0.1.20')).toBeTruthy();
    expect(
      screen.getByText('update.notice.ariaDescriptionSpan(from=0.1.20,count=2)'),
    ).toBeTruthy();
  });

  it('renders one content block per aggregated version', () => {
    renderAuto([NEWEST, OLDER]);

    expect(screen.getByText('条目 0.1.21')).toBeTruthy();
    expect(screen.getByText('条目 0.1.20')).toBeTruthy();
  });
});
