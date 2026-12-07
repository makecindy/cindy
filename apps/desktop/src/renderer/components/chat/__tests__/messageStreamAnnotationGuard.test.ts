// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';

import {
  focusAnnotationPreviewForHosts,
  focusPersistentAnnotationPreviewForHost,
  hasUnsavedAnnotationPreviewForHosts,
} from '../messageStreamAnnotationGuard';

describe('unsaved annotation preview host guard', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('matches a session-only ancestor without a pooled guest or direct host', () => {
    const preview = document.createElement('div');
    preview.tabIndex = -1;
    preview.dataset.previewAnnotationUnsaved = 'true';
    preview.dataset.previewAncestorHosts = JSON.stringify(['session-a', 'tab-a']);
    document.body.append(preview);

    expect(hasUnsavedAnnotationPreviewForHosts(['session-a'])).toBe(true);
    expect(hasUnsavedAnnotationPreviewForHosts(['tab-a'])).toBe(true);
    expect(hasUnsavedAnnotationPreviewForHosts(['session-b'])).toBe(false);
    expect(focusAnnotationPreviewForHosts(['session-a'])).toBe(true);
    expect(document.activeElement).toBe(preview);
  });

  it('ignores resolved or persistent-narration previews', () => {
    const saved = document.createElement('div');
    saved.dataset.previewAncestorHosts = JSON.stringify(['session-a']);
    const persistent = document.createElement('div');
    persistent.dataset.previewAnnotationUnsaved = 'true';
    persistent.dataset.previewAncestorHosts = JSON.stringify(['session-a']);
    persistent.dataset.previewPersistentNarration = 'session-a';
    document.body.append(saved, persistent);

    expect(hasUnsavedAnnotationPreviewForHosts(['session-a'])).toBe(false);
  });

  it('focuses a persistent-tail preview only for its retaining summary', () => {
    const preview = document.createElement('div');
    preview.tabIndex = -1;
    preview.dataset.previewAnnotationUnsaved = 'true';
    preview.dataset.previewHost = 'work:tail';
    preview.dataset.previewAncestorHosts = JSON.stringify(['work:summary', 'work:tail']);
    preview.dataset.previewPersistentNarration = 'work:summary';
    document.body.append(preview);

    expect(hasUnsavedAnnotationPreviewForHosts(['work:summary'])).toBe(false);
    expect(focusPersistentAnnotationPreviewForHost('work:summary')).toBe(true);
    expect(document.activeElement).toBe(preview);
    expect(focusPersistentAnnotationPreviewForHost('work:other')).toBe(false);
  });
});
