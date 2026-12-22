import { describe, expect, it } from 'vitest';

import { shouldRestorePdfPage } from '../pdfPageRestore';

describe('shouldRestorePdfPage', () => {
  it('restores a remembered page above the first that the document still has', () => {
    expect(shouldRestorePdfPage(12, { page: 1, pages: 40 })).toBe(true);
    expect(shouldRestorePdfPage(40, { page: 1, pages: 40 })).toBe(true);
  });

  it('does not restore without a remembered page', () => {
    expect(shouldRestorePdfPage(undefined, { page: 1, pages: 40 })).toBe(false);
  });

  it('never restores the first page', () => {
    expect(shouldRestorePdfPage(1, { page: 1, pages: 40 })).toBe(false);
    expect(shouldRestorePdfPage(0, { page: 1, pages: 40 })).toBe(false);
    expect(shouldRestorePdfPage(-3, { page: 1, pages: 40 })).toBe(false);
  });

  it('refuses a remembered page beyond the current page count', () => {
    expect(shouldRestorePdfPage(41, { page: 1, pages: 40 })).toBe(false);
    expect(shouldRestorePdfPage(12, { page: 1, pages: 0 })).toBe(false);
  });

  it('refuses a remembered page that is not an integer', () => {
    for (const saved of [1.5, 12.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(shouldRestorePdfPage(saved, { page: 1, pages: 40 })).toBe(false);
    }
  });

  it('does not command a reader that is already on the remembered page', () => {
    expect(shouldRestorePdfPage(12, { page: 12, pages: 40 })).toBe(false);
  });
});
