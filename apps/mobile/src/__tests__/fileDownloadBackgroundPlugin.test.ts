import { createRequire } from 'node:module';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { addDownloadTaskIdentifier } = require('../../plugins/with-file-download-background.js') as {
  addDownloadTaskIdentifier: (infoPlist: Record<string, unknown>, bundleId: string) => Record<string, unknown>;
};

it('declares the download task family once and keeps the identifiers already there', () => {
  const plist = { BGTaskSchedulerPermittedIdentifiers: ['app.cindy.usage-refresh'] };
  const once = addDownloadTaskIdentifier(plist, 'app.cindy.mobile');
  expect(addDownloadTaskIdentifier(once, 'app.cindy.mobile')).toEqual({
    BGTaskSchedulerPermittedIdentifiers: ['app.cindy.usage-refresh', 'app.cindy.mobile.file-download.*'],
  });
});

it('is enabled in the app config', () => {
  const { expo } = require('../../app.json') as { expo: { plugins: unknown[] } };
  expect(expo.plugins).toContain('./plugins/with-file-download-background');
});
