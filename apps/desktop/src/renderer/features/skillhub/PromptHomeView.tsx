import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { CatalogTargetControls, PluginManagementLayout, PluginManagementPage, PLUGIN_MANAGEMENT_CARD_GRID_CLASS, type CatalogTab } from '@/features/plugin/PluginManagementLayout';
import type { CatalogDeviceControl } from '@/features/plugin/useCatalogDevice';
import { getUserPrompt, setUserPrompt } from '@/lib/userPromptStore';
import { USER_PROMPT_MAX_LENGTH } from '@/lib/userPrompt.constants';
import { toast } from '@/lib/toast';
import { readLocalPrompts, saveLocalPrompts, promptStorageKey, type LocalPrompt } from './lib/localPrompts';

interface PromptHomeViewProps {
  active: boolean;
  onSelectCatalogTab: (tab: CatalogTab) => void;
  deviceControl?: CatalogDeviceControl;
}

export function PromptHomeView(props: PromptHomeViewProps) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  return <PromptCatalog key={JSON.stringify(owner)} {...props} owner={owner} />;
}

function PromptCatalog({ active, owner, onSelectCatalogTab, deviceControl }: PromptHomeViewProps & { owner: DataOwnerGeneration }) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [query, setQuery] = useState('');
  const [source, setSource] = useState<'local' | 'public'>('local');
  const [items, setItems] = useState<LocalPrompt[] | null>(null);
  const [draft, setDraft] = useState<LocalPrompt | null>(null);
  const [busy, setBusy] = useState(false);
  const current = useRef(false);
  const pending = useRef<AbortController | null>(null);
  const initialItems = useRef<LocalPrompt[] | null>(null);
  useEffect(() => {
    current.current = active;
    if (!active) return;
    const refresh = () => {
      try { setItems(readLocalPrompts(owner)); }
      catch { setItems(null); }
    };
    refresh();
    const onStorage = (event: StorageEvent) => { if (event.key === promptStorageKey(owner) || event.key === null) refresh(); };
    window.addEventListener('storage', onStorage);
    return () => {
      current.current = false;
      pending.current?.abort();
      window.removeEventListener('storage', onStorage);
    };
  }, [active, owner]);
  const valid = () => current.current && isDataOwnerGenerationCurrent(owner);
  const edit = (item: LocalPrompt) => { initialItems.current = items; setDraft({ ...item }); };
  const save = async () => {
    if (!valid() || !draft || !initialItems.current || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      const before = initialItems.current;
      const item = { ...draft, name: draft.name.trim() };
      const next = before.some(p => p.id === item.id) ? before.map(p => p.id === item.id ? item : p) : [...before, item];
      await saveLocalPrompts(owner, before, next, controller.signal);
      if (valid() && !controller.signal.aborted) { setItems(readLocalPrompts(owner)); setDraft(null); }
    } catch { if (!controller.signal.aborted) toast.error(t('hostSettings.saveFailed')); }
    finally { pending.current = null; setBusy(false); }
  };
  const act = async (item: LocalPrompt, remove: boolean) => {
    if (!items || !valid() || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    const previous = getUserPrompt();
    try {
      if (!await confirm({
        title: t(remove ? 'skillhub.home.promptsDeleteTitle' : 'skillhub.home.promptsApplyTitle'),
        description: t(remove ? 'skillhub.home.promptsDeleteDescription' : 'skillhub.home.promptsApplyDescription'),
        confirmText: t(remove ? 'settings.voiceInput.history.delete' : 'skillhub.home.promptsApply'),
        confirmVariant: remove ? 'destructive' : 'default',
        content: remove ? undefined : <div className="max-h-52 overflow-auto whitespace-pre-wrap break-words text-13">{item.content}</div>,
      }, controller.signal)) return;
      if (controller.signal.aborted || !valid()) return;
      if (!readLocalPrompts(owner).some(p => p.id === item.id && p.name === item.name && p.content === item.content)) throw new Error('Prompt changed');
      if (remove) {
        const next = items.filter(p => p.id !== item.id);
        await saveLocalPrompts(owner, items, next, controller.signal);
        if (valid() && !controller.signal.aborted) setItems(readLocalPrompts(owner));
      } else {
        if (getUserPrompt() !== previous || !setUserPrompt(item.content)) throw new Error('Settings changed or unavailable');
        toast.success(t('settings.personalization.toast.saved'));
      }
    } catch { if (!controller.signal.aborted) toast.error(t('hostSettings.saveFailed')); }
    finally { pending.current = null; setBusy(false); }
  };
  const visible = items?.filter(p => `${p.name}\n${p.content}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) ?? [];
  return (
    <PluginManagementLayout
      activeTab="prompts"
      embedded
      onSelectTab={onSelectCatalogTab}
      query={query}
      onQueryChange={setQuery}
      searchPlaceholder={t('skillhub.home.promptsSearch')}
      clearSearchLabel={t('commonUi.clearSearch')}
      headerActions={(
        <Button
          variant="secondary"
          size="lg"
          disabled={!items || !!draft || busy || source !== 'local'}
          onClick={() => edit({ id: crypto.randomUUID(), name: '', content: '' })}
          aria-label={t('skillhub.home.promptsNew')}
          className="plugin-management-action-trigger shrink-0"
        >
          <Plus size={14} aria-hidden="true" />
          <span className="plugin-management-action-label">{t('skillhub.home.promptsNew')}</span>
        </Button>
      )}
    >
      <main className="h-full overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable_both-edges]">
        <PluginManagementPage className="gap-5">
          <header className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 basis-72 pt-1">
              <h1 className="text-28 font-medium leading-tight text-[var(--text-primary)]">{t('skillhub.home.promptsTitle')}</h1>
              <p className="mt-2 max-w-2xl text-14 leading-[1.714] text-[var(--text-secondary)]">{t('skillhub.home.promptsDescription')}</p>
            </div>
            {deviceControl && <CatalogTargetControls computer={deviceControl} />}
          </header>
          <div className="flex min-w-0 items-center border-b border-[var(--border-default)]">
            <SegmentedControl
              className="skill-catalog-source-tabs min-w-0"
              role="radiogroup"
              aria-label={t('skillhub.home.promptsTitle')}
              height={40}
              optionHeight={40}
              optionClassName="px-1 text-13"
              value={source}
              onValueChange={setSource}
              options={[
                { value: 'local', label: t('skillhub.home.promptsLocal') },
                { value: 'public', label: t('skillhub.home.catalogFilter.public') },
              ]}
            />
          </div>
          {source === 'public' ? <p className="text-13 text-[var(--text-secondary)]">{t('skillhub.home.promptsPublicUnavailable')}</p> : items === null ? <p role="status">{t('hostSettings.loadFailed')}</p> : <>
            {draft && <section className="flex flex-col gap-3 rounded-xl border border-[var(--border-default)] p-4">
              <Input disabled={busy} value={draft.name} onChange={name => setDraft({ ...draft, name })} aria-label={t('skillhub.home.promptsName')} placeholder={t('skillhub.home.promptsName')} />
              <textarea disabled={busy} value={draft.content} onChange={event => setDraft({ ...draft, content: event.target.value })} aria-label={t('skillhub.home.promptsContent')} rows={8} className="w-full resize-y rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3 text-13" />
              <div className="flex items-center justify-between gap-2"><span className="text-12 tabular-nums">{draft.content.length} / {USER_PROMPT_MAX_LENGTH}</span><div className="flex gap-2"><Button variant="secondary" disabled={busy} onClick={() => setDraft(null)}>{t('settings.providers.button.cancel')}</Button><Button variant="cta" disabled={busy || !draft.name.trim() || !draft.content.trim() || draft.content.length > USER_PROMPT_MAX_LENGTH} onClick={() => void save()}>{t('settings.personalization.save')}</Button></div></div>
            </section>}
            {visible.length === 0 && !draft && <p className="text-13 text-[var(--text-secondary)]">{t(query.trim() ? 'ccAgent.workdirBrowse.searchPanel.noResults' : 'skillhub.home.promptsEmpty')}</p>}
            <div className={PLUGIN_MANAGEMENT_CARD_GRID_CLASS}>
              {visible.map(item => <article key={item.id} className="flex min-w-0 flex-col gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3">
                <h2 className="truncate text-14 font-medium">{item.name}</h2>
                <p className="line-clamp-3 whitespace-pre-wrap break-words text-13 text-[var(--text-secondary)]">{item.content}</p>
                <div className="mt-auto flex flex-wrap justify-end gap-2">
                  <Button variant="secondary" size="sm" disabled={!!draft || busy} onClick={() => edit(item)}>{t('settings.remote.button.edit')}</Button>
                  <Button variant="secondary" size="sm" disabled={!!draft || busy} onClick={() => void act(item, true)}>{t('settings.voiceInput.history.delete')}</Button>
                  <Button size="sm" disabled={!!draft || busy} onClick={() => void act(item, false)}>{t('skillhub.home.promptsApply')}</Button>
                </div>
              </article>)}
            </div>
          </>}
        </PluginManagementPage>
      </main>
    </PluginManagementLayout>
  );
}
