import type {
  EntryWidgetIcon,
  EntryWidgetTarget,
} from '../../modules/cindy-entry-widget/src';
import type { DesktopEntryIcon } from './desktopEntryIcon';
import {
  desktopEntryAvatarSignature,
  desktopEntryDestinationUrl,
  desktopEntryId,
  desktopEntryTitle,
} from './desktopEntryModel';
import { desktopEntryScheme } from './desktopEntryScheme';
import type { ResolvableCompanionIcon } from './useDesktopEntryIconResolver';
import type { DesktopEntryRow } from './useDesktopEntryRows';

export interface EntryWidgetInput {
  accountKey: string;
  authenticated: boolean;
  ready: boolean;
  rows: readonly DesktopEntryRow[];
  cindyTaskTitle: string;
}

export interface EntryWidgetWriterDeps {
  write(targets: readonly EntryWidgetTarget[]): Promise<boolean>;
  resolveIcon(row: ResolvableCompanionIcon): Promise<DesktopEntryIcon>;
}

export interface EntryWidgetWriter {
  update(input: EntryWidgetInput): Promise<void>;
}

interface WriterState {
  icons: Map<string, EntryWidgetIcon | undefined>;
  iconsAccount: string;
  written: { accountKey: string; signature: string } | null;
  cleared: boolean;
}

function widgetIcon(icon: DesktopEntryIcon): EntryWidgetIcon | undefined {
  if (icon.kind === 'image' && icon.pngBase64) {
    return { kind: 'image', pngBase64: icon.pngBase64, background: icon.background };
  }
  if (icon.kind === 'glyph' && icon.text) {
    return { kind: 'glyph', text: icon.text, background: icon.background };
  }
  return undefined;
}

export function createEntryWidgetWriter(deps: EntryWidgetWriterDeps): EntryWidgetWriter {
  const state: WriterState = {
    icons: new Map(),
    iconsAccount: '',
    written: null,
    cleared: false,
  };
  let latest: EntryWidgetInput | null = null;
  let running: Promise<void> | null = null;

  const superseded = (input: EntryWidgetInput) => !!latest
    && (latest.accountKey !== input.accountKey || latest.authenticated !== input.authenticated);

  async function clear(): Promise<void> {
    if (state.cleared) return;
    state.icons = new Map();
    state.written = null;
    if (await deps.write([])) state.cleared = true;
  }

  async function sync(input: EntryWidgetInput): Promise<void> {
    if (!input.authenticated) {
      await clear();
      return;
    }
    if (!input.ready) return;
    if (state.iconsAccount !== input.accountKey) {
      state.icons = new Map();
      state.iconsAccount = input.accountKey;
      state.written = null;
      state.cleared = false;
    }
    const scheme = desktopEntryScheme();
    const targets: EntryWidgetTarget[] = [{
      id: desktopEntryId({ kind: 'new-task' }),
      title: desktopEntryTitle(input.cindyTaskTitle, 'Cindy'),
      subtitle: '',
      url: desktopEntryDestinationUrl({ kind: 'new-task' }, scheme),
    }];
    const signature: string[] = [`new-task|${targets[0].title}|${scheme}`];
    for (const row of input.rows) {
      const link = {
        kind: 'companion' as const,
        deviceId: row.deviceId,
        collectionId: row.collectionId,
        companionId: row.companionId,
        sessionId: row.sessionId,
      };
      const id = desktopEntryId(link);
      const cacheKey = `${id}:${desktopEntryAvatarSignature(row.avatar, row.title)}`;
      if (!state.icons.has(cacheKey)) {
        const icon = await deps
          .resolveIcon({ avatar: row.avatar, title: row.title, deviceId: row.deviceId, online: row.online })
          .catch((): DesktopEntryIcon => ({ kind: 'brand' }));
        if (superseded(input)) return;
        state.icons.set(cacheKey, widgetIcon(icon));
      }
      const title = desktopEntryTitle(row.title, '');
      const subtitle = row.deviceName ?? '';
      const url = desktopEntryDestinationUrl(link, scheme);
      targets.push({
        id,
        title,
        subtitle,
        url,
        icon: state.icons.get(cacheKey),
      });
      signature.push(`${id}|${title}|${subtitle}|${cacheKey}|${scheme}|${url}`);
    }
    const next = signature.join('\n');
    if (state.written?.accountKey === input.accountKey && state.written.signature === next) return;
    if (superseded(input)) return;
    if (!(await deps.write(targets))) return;
    state.written = { accountKey: input.accountKey, signature: next };
    state.cleared = false;
  }

  async function drain(): Promise<void> {
    while (latest) {
      const input = latest;
      latest = null;
      await sync(input);
    }
  }

  const update = (input: EntryWidgetInput): Promise<void> => {
    latest = input;
    if (!running) {
      running = drain().finally(() => {
        running = null;
        if (latest) void update(latest);
      });
    }
    return running;
  };

  return { update };
}
