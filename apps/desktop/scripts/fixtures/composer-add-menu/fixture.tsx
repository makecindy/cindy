import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { InstalledGhost } from '../../../src/shared/ghost';
import { projectGhostComposerEntries } from '../../../src/shared/ghostComposer';
import {
  buildComposerSuggestionEntries,
  type ComposerPluginSuggestion,
  type ComposerSuggestionAction,
  type ComposerSuggestionEntry,
} from '../../../src/renderer/lib/composerSuggestion';
import type { AtResourceItem } from '../../../src/renderer/lib/atResourceService';
import { AtMentionPanel } from '../../../src/renderer/components/new-chat/AtMentionPanel';
import { SketchDialog } from '../../../src/renderer/components/new-chat/SketchDialog';
import { ExtraDirsButton } from '../../../src/renderer/components/new-chat/ExtraDirsButton';
import { ctx, mountPage } from '../../ui-page/harness';

function makeBadgeIcon(bg: string, glyph: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><rect width="40" height="40" rx="10" fill="${bg}"/><text x="20" y="25" text-anchor="middle" font-size="16" font-weight="600" fill="#fff" font-family="-apple-system,sans-serif">${glyph}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function makeFixtureGhost(
  id: string,
  name: string,
  options: { command?: string; enabled?: boolean; iconDataUrl?: string } = {},
): InstalledGhost {
  return {
    manifest: {
      id,
      name,
      version: '1.0.0',
      description: name,
      ...(options.command ? { command: options.command } : {}),
    },
    dir: `/tmp/ghosts/${id}`,
    enabled: options.enabled ?? true,
    trusted: true,
    ...(options.iconDataUrl ? { iconDataUrl: options.iconDataUrl } : {}),
  } as InstalledGhost;
}

const FIXTURE_GHOSTS: InstalledGhost[] = [
  makeFixtureGhost('antigravity', 'Antigravity', { enabled: false }),
  makeFixtureGhost('capcut', '剪映与 CapCut', { enabled: true }),
  makeFixtureGhost('feishu', '飞书', {
    command: 'feishu',
    iconDataUrl: makeBadgeIcon('#2563EB', '飞'),
  }),
  makeFixtureGhost('cindy-github', 'GitHub', {
    command: 'cindy-github',
    iconDataUrl: makeBadgeIcon('#18181B', 'G'),
  }),
  makeFixtureGhost('cindy-art', 'Art', {
    command: 'cindy-art',
    iconDataUrl: makeBadgeIcon('#EC4899', 'A'),
  }),
  makeFixtureGhost('cindy-web-search', 'Web Search', {
    command: 'cindy-web-search',
    iconDataUrl: makeBadgeIcon('#0EA5E9', 'W'),
  }),
  makeFixtureGhost('google-gmail', 'Gmail', {
    command: 'google-gmail',
    iconDataUrl: makeBadgeIcon('#EA4335', 'M'),
  }),
  makeFixtureGhost('xd-sites', 'XD Sites', {
    command: 'xd-sites',
  }),
];

const FIXTURE_RESOURCES: AtResourceItem[] = [
  { type: 'bot', name: '小文助手', relPath: 'bot-xiaowen', _nameLower: '小文助手', _relPathLower: 'bot-xiaowen' },
  { type: 'bot', name: 'PR 管理员', relPath: 'bot-pr', _nameLower: 'pr 管理员', _relPathLower: 'bot-pr' },
];

function Fixture() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(true);
  const [sketch, setSketch] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const draw: ComposerSuggestionAction = {
    id: 'draw-sketch', label: t('sketch.title'), run: () => setSketch(true),
  };
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(0);

  let entries: ComposerSuggestionEntry[];
  let referenceDirPaths: string[] = [];

  if (ctx.case === 'plugins') {
    const orderedGhosts = projectGhostComposerEntries(FIXTURE_GHOSTS, [], {
      recentIds: ['cindy-github', 'feishu'],
      updatedAtById: {
        'xd-sites': 3000,
        'cindy-art': 2000,
        'google-gmail': 1000,
      },
    });
    const pluginSuggestions: ComposerPluginSuggestion[] = orderedGhosts
      .filter((ghost) => ghost.enabled && Boolean(ghost.manifest.command))
      .map((ghost) => {
        const command = ghost.manifest.command!;
        return {
          item: {
            type: 'plugin-command' as const,
            name: ghost.manifest.name,
            relPath: command,
            pluginId: ghost.manifest.id,
            ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
            sourceLabel: command,
            _nameLower: `${ghost.manifest.name} ${command}`.toLowerCase(),
            _relPathLower: `${command} ${ghost.manifest.id}`.toLowerCase(),
          },
        };
      });
    const actions: ComposerSuggestionAction[] = [
      { id: 'attach-files', label: t('extraDirs.addFiles'), run: () => {} },
      { id: 'capture-screenshot', label: t('regionScreenshot.composerEntry'), run: () => {} },
      draw,
      { id: 'new-goal', label: t('goal.newGoalMenuItem'), run: () => {} },
      { id: 'plan-mode', label: t('planMode.menuItem'), run: () => {} },
      { id: 'collaboration', label: t('newChat.collaboration.modeLabel'), run: () => {} },
      { id: 'add-extra-dir', label: t('extraDirs.add'), opensPanelPage: true, run: () => {} },
    ];
    entries = buildComposerSuggestionEntries({
      query,
      actions,
      resources: FIXTURE_RESOURCES,
      plugins: pluginSuggestions,
    });
    referenceDirPaths = ['/workspace/design-notes'];
  } else {
    entries = Array.from({ length: 24 }, (_, i) => ({
      kind: 'resource' as const,
      item: { type: 'file' as const, name: `notes-${i}.md`, relPath: `notes-${i}.md` },
    })).filter(entry => entry.item.name.includes(query));
    if (['actions', 'sketch', 'shapes'].includes(ctx.case) && !query) {
      entries.unshift(
        { kind: 'action', action: { id: 'attach-files', label: t('extraDirs.addFiles'), run: () => {} } },
        { kind: 'action', action: { id: 'capture-screenshot', label: t('regionScreenshot.composerEntry'), run: () => {} } },
        { kind: 'action', action: draw },
      );
    }
    if (ctx.case === 'new-task' && !query) {
      entries.push(
        { kind: 'action', action: { id: 'add-extra-dir', label: t('extraDirs.add'), run: () => {} } },
        { kind: 'action', action: { id: 'project-settings', label: t('projectSettings.title'), run: () => {} } },
      );
    }
  }

  return <div style={{ position: 'absolute', bottom: 32, left: 32 }}>
    {sketch && <SketchDialog disabled={false} onClose={() => setSketch(false)}
      onAttach={async blob => {
        const reader = new FileReader();
        reader.onload = () => setPreview(String(reader.result));
        reader.readAsDataURL(blob);
      }} />}
    {preview && <img src={preview} width={200} alt={t('sketch.title')} />}
    <ExtraDirsButton extraDirsCount={referenceDirPaths.length} hasReferenceDirs={referenceDirPaths.length > 0} open={open} onOpenChange={setOpen}
      maxContentHeight={ctx.case === 'new-task' ? 240 : undefined}
      panel={<AtMentionPanel embedded query={query} searchValue={query} onSearchChange={setQuery}
        state={{ kind: 'ready', items: [], truncated: false }} entries={entries}
        referenceDirs={referenceDirPaths.length > 0 ? { dirs: referenceDirPaths, onRemove: () => {} } : null}
        focusedIndex={focused} onFocusedIndexChange={setFocused} onSelect={entry => {
          if (entry.kind !== 'action') return;
          setOpen(false);
          entry.action.run();
        }}
        onClose={() => setOpen(false)} onRetry={() => {}} />} />
  </div>;
}
void mountPage({ render: () => <Fixture /> });
