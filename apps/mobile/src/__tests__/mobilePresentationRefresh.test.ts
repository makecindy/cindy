import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const APP_ROOT = resolve(__dirname, '..', '..');

function read(relPath: string): string {
  return readFileSync(resolve(APP_ROOT, relPath), 'utf8');
}

describe('mobile localized presentation refresh', () => {
  it('rebuilds the cached composer presentation when the language changes', () => {
    const source = read('app/sessions/[sessionId].tsx');
    const composerProjection = source.slice(
      source.indexOf('const composerLayout = useMemo'),
      source.indexOf('const compactComposer ='),
    );

    expect(composerProjection).toContain('i18nInstance.language');
  });

  it('rebuilds localized session history and tail errors when the language changes', () => {
    const source = read('app/sessions/[sessionId].tsx');
    const renderWindowStart = source.indexOf('const renderWindow = useMemo');
    const renderWindowEnd = source.indexOf('const renderItems = useMemo', renderWindowStart);
    expect(renderWindowStart).toBeGreaterThanOrEqual(0);
    expect(renderWindowEnd).toBeGreaterThan(renderWindowStart);
    const renderWindow = source.slice(renderWindowStart, renderWindowEnd);
    const tailBannerStart = source.indexOf('const tailBannerState = useMemo');
    const tailBannerEnd = source.indexOf('const sendTailContinuation = useCallback', tailBannerStart);
    expect(tailBannerStart).toBeGreaterThanOrEqual(0);
    expect(tailBannerEnd).toBeGreaterThan(tailBannerStart);
    const tailBanner = source.slice(tailBannerStart, tailBannerEnd);

    expect(renderWindow).toContain('i18nInstance.language');
    expect(tailBanner).toContain('i18nInstance.language');
  });

  it('rebuilds open interaction cards when the language changes', () => {
    const source = read('src/session/InteractionPanel.tsx');

    expect(source).toContain('[i18nInstance.language, item.request]');
    expect(source).toContain('[currentIndex, i18nInstance.language, questions]');
    expect(source).toContain('[filePath, i18nInstance.language, originalPlan, planText]');
  });

  it('rebuilds cached payload presentations when the language changes', () => {
    const source = read('src/session/MessageRenderer.tsx');

    expect(source.match(/\[i18nInstance\.language, payload\]/g)).toHaveLength(4);
    expect(source).toContain('[diff, i18nInstance.language]');
  });

  it('localizes stored file-preview failures when they are rendered', () => {
    const source = read('src/session/MessageRenderer.tsx');

    expect(source).toContain('message: describeTextPreviewFailure(previewLoadState.result)');
    expect(source).toContain('[i18nInstance.language, previewLoadState]');
  });

  it('rebuilds remote notices when the language changes', () => {
    const source = read('app/sessions/[sessionId].tsx');

    expect(source).toContain('[visibleConnectionError, i18nInstance.language]');
  });

  it('rebuilds localized session sections when the language changes', () => {
    const source = read('app/devices/[deviceId].tsx');
    const sectionProjection = source.slice(
      source.indexOf('const sections = useMemo'),
      source.indexOf('const displaySections = useMemo'),
    );

    expect(sectionProjection).toContain('i18nInstance.language');
  });

  it('rebuilds file metadata when the language changes', () => {
    const source = read('app/files/[sessionId].tsx');

    expect(source).toContain('[i18nInstance.language, sortMode]');
  });

  it('rebuilds preview-page file metadata when the language changes', () => {
    const source = read('app/files/preview/[sessionId].tsx');
    const directoryRequestStart = source.indexOf(
      'if (!deviceId || !workdir || !initialRelPath) return undefined;',
    );
    const siblingProjectionStart = source.indexOf(
      'if (!deviceId || !workdir || !initialRelPath || !siblingListing) return undefined;',
      directoryRequestStart,
    );
    const siblingProjectionEnd = source.indexOf(
      'const current = siblings?.[pageIndex] ?? null',
      siblingProjectionStart,
    );
    expect(directoryRequestStart).toBeGreaterThanOrEqual(0);
    expect(siblingProjectionStart).toBeGreaterThan(directoryRequestStart);
    expect(siblingProjectionEnd).toBeGreaterThan(siblingProjectionStart);
    const directoryRequest = source.slice(directoryRequestStart, siblingProjectionStart);
    const siblingProjection = source.slice(siblingProjectionStart, siblingProjectionEnd);

    expect(directoryRequest).not.toContain('i18nInstance.language');
    expect(siblingProjection).toContain('i18nInstance.language');
  });

  it('rebuilds quota summaries when the language changes', () => {
    const source = read('src/session/SessionMenuSheet.tsx');

    expect(source).toContain(
      '[accountUsage, i18nInstance.language, quotaBucketTables, session.model, visible, quotaStaleTick, countdownTick, t]',
    );
    expect(source).toContain('[codexRateLimits, i18nInstance.language]');
  });

  it('rebuilds pending-send presentations when the language changes', () => {
    const source = read('app/sessions/[sessionId].tsx');
    const pendingSendProjection = source.slice(
      source.indexOf('const projectedSendItems = useMemo'),
      source.indexOf('const messageListItems = useMemo'),
    );

    expect(pendingSendProjection).toContain('i18nInstance.language');
  });
});
