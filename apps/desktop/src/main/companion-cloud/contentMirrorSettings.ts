/**
 * Owner-scoped companion-cloud mirror settings (issue #15885: "cloud can't read" mode).
 *
 * File: <owner scope>/companion-cloud/mirror-settings.json — next to the sync bookkeeping
 * (shadowed.json, per-endpoint state) that state.ts already keeps there.
 *
 * Fields:
 *  - contentMirrorEnabled: when false, the conversation mirror uploads no chat text or
 *    attachments to the cloud room (profile, memories and skills still sync; the cursor
 *    stays where it was, so turning it back on catches the room up). Default true.
 *
 * Pattern: synchronous IO + tmp+rename atomic write + in-memory cache invalidated by mtime
 * (aligned with device-link/settings-store.ts), so a second Desktop instance sharing the
 * userData sees another instance's change on its next read.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ownerScopedUserDataPath } from '../appSessionState.js';

export const MIRROR_SETTINGS_FILE = 'mirror-settings.json';

export interface ContentMirrorSettings {
  /** false = the cloud cannot read mirrored chats; only metadata and preferences go up. */
  contentMirrorEnabled: boolean;
}

export const DEFAULT_CONTENT_MIRROR_SETTINGS: ContentMirrorSettings = { contentMirrorEnabled: true };

export interface ContentMirrorSettingsStore {
  read(): ContentMirrorSettings;
  write(settings: ContentMirrorSettings): ContentMirrorSettings;
}

function normalize(value: unknown): ContentMirrorSettings {
  return { contentMirrorEnabled: (value as Partial<ContentMirrorSettings> | null)?.contentMirrorEnabled !== false };
}

export function createContentMirrorSettingsStore(deps: { filePath(): string }): ContentMirrorSettingsStore {
  let cached: { file: string; mtimeMs: number; settings: ContentMirrorSettings } | null = null;

  function read(): ContentMirrorSettings {
    const file = deps.filePath();
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      cached = null;
      return { ...DEFAULT_CONTENT_MIRROR_SETTINGS };
    }
    if (cached && cached.file === file && cached.mtimeMs === stat.mtimeMs) return { ...cached.settings };
    let settings = { ...DEFAULT_CONTENT_MIRROR_SETTINGS };
    try {
      settings = normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch { /* A corrupt file reads as the default, like every other companion-cloud store. */ }
    cached = { file, mtimeMs: stat.mtimeMs, settings };
    return { ...settings };
  }

  function write(settings: ContentMirrorSettings): ContentMirrorSettings {
    const next = normalize(settings);
    const file = deps.filePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(next, null, 2));
    fs.renameSync(temp, file);
    const stat = fs.statSync(file);
    cached = { file, mtimeMs: stat.mtimeMs, settings: next };
    return { ...next };
  }

  return { read, write };
}

let desktopStore: ContentMirrorSettingsStore | null = null;

/** The owner-scoped store the Desktop main process uses; resolved lazily (the app session must exist). */
export function contentMirrorSettingsStore(): ContentMirrorSettingsStore {
  desktopStore ??= createContentMirrorSettingsStore({
    filePath: () => ownerScopedUserDataPath('companion-cloud', MIRROR_SETTINGS_FILE),
  });
  return desktopStore;
}

/** Exported for tests that replace the Desktop binding. */
export const __testing = {
  reset: () => { desktopStore = null; },
  bind: (store: ContentMirrorSettingsStore | null) => { desktopStore = store; },
  setDesktopFilePath: (filePath: () => string) => {
    desktopStore = createContentMirrorSettingsStore({ filePath });
  },
};
