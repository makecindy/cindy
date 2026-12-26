import type { GhostControlPointCandidate } from '../../../shared/ghost';
import type { CompanionPayloadScope } from '../../../shared/pluginRuntime';
import { builtinToolSetting } from '@/components/settings/BuiltinToolsSection.settings-search';
import { imBotSettings } from '@/components/settings/ImBotSection.settings-search';
import { remoteControlSettings } from '@/components/settings/RemoteControlSection.settings-search';
import { computerUseSettings } from '@/components/settings/ComputerUseSection.settings-search';
import { settingPath } from '@/components/settings/settingsSearchTypes';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { Collapse } from '@/components/ui/collapse';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { useBotTranslation } from './botPronounContext';
import type { BotCapabilities, BotProfile } from './botStore';
import type {
  BotCapabilityCatalog as Catalog,
  BotCapabilityEntry as Entry,
  BotCapabilityKind as Kind,
} from './botSettingsTarget';
import { BotSkillPage, type BotSkillPageView } from './BotSkillPage';
import { useBotSettingsTarget } from './useBotSettingsTarget';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

const kinds: Kind[] = ['toolset', 'mcp', 'skill'];
const FOLD = 4;

type Row = Entry & { checked: boolean; disabled: boolean };

function toolSetting({ id, tool }: Entry) {
  if (id === 'browser') return computerUseSettings.browserTitle;
  if (id === 'computer') return computerUseSettings.directControlTitle;
  if (id === 'android') return computerUseSettings.androidTitle;
  if (tool?.enabled) {
    if (id === 'ssh') return remoteControlSettings.ssh;
    if (id === 'slack') return imBotSettings.cindySlack;
    if (id === 'feishu_bot') return imBotSettings.feishu;
    if (id === 'wechat') return imBotSettings.wechat;
  }
  return builtinToolSetting(id);
}

function folded(rows: Row[], open: boolean, searching: boolean) {
  const rank = (row: Row) => (!row.available ? 2 : row.checked ? 0 : 1);
  const ordered = [...rows].sort((a, b) => rank(a) - rank(b));
  if (searching || ordered.length <= FOLD + 1) return { shown: ordered, hidden: [] as Row[] };
  return { shown: ordered.slice(0, FOLD), hidden: ordered.slice(FOLD) };
}

export function BotCapabilitySettings({
  bot,
  capabilities,
  skills,
  onChange,
  onInputHandoffChange,
  showCompanionPayloadPlugins,
  expanded,
  onConfigure,
  backRef,
  leaveRef,
}: {
  expanded?: boolean;
  showCompanionPayloadPlugins?: boolean;
  onConfigure?: (kind: Kind, path?: string, workingDir?: string | null) => void;
  bot: BotProfile;
  capabilities: BotCapabilities;
  skills: string[];
  onChange: (kind: Kind, values: string[]) => void;
  onInputHandoffChange?: (allowed: boolean) => void;
  backRef?: MutableRefObject<(() => Promise<boolean>) | null>;
  leaveRef?: MutableRefObject<(() => Promise<boolean>) | null>;
}) {
  const { t } = useBotTranslation();
  const { confirm } = useConfirmDialog();
  const editorDirtyRef = useRef<(() => boolean) | null>(null);
  const [catalog, setCatalog] = useState<{ key: string; owner?: ReturnType<typeof getDataOwnerGeneration>; entries: Catalog }>({
    key: '',
    entries: {},
  });
  const [personalPending, setPersonalPending] = useState(false);
  const personalRequestRef = useRef(0);
  const [localOpen, setOpen] = useState(false);
  const open = expanded ?? localOpen;
  const [revision, setRevision] = useState(0);
  const [retryCount, setRetryCount] = useState(0);
  const requestRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [query, setQuery] = useState('');
  const [unfolded, setUnfolded] = useState<Record<string, boolean>>({});
  const [view, setView] = useState<BotSkillPageView | null>(null);
  const [pendingSkill, setPendingSkill] = useState<string | null>(null);
  const selected = { skill: skills, mcp: capabilities.mcpServers, toolset: capabilities.toolsets };
  const target = useBotSettingsTarget();
  const { modelChain: defaultChain } = target.useModelDefaults();
  const modelChain = capabilities.modelChainOverride === null ? defaultChain : capabilities.modelChain;
  const modelChainKey = JSON.stringify(modelChain);
  const catalogKey = JSON.stringify([
    bot.id,
    bot.canonicalSessionId,
    modelChainKey,
    revision,
    open,
  ]);
  const entries = catalog.key === catalogKey ? catalog.entries : {};
  const refresh = useCallback(() => {
    requestRef.current += 1;
    setRevision((value) => value + 1);
  }, []);

  const confirmDiscard = useCallback(async () => !editorDirtyRef.current?.() || confirm({
    title: t('bots.capabilities.learned.unsavedTitle'),
    description: t('bots.capabilities.learned.unsavedDescription'),
    confirmText: t('bots.capabilities.learned.discard'),
    cancelText: t('bots.capabilities.learned.continueEditing'),
  }), [confirm, t]);
  const editing = view?.type === 'learned' && view.editing === true;
  useEffect(() => {
    if (!backRef) return;
    backRef.current = async () => {
      if (!view) return false;
      if (editing && !(await confirmDiscard())) return true;
      setView(editing ? { ...view, editing: false } : null);
      return true;
    };
    return () => {
      backRef.current = null;
    };
  }, [backRef, view, editing, confirmDiscard]);
  useEffect(() => {
    if (!leaveRef || !editing) return;
    leaveRef.current = confirmDiscard;
    return () => {
      leaveRef.current = null;
    };
  }, [leaveRef, editing, confirmDiscard]);

  useEffect(() => {
    if (!open) return;
    return target.capabilities.watch(bot, refresh);
  }, [open, bot.canonicalSessionId, refresh, target]);

  useEffect(() => {
    if (!open) return;
    const request = ++requestRef.current;
    const owner = getDataOwnerGeneration();
    const isCurrent = () => requestRef.current === request && isDataOwnerGenerationCurrent(owner);
    setBusy(true);
    setError(false);
    setPersonalPending(false);
    const load = async () => {
      try {
        const next = await target.capabilities.load(bot, JSON.parse(modelChainKey), isCurrent);
        if (!isCurrent()) return;
        setCatalog({ key: catalogKey, owner, entries: next });
        setError(kinds.some((kind) => !next[kind] || next.unconfirmed?.[kind] === true));
      } catch {
        if (isCurrent()) setError(true);
      } finally {
        if (isCurrent()) setBusy(false);
      }
    };
    void load();
    return () => {
      requestRef.current += 1;
    };
  }, [open, catalogKey, bot.id, bot.canonicalSessionId, modelChainKey, target, retryCount]);

  const retryPersonal = async () => {
    const { owner } = catalog;
    if (!target.capabilities.loadPersonal || !owner || !isDataOwnerGenerationCurrent(owner)) return;
    const reload = requestRef.current;
    const request = ++personalRequestRef.current;
    const isCurrent = () => requestRef.current === reload && personalRequestRef.current === request
      && isDataOwnerGenerationCurrent(owner);
    setPersonalPending(true);
    try {
      const retriedPersonal = await target.capabilities.loadPersonal(bot.id);
      if (!isCurrent()) return;
      setCatalog((current) => current.key !== catalogKey ? current
        : { ...current, entries: { ...current.entries, personalFailed: false, retriedPersonal } });
    } catch {
    } finally {
      if (isCurrent()) setPersonalPending(false);
    }
  };

  const setLearnedEnabled = async (slug: string, enabled: boolean) => {
    if (!target.skills || pendingSkill) return;
    setPendingSkill(slug);
    try {
      await target.skills.setEnabled(bot.id, slug, enabled);
      refresh();
    } catch {
      toast.error(t('bots.capabilities.learned.saveFailed'));
    } finally {
      setPendingSkill(null);
    }
  };

  if (view) {
    return (
      <BotSkillPage
        bot={bot}
        view={view}
        onView={setView}
        onLearnedChanged={refresh}
        editorDirtyRef={editorDirtyRef}
      />
    );
  }

  const needle = query.trim().toLocaleLowerCase();
  const matches = (...parts: (string | undefined)[]) => !needle || parts.join(' ').toLocaleLowerCase().includes(needle);
  const rowsOf = (kind: Kind, personal: boolean) => {
    const rows: Entry[] = ((personal ? entries.retriedPersonal : undefined) ?? entries[kind] ?? [])
      .filter((item) => Boolean(item.personal) === personal)
      .map((item) => kind === 'toolset' ? {
        ...item,
        name: t(`settings.builtinTools.plugins.${item.id}.name`, { defaultValue: item.name }),
        description: t(`settings.builtinTools.plugins.${item.id}.description`, { defaultValue: item.description ?? '' }),
      } : item);
    if (!personal) for (const id of selected[kind])
      if (!rows.some((item) => item.id === id)) rows.push({
        id,
        name: kind === 'mcp' ? capabilities.mcpServerNames?.[id] || id
          : kind === 'toolset' ? t(`settings.builtinTools.plugins.${id}.name`, { defaultValue: id }) : id,
        available: false,
        missing: true,
      });
    const mode = kind === 'mcp' ? capabilities.mcpMode : kind === 'toolset' ? capabilities.toolsetMode : 'allowlist';
    const canEdit = mode !== 'inherit' || (entries[kind] !== undefined && !entries.unconfirmed?.[kind]);
    const selectedIds = mode === 'inherit'
      ? [...new Set([...selected[kind], ...rows.filter((item) => item.available).map((item) => item.id)])]
      : selected[kind];
    const shown: Row[] = rows
      .filter((item) => matches(item.id, item.name, item.description))
      .map((item) => {
        const checked = personal || item.cindyOfficial ? item.available : selectedIds.includes(item.id);
        return {
          ...item,
          checked,
          disabled: item.cindyOfficial ? true : personal ? !target.skills || pendingSkill !== null : !canEdit || (!item.available && !checked),
        };
      });
    return { mode, canEdit, selectedIds, total: rows.length, rows: shown };
  };
  const toggleShared = (kind: Kind, id: string, on: boolean) => {
    const { canEdit, selectedIds } = rowsOf(kind, false);
    if (canEdit) onChange(kind, on ? [...selectedIds, id] : selectedIds.filter((value) => value !== id));
  };

  const groups: ReactNode[] = [];

  const projectMode = capabilities.projectMode === true;
  const mcpFailed = error && target.kind === 'local' && catalog.key === catalogKey && !entries.mcp;
  const retryButton = (
    <Button variant="secondary" size="md" tone="danger" compact type="button"
      onClick={mcpFailed ? () => setRetryCount(count => count + 1) : refresh}>
      {t('bots.retry')}
    </Button>
  );
  const mcpError = mcpFailed && (
    <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
      <span role="alert" className="text-12 text-[var(--text-secondary)]">{t('bots.capabilities.mcpLoadFailed')}</span>
      {retryButton}
    </div>
  );
  if (!projectMode && matches(t('bots.capabilities.core.name'), t('bots.capabilities.core.hint'), 'teammate-guide')) {
    groups.push(
      <Group key="core" title={t('bots.capabilities.core.group')}>
        <ListRow
          title={t('bots.capabilities.core.name')}
          hint={t('bots.capabilities.core.hint')}
          onOpen={() => setView({ type: 'core' })}
          trailing={<span className="text-12 text-[var(--text-tertiary)]">{t('bots.capabilities.alwaysOn')}</span>}
        />
      </Group>,
    );
  }

  const learned = rowsOf('skill', true);
  if (entries.personalFailed) {
    groups.push(
      <Group key="learned" title={t('bots.capabilities.learned.group')}>
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <span role="alert" className="text-12 text-[var(--text-secondary)]">{t('bots.capabilities.learned.loadFailed')}</span>
          <Button variant="secondary" size="md" tone="danger" compact type="button"
            disabled={busy || personalPending} onClick={() => void retryPersonal()}>
            {t('bots.retry')}
          </Button>
        </div>
      </Group>,
    );
  } else if ((entries.skill || entries.retriedPersonal) && (learned.rows.length || !needle)) {
    const fold = folded(learned.rows, Boolean(unfolded.learned), Boolean(needle));
    const row = (item: Row) => {
      const slug = item.id.replace(/^personal:/, '');
      return (
        <ListRow key={item.id} title={item.name} hint={item.description} dim={!item.checked}
          onOpen={target.skills ? () => setView({ type: 'learned', slug }) : undefined}
          control={<Switch aria-label={item.name} checked={item.checked} disabled={item.disabled}
            onCheckedChange={(value) => void setLearnedEnabled(slug, value === true)} />} />
      );
    };
    groups.push(
      <Group key="learned" title={t('bots.capabilities.learned.group')} meta={String(learned.total)}>
        {fold.shown.map(row)}
        <Fold hidden={fold.hidden.map(row)} count={fold.hidden.length} open={Boolean(unfolded.learned)}
          onToggle={() => setUnfolded((value) => ({ ...value, learned: !value.learned }))} />
        {learned.total === 0 && (
          <p className="px-4 py-3 text-12 leading-5 text-[var(--text-secondary)]">{t('bots.capabilities.learned.empty')}</p>
        )}
      </Group>,
    );
  }

  if (projectMode && mcpFailed)
    groups.push(<Group key="mcp-error" title={t('bots.capabilities.mcp')}>{mcpError}</Group>);

  for (const kind of projectMode ? [] : ['skill', 'toolset', 'mcp'] as const) {
    const data = rowsOf(kind, false);
    const unconfirmed = entries[kind] === undefined || entries.unconfirmed?.[kind] === true;
    if (!data.rows.length && (needle || unconfirmed) && !(kind === 'mcp' && mcpFailed)) continue;
    const key = `shared-${kind}`;
    const fold = folded(data.rows, Boolean(unfolded[key]), Boolean(needle));
    const checkedCount = data.rows.filter((item) => item.checked).length;
    const meta = unconfirmed ? undefined : data.mode === 'inherit'
      ? t('bots.capabilities.followMeta', { count: data.rows.filter((item) => item.available).length })
      : t('bots.capabilities.selectedMeta', { count: checkedCount, total: data.total });
    const row = (item: Row) => (
      <ListRow key={item.id} title={item.name} hint={item.description} dim={!item.available}
        note={item.cindyOfficial ? t('bots.capabilities.officialInherited') : item.available || unconfirmed ? undefined : (
          <>
            {t(item.missing ? 'bots.capabilities.notOnThisComputer' : kind === 'toolset' ? 'bots.capabilities.notTurnedOn' : 'bots.capabilities.unavailableHint')}
            {kind === 'toolset' && !item.missing && onConfigure ? (
              <>
                {' · '}
                <button type="button" className={linkClass} onClick={() => onConfigure(kind, settingPath(toolSetting(item)), item.tool?.workingDir ?? null)}>
                  {t('bots.capabilities.turnOn')}
                </button>
              </>
            ) : null}
          </>
        )}
        control={<Switch aria-label={item.name} checked={item.checked} disabled={item.disabled}
          onCheckedChange={(value) => toggleShared(kind, item.id, value === true)} />} />
    );
    groups.push(
      <Group key={key} title={t(kind === 'skill' ? 'bots.capabilities.local.group' : `bots.capabilities.${kind}`)} meta={meta}
        action={onConfigure ? {
          label: t(kind === 'toolset' ? 'bots.capabilities.toolSettings' : 'bots.capabilities.manage'),
          onClick: () => onConfigure(kind),
        } : undefined}>
        {kind === 'mcp' && mcpError}
        {fold.shown.map(row)}
        <Fold hidden={fold.hidden.map(row)} count={fold.hidden.length} open={Boolean(unfolded[key])}
          onToggle={() => setUnfolded((value) => ({ ...value, [key]: !value[key] }))} />
        {!busy && !error && data.total === 0 && (
          <p className="px-4 py-3 text-12 leading-5 text-[var(--text-secondary)]">{t(`bots.capabilities.empty_${kind}`)}</p>
        )}
      </Group>,
    );
  }

  if (onInputHandoffChange && matches(t('bots.capabilities.inputHandoff.title'), t('bots.capabilities.inputHandoff.description'))) {
    groups.push(
      <Group key="permissions" title={t('bots.capabilities.permissions')}>
        <ListRow title={t('bots.capabilities.inputHandoff.title')} hint={t('bots.capabilities.inputHandoff.description')} wrapHint
          control={<Switch aria-label={t('bots.capabilities.inputHandoff.title')} checked={capabilities.inputHandoff !== false}
            onCheckedChange={(value) => onInputHandoffChange(value === true)} />} />
      </Group>,
    );
  }

  const showPayloadPlugins = open && showCompanionPayloadPlugins
    && typeof window.electronAPI.ghosts?.companionPayloadPlugins === 'function';

  return (
    <details
      data-testid="bot-capability-editor"
      open={open}
      className={cn('group', expanded === undefined && 'border-t border-[var(--border-default)] pt-3')}
      onToggle={(event) => {
        if (expanded === undefined) setOpen(event.currentTarget.open);
      }}
    >
      <summary
        hidden={expanded !== undefined}
        className={cn(
          'flex min-h-9 cursor-pointer list-none items-center justify-between gap-3 rounded-full px-3 py-2 text-13 text-[var(--text-secondary)] outline-none hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] [&::-webkit-details-marker]:hidden',
          expanded !== undefined && 'hidden',
        )}
      >
        {t('bots.capabilities.title')}
        <ChevronDown size={15} aria-hidden className="shrink-0 group-open:rotate-180" />
      </summary>
      <div className={cn('flex flex-col gap-5', expanded === undefined ? 'px-3 pt-4' : 'pt-1')}>
        <div className="flex flex-col gap-3">
          <p className="text-12 leading-5 text-[var(--text-secondary)]">
            {projectMode ? t('bots.capabilities.projectIntro') : t('bots.capabilities.intro')}
          </p>
          <SearchInput
            ariaLabel={t('bots.capabilities.search')}
            placeholder={t('bots.capabilities.search')}
            value={query}
            onChange={setQuery}
          />
          {busy ? <p className="text-12 text-[var(--text-secondary)]">{t('bots.capabilities.loading')}</p> : null}
          {error && !mcpFailed && retryButton}
        </div>
        {groups}
        {showPayloadPlugins ? (
          <CompanionPayloadPlugins key={bot.id} botId={bot.id} needle={needle} onlyGroup={groups.length === 0} />
        ) : needle && groups.length === 0 ? (
          <p className="py-12 text-center text-13 text-[var(--text-secondary)]">{t('bots.capabilities.empty')}</p>
        ) : null}
      </div>
    </details>
  );
}

const linkClass =
  'rounded-[4px] text-12 font-medium text-[var(--text-secondary)] outline-none hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

function CompanionPayloadPlugins({ botId, needle, onlyGroup }: { botId: string; needle: string; onlyGroup: boolean }) {
  const { t } = useBotTranslation();
  const [candidates, setCandidates] = useState<GhostControlPointCandidate[] | null>(null);
  const [selected, setSelected] = useState<Record<CompanionPayloadScope, string[]>>({ main: [], delegations: [] });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const api = window.electronAPI.ghosts;
  useEffect(() => {
    let mounted = true;
    const owner = getDataOwnerGeneration();
    const current = () => mounted && isDataOwnerGenerationCurrent(owner);
    void Promise.all([
      api.listControlPointCandidates('will-model-request'),
      api.companionPayloadPlugins(botId),
      api.companionPayloadPlugins(botId, undefined, undefined, 'delegations'),
    ]).then(([plugins, main, delegations]) => {
        if (!current()) return;
        setCandidates(plugins);
        setSelected({ main, delegations });
      }, () => { if (current()) setFailed(true); });
    return () => { mounted = false; };
  }, [api, botId]);

  const update = async (scope: CompanionPayloadScope, id: string, enabled: boolean) => {
    const owner = getDataOwnerGeneration();
    setBusy(true);
    setFailed(false);
    try {
      const granted = await api.companionPayloadPlugins(botId, id, enabled, scope);
      if (isDataOwnerGenerationCurrent(owner)) setSelected(current => ({ ...current, [scope]: granted }));
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) setFailed(true);
    } finally {
      if (isDataOwnerGenerationCurrent(owner)) setBusy(false);
    }
  };
  const available = candidates ?? [];
  const sections = (['main', 'delegations'] as const).map(scope => {
    const title = t(scope === 'main' ? 'runtimePlugins.companionPayloadTitle' : 'runtimePlugins.companionDelegationPayloadTitle');
    const description = t(scope === 'main' ? 'runtimePlugins.companionPayloadDescription' : 'runtimePlugins.companionDelegationPayloadDescription');
    const groupMatches = `${title} ${description}`.toLocaleLowerCase().includes(needle);
    const grants = selected[scope];
    const rows = [
      ...available.map(plugin => ({
        id: plugin.pluginId, name: plugin.name, checked: grants.includes(plugin.pluginId), available: true, disabled: false,
      })),
      ...grants.filter(id => !available.some(plugin => plugin.pluginId === id))
        .map(id => ({ id, name: id, checked: true, available: false, disabled: false })),
    ].filter(plugin => groupMatches || plugin.name.toLocaleLowerCase().includes(needle));
    return { scope, title, description, rows };
  }).filter(section => section.rows.length > 0);
  return <>
    {sections.map(({ scope, ...section }) => <CompanionPayloadPluginGroup key={scope} {...section}
      searching={!!needle} busy={busy} update={(id, enabled) => void update(scope, id, enabled)} />)}
    {failed && <p role="alert" className="px-4 py-3 text-12 text-[var(--text-secondary)]">{t('runtimePlugins.failed')}</p>}
    {!failed && candidates && needle && onlyGroup && !sections.length &&
      <p className="py-12 text-center text-13 text-[var(--text-secondary)]">{t('bots.capabilities.empty')}</p>}
  </>;
}

function CompanionPayloadPluginGroup({ title, description, rows, searching, busy, update }: {
  title: string; description: string; rows: Row[]; searching: boolean; busy: boolean;
  update(id: string, enabled: boolean): void;
}) {
  const [open, setOpen] = useState(false);
  const { shown, hidden } = folded(rows, open, searching);
  const row = (plugin: Row) => (
    <ListRow key={plugin.id} title={plugin.name} control={
      <Switch aria-label={plugin.name} checked={plugin.checked} disabled={busy}
        onCheckedChange={enabled => update(plugin.id, enabled)} />
    } />
  );
  return (
    <Group title={title}>
      <p className="px-4 py-3 text-12 leading-[1.667] text-[var(--text-secondary)]">{description}</p>
      {shown.map(row)}
      <Fold hidden={hidden.map(row)} count={hidden.length} open={open} onToggle={() => setOpen(value => !value)} />
    </Group>
  );
}

function Group({ title, meta, action, children }: {
  title: string;
  meta?: string;
  action?: { label: string; onClick: () => void };
  children: ReactNode;
}) {
  return (
    <fieldset className="min-w-0">
      <div className="flex items-baseline justify-between gap-3 px-1 pb-2">
        <legend className="float-left flex min-w-0 items-baseline gap-1.5 text-12 font-medium leading-[1.33] text-[var(--text-secondary)]">
          {title}
          {meta ? <span className="font-normal tabular-nums text-[var(--text-tertiary)]">{meta}</span> : null}
        </legend>
        {action ? (
          <button type="button" className={cn(linkClass, 'shrink-0')} onClick={action.onClick}>{action.label}</button>
        ) : null}
      </div>
      <div className="clear-both overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
        <div className="divide-y divide-[var(--border-default)]">{children}</div>
      </div>
    </fieldset>
  );
}

function ListRow({ title, hint, note, control, trailing, onOpen, dim, wrapHint }: {
  title: string;
  hint?: string;
  note?: ReactNode;
  control?: ReactNode;
  trailing?: ReactNode;
  onOpen?: () => void;
  dim?: boolean;
  wrapHint?: boolean;
}) {
  const text = (
    <span className="min-w-0 flex-1">
      <span className={cn('block break-words text-13 font-medium leading-[1.45] [overflow-wrap:anywhere]',
        dim ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-primary)]')}>{title}</span>
      {hint ? (
        <span title={wrapHint ? undefined : hint} className={cn('mt-0.5 block text-12 leading-[1.5] text-[var(--text-secondary)] [overflow-wrap:anywhere]',
          !wrapHint && 'line-clamp-1')}>{hint}</span>
      ) : null}
      {note ? <span className="mt-0.5 block text-12 leading-[1.5] text-[var(--text-tertiary)]">{note}</span> : null}
    </span>
  );
  return (
    <div onClick={onOpen}
      className={cn('flex min-h-[52px] items-center gap-3 px-4 py-3 transition-colors duration-fast',
        onOpen && 'cursor-pointer hover:bg-[var(--surface-hover)]')}>
      {onOpen ? (
        <button type="button" onClick={(event) => { event.stopPropagation(); onOpen(); }}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
          {text}
          {trailing}
        </button>
      ) : (
        <>
          {text}
          {trailing}
        </>
      )}
      {control ? (
        <span className="flex shrink-0 items-center" onClick={(event) => event.stopPropagation()}>{control}</span>
      ) : null}
      {onOpen ? <ChevronRight size={14} aria-hidden className="-ml-1 shrink-0 text-[var(--text-tertiary)]" /> : null}
    </div>
  );
}

function Fold({ hidden, count, open, onToggle }: { hidden: ReactNode[]; count: number; open: boolean; onToggle: () => void }) {
  const { t } = useBotTranslation();
  if (!count && !open) return null;
  return (
    <div>
      <Collapse open={open}>
        <div className="divide-y divide-[var(--border-default)] border-b border-[var(--border-default)]">{hidden}</div>
      </Collapse>
      {count ? (
        <button type="button" onClick={onToggle} aria-expanded={open}
          className="flex w-full items-center gap-1 px-4 py-2.5 text-left text-12 font-medium text-[var(--text-secondary)] outline-none transition-colors duration-fast hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]">
          {open ? t('bots.capabilities.showLess') : t('bots.capabilities.showRest', { count })}
          <ChevronDown size={12} aria-hidden className={cn('transition-transform duration-fast', open && 'rotate-180')} />
        </button>
      ) : null}
    </div>
  );
}
