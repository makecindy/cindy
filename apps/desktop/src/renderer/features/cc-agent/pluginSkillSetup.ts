import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import type { JSONContent } from '@tiptap/core';
import { leadingSlashInvocation } from '@cindy/maker-shared';
import type { InstalledGhost } from '../../../shared/ghost';
import {
  installedGhostLogicalIdentity,
  installedGhostStoragePart,
} from '../../../shared/pluginIdentity';
import { getWorkdirDisabledGhostIds, useWorkdirDisabledGhostIds } from '@/cindy-brain/ghostWorkdirFilter';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import {
  getDraft as getComposerDraft,
  plainTextToTiptapDoc,
  saveDraft as saveComposerDraft,
  tiptapDocHasContent,
} from '@/lib/composerDraftStore';
import type { PluginSkillSetupPaletteEntry } from '@/lib/slashCommands';
import { toast } from '@/lib/toast';
import { usePluginInPlace } from '@/features/plugin/lib/pluginInPlace';
import { readPluginRecommendationSnapshot } from './pluginHomeSuggestions';
import {
  getPendingPluginSuggestion,
  startPendingPluginSuggestion,
  takePendingPluginSuggestion,
  type PluginSuggestionRequest,
} from './pendingPluginSuggestion';

export type PluginSkillSetupState = 'install' | 'enable';

export const PLUGIN_SKILL_SETUPS: readonly {
  ghostId: string;
  skillName: string;
  descriptionKeys: Record<PluginSkillSetupState, string>;
}[] = [
  {
    ghostId: 'cindy-github',
    skillName: 'pr',
    descriptionKeys: {
      install: 'commandPalette.pluginSkills.pr.install',
      enable: 'commandPalette.pluginSkills.pr.enable',
    },
  },
];

const SETUP_META_KEYS: Record<PluginSkillSetupState, string> = {
  install: 'commandPalette.pluginSkillSetup.install',
  enable: 'commandPalette.pluginSkillSetup.enable',
};

export function pluginSkillSetupStates(
  installed: InstalledGhost[],
  workingDir: string | null,
  disabled: ReadonlySet<string> = installed.length ? getWorkdirDisabledGhostIds(workingDir) : new Set(),
): ((typeof PLUGIN_SKILL_SETUPS)[number] & { state: PluginSkillSetupState })[] {
  const usable = installed.filter((g) => g.enabled && !disabled.has(installedGhostStoragePart(g)));
  return PLUGIN_SKILL_SETUPS.flatMap((setup) => {
    const ghost = installed.find((g) => installedGhostStoragePart(g) === setup.ghostId);
    if (ghost && usable.includes(ghost)) return [];
    return [{ ...setup, state: ghost ? 'enable' : 'install' } as const];
  });
}

export function prependSlashSkill(
  doc: JSONContent | null | undefined,
  skillName: string,
): JSONContent {
  const token = `/${skillName} `;
  if (!doc || !tiptapDocHasContent(doc)) return plainTextToTiptapDoc(token);
  const blocks = doc.content ?? [];
  const [first, ...rest] = blocks;
  if (first?.type === 'paragraph') {
    const inline = first.content ?? [];
    const lead = inline[0];
    if (
      lead?.type === 'text' &&
      leadingSlashInvocation(lead.text ?? '')?.name.toLowerCase() === skillName.toLowerCase()
    )
      return doc;
    return { ...doc, content: [{ ...first, content: [{ type: 'text', text: token }, ...inline] }, ...rest] };
  }
  return { ...doc, content: [{ type: 'paragraph', content: [{ type: 'text', text: token }] }, ...blocks] };
}

export function fillSlashSkillIntoDraft(draftKey: string, skillName: string): void {
  const existing = getComposerDraft(draftKey);
  saveComposerDraft(draftKey, {
    ...existing,
    text: prependSlashSkill(existing?.text, skillName),
    attachments: existing?.attachments ?? [],
  });
}

export function usePluginSkillSetup(params: {
  enabled: boolean;
  projectPluginPolicy?: boolean;
  ownerId: string | null;
  workingDir: string | null;
  targetKey: string;
  draftKey: string;
  canFill?: () => boolean;
}): { entries: readonly PluginSkillSetupPaletteEntry[]; onSelect: (skillName: string) => void } | undefined {
  const { enabled, ownerId, workingDir, targetKey, draftKey, canFill, projectPluginPolicy = true } = params;
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const installed = useInstalledGhosts(enabled);
  const active = enabled && !!ownerId;
  const disabled = useWorkdirDisabledGhostIds(workingDir, installed, active, projectPluginPolicy);
  const entries = useMemo(
    () =>
      active && disabled !== null
        ? pluginSkillSetupStates(installed, workingDir, disabled).map(
            ({ skillName, descriptionKeys, state }) => ({
              skillName,
              description: t(descriptionKeys[state]),
              meta: t(SETUP_META_KEYS[state]),
              replacesInstalled: state === 'enable',
            }),
          )
        : [],
    [active, disabled, installed, t, workingDir],
  );

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const current = useRef({ ownerId, targetKey });
  current.current = { ownerId, targetKey };
  const flight = useRef(false);
  const { run: runPluginInPlace } = usePluginInPlace();
  const returnTo = `${location.pathname}${location.search}`;

  const onSelect = useCallback(
    async (skillName: string) => {
      const setup = PLUGIN_SKILL_SETUPS.find((x) => x.skillName === skillName);
      if (!active || !ownerId || !setup || flight.current) return;
      flight.current = true;
      const stillCurrent = () =>
        mounted.current &&
        current.current.ownerId === ownerId &&
        current.current.targetKey === targetKey &&
        readPluginRecommendationSnapshot().ownerId === ownerId;
      try {
        if (!stillCurrent()) return;
        const ghosts = window.electronAPI.ghosts.listSync().ghosts;
        const ghost = ghosts.find((g) => installedGhostStoragePart(g) === setup.ghostId);
        if ((!projectPluginPolicy || !workingDir || !window.electronAPI.ghosts.projectPrefs)
          && pluginSkillSetupStates(ghosts, workingDir).every((x) => x.skillName !== skillName)) {
          if (canFill?.() !== false) fillSlashSkillIntoDraft(draftKey, skillName);
          return;
        }
        const request: PluginSuggestionRequest = {
          suggestion: {
            id: `plugin-skill:${setup.ghostId}:${skillName}`,
            category: 'development',
            label: `/${skillName}`,
            prompt: `/${skillName} `,
            pluginId: setup.ghostId,
            needsInstall: !ghost,
            ownerId,
          },
          ownerId,
          targetKey,
          workingDir,
          returnTo,
          skillName,
        };
        await runPluginInPlace(
          {
            ghostId: setup.ghostId,
            installSource: 'composer_skill_setup',
            projectPluginPolicy,
            ...(ghost ? { namespace: installedGhostLogicalIdentity(ghost).namespace } : {}),
            workingDir,
          },
          {
            isCurrent: stillCurrent,
            onReady: () => {
              if (canFill?.() !== false) fillSlashSkillIntoDraft(draftKey, skillName);
            },
            onPage: (route) => {
              const nonce = startPendingPluginSuggestion(request);
              navigate(`${route}${route.includes('?') ? '&' : '?'}recommendation=${encodeURIComponent(nonce)}`);
            },
          },
        );
      } catch {
        if (mounted.current) toast.error(t('newChat.pluginSuggestions.unavailable'));
      } finally {
        flight.current = false;
      }
    },
    [active, canFill, draftKey, navigate, ownerId, projectPluginPolicy, runPluginInPlace, returnTo, t, targetKey, workingDir],
  );

  useEffect(() => {
    const nonce = (location.state as { pluginSuggestionNonce?: unknown } | null)
      ?.pluginSuggestionNonce;
    if (typeof nonce !== 'string') return;
    const pending = getPendingPluginSuggestion();
    if (!pending?.skillName || pending.nonce !== nonce || pending.targetKey !== targetKey) return;
    const request = takePendingPluginSuggestion(nonce, ownerId, targetKey);
    if (!request?.skillName || !active || canFill?.() === false) return;
    fillSlashSkillIntoDraft(draftKey, request.skillName);
  }, [active, canFill, draftKey, location.state, ownerId, targetKey]);

  return useMemo(
    () =>
      entries.length > 0
        ? { entries, onSelect: (skillName: string) => void onSelect(skillName) }
        : undefined,
    [entries, onSelect],
  );
}
