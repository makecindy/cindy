import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { SlidersHorizontal } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SearchInput } from '@/components/ui/search-input';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { extractIpcError } from '@/utils/ipcError';
import { toast } from '@/lib/toast';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { installedGhostStoragePart } from '../../../../shared/pluginIdentity';
import type { ProjectSkillList, ProjectSkillRow } from '../../../../main/skillhub/projectCapabilitiesCore';

type Row = ProjectSkillRow & { plugin: boolean };
type Snapshot = { requestedAt: number; directory: string; owner: ReturnType<typeof getDataOwnerGeneration>; skills: ProjectSkillList;
  plugins: { contextId: string; disabled: string[] } };

async function readCapabilities(directory: string, view: string, owner: Snapshot['owner']): Promise<Snapshot> {
  const requestedAt = Date.now();
  const [skills, plugins] = await Promise.all([
    window.electronAPI.skillhub.projectSkills({ directory, view }),
    window.electronAPI.ghosts.projectPrefs({ directory, view }),
  ]);
  return { directory, owner, requestedAt, skills, plugins };
}

export function ProjectCapabilities({ directory, manage }: { directory: string; manage?: () => void }) {
  const { t } = useTranslation();
  const label = (key: string) => t('projectCapabilities.' + key);
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const ghosts = useInstalledGhosts();
  const [view] = useState(() => crypto.randomUUID());
  const [data, setData] = useState<Snapshot>();
  const [failed, setFailed] = useState('');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [revision, refresh] = useState(0);
  const generation = useRef(0);
  useEffect(() => {
    const { skillhub, ghosts: api } = window.electronAPI;
    const token = ++generation.current;
    let serial = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const request = ++serial;
      const current = () => request === serial && generation.current === token && isDataOwnerGenerationCurrent(owner);
      try {
        const next = await readCapabilities(directory, view, owner);
        if (current()) {
          setData(next);
          setFailed('');
        }
      } catch (error) {
        if (current()) {
          setData(undefined);
          setFailed(extractIpcError(error)?.code === 'PRECONDITION_FAILED' ? 'selectMain' : 'unavailable');
        }
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void load(), 80);
    };
    setFailed('');
    void load();
    const off = skillhub?.onLocalStateChanged?.(schedule);
    const offPlugins = api?.onWorkdirPrefsChanged?.(schedule);
    const offInstall = api?.onChanged?.(schedule);
    return () => {
      generation.current++;
      clearTimeout(timer);
      off?.();
      offPlugins?.();
      offInstall?.();
    };
  }, [directory, owner, view, revision]);

  const current = data?.directory === directory && data.owner === owner ? data : undefined;
  const rows: Row[] = [
    ...current?.skills.skills.map(skill => ({ ...skill, plugin: false })) ?? [],
    ...ghosts.filter(ghost => !ghost.retirement).map(ghost => {
      const id = installedGhostStoragePart(ghost);
      return { id, name: ghost.manifest.name, description: ghost.manifest.description ?? '', source: ghost.manifest.author ?? '',
        plugin: true, globallyDisabled: !ghost.enabled, disabled: current?.plugins.disabled.includes(id) ?? false, exclusive: false };
    }),
  ];
  const groups = [
    rows.filter(row => row.disabled && !row.exclusive),
    rows.filter(row => row.exclusive),
    rows.filter(row => !row.exclusive && !row.disabled),
  ];
  const customized = Boolean(current && (groups[0].length || groups[1].length));
  const summary = !current ? label(failed ? 'unavailable' : 'loading')
    : customized
      ? t('projectCapabilities.summary', { skills: groups[0].filter(r => !r.plugin).length,
          plugins: groups[0].filter(r => r.plugin).length, exclusive: groups[1].length })
      : label('follow');
  const save = async (row: Row) => {
    if (!current || busy || row.globallyDisabled || !isDataOwnerGenerationCurrent(owner)) return;
    setBusy(true);
    try {
      const token = generation.current;
      const policy = Date.now() - current.requestedAt >= 270_000
        ? await readCapabilities(directory, view, owner) : current;
      if (generation.current !== token || !isDataOwnerGenerationCurrent(owner)) return;
      const contextId = row.plugin ? policy.plugins.contextId : policy.skills.contextId;
      const input = { contextId, id: row.id, disabled: !row.disabled };
      if (row.plugin) await window.electronAPI.ghosts.setProjectPrefs(input);
      else await window.electronAPI.skillhub.setProjectSkill(input);
    } catch (error) {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(label(
        extractIpcError(error)?.code === 'PERMISSION_DENIED' ? 'selectMain' : 'saveFailed'));
    } finally {
      setBusy(false);
      refresh(n => n + 1);
    }
  };
  const renderRow = (row: Row) => {
    const state = row.globallyDisabled ? 'globalOff' : row.disabled ? 'off' : row.exclusive ? 'on' : 'follow';
    const title = row.plugin ? 'plugins' : 'skills';
    return (
      <div key={title + row.id} className="flex items-center gap-3 py-2">
        <div className="min-w-0 flex-1 break-words text-13 text-[var(--text-primary)]">
          <div>{row.name}</div>
          <div className="text-12 text-[var(--text-secondary)]">
            {[manage && label(title), row.exclusive && label('exclusive'), row.source === 'builtin' ? label('builtin') : row.plugin ? row.source :
                row.source === 'claude-code' ? 'Claude Code' : row.source === 'codex' ? 'Codex' : 'Pi',
              row.globallyDisabled && row.disabled && label('off'), label(state)].filter(Boolean).join(' · ')}
          </div>
          {row.description && <p className="line-clamp-2 text-12 text-[var(--text-tertiary)]">{row.description}</p>}
        </div>
        {!manage && <Switch aria-label={row.name} checked={!row.disabled && !row.globallyDisabled}
          disabled={busy || row.globallyDisabled} onCheckedChange={() => void save(row)} />}
      </div>
    );
  };
  const status = !current && <div role="status" className="text-12 text-[var(--text-secondary)]">
    {failed ? label(failed) : summary}
    {failed && <Button variant="secondary" tone="quiet" onClick={() => refresh(n => n + 1)}>{label('retry')}</Button>}
  </div>;
  if (manage) return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" title={summary} aria-label={[label('title'), summary].join(' · ')} className="flex min-w-0 max-w-72 items-center gap-1 truncate rounded-md px-2 py-1 text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-chip)]">
          <SlidersHorizontal size={14} className="shrink-0" /><span className="truncate">{customized ? summary : [label('title'), summary].join(' · ')}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent className="max-h-[60vh] w-80 max-w-[90vw] overflow-y-auto p-3">
        <div className="text-14 font-medium">{label('title')}</div>
        {status}
        {current && groups.map((items, index) => items.length > 0 &&
          <details key={index} open={index !== 2} className="mt-2 text-13">
            <summary className="cursor-pointer">{label(['off','exclusive','follow'][index])} ({items.length})</summary>
            {items.map(renderRow)}
          </details>)}
        <Button variant="secondary" className="mt-3 w-full" onClick={() => { setOpen(false); manage(); }}>{label('manage')}</Button>
      </PopoverContent>
    </Popover>
  );
  return (
    <section className="space-y-2 border-t border-[var(--border-default)] pt-5">
      <h3 className="text-14 font-medium text-[var(--text-primary)]">{label('title')}</h3>
      <p className="text-12 text-[var(--text-secondary)]">{label('hint')}</p>
      {status}
      {current && <>
        <SearchInput value={query} placeholder={label('search')} onChange={setQuery} onClear={() => setQuery('')} />
        <div className="max-h-96 overflow-y-auto">
          {[false,true].map(plugin => {
            const matches = rows.filter(row => row.plugin === plugin && (row.name + ' ' + row.description).toLowerCase().includes(query.trim().toLowerCase()));
            return <div key={String(plugin)} className="py-1">
              <h4 className="text-12 font-medium">{label(plugin ? 'plugins' : 'skills')} ({matches.length})</h4>
              {matches.map(renderRow)}
            </div>;
          })}
        </div>
      </>}
    </section>
  );
}
