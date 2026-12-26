import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Trash2 } from 'lucide-react';
import { appearanceSettings } from './AppearanceSection.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
import { Select } from '@/components/ui/select';
import { createCoalescedRefresh } from '@/lib/coalescedRefresh';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SettingsBlock, SettingsCard } from '@/components/ui/settings-rows';
import { SELECTABLE_WALLPAPER_IDS } from '@/../shared/appearanceSettings';
import { isPlaylistBuiltin, type PlaylistAction, type WallpaperPlaylist } from '@/../shared/wallpaperPlaylist';

export function WallpaperPlaylistCard() {
  const { t } = useTranslation();
  const playlist = useSettingDefinition(appearanceSettings.playlist);
  const playlistOrder = useSettingDefinition(appearanceSettings.playlistOrder);
  const playlistTrigger = useSettingDefinition(appearanceSettings.playlistTrigger);
  const playlistMinutes = useSettingDefinition(appearanceSettings.playlistMinutes);
  const [state, setState] = useState<WallpaperPlaylist>();
  const [busy, setBusy] = useState(false);
  const [minutes, setMinutes] = useState<string | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [changeFailed, setChangeFailed] = useState(false);
  const revision = useRef(0);
  const bridge = window.electronAPI?.appearanceSettings;
  const label = (key: string) => t('settings.appearance.wallpaper.playlist.' + key);
  const title = (key: string) => t('settings.appearance.wallpaper.options.' + key);

  useEffect(() => {
    if (!bridge?.wallpaperPlaylist) return;
    const coalesce = createCoalescedRefresh<WallpaperPlaylist>();
    const refresh = () => {
      const request = ++revision.current;
      void coalesce(() => bridge.wallpaperPlaylist({ type: 'get' })).then(value => {
        if (request !== revision.current) return;
        setState(value);
        setReadFailed(false);
      }).catch(() => { if (request === revision.current) setReadFailed(true); });
    };
    const unsubscribe = bridge.onWallpaperPlaylistChanged(refresh);
    refresh();
    return () => { revision.current++; unsubscribe(); };
  }, [bridge]);

  const change = async (action: PlaylistAction) => {
    setBusy(true);
    setChangeFailed(false);
    const request = revision.current;
    try {
      const value = await bridge.wallpaperPlaylist(action);
      if (request === revision.current) {
        revision.current++;
        setState(value);
        setReadFailed(false);
      }
    } catch {
      setChangeFailed(true);
    } finally {
      setBusy(false);
    }
  };
  if (!bridge?.wallpaperPlaylist) return null;
  return <SettingsCard><SettingsBlock {...playlist.anchorProps} className="flex flex-col gap-3">
    <h4 className="text-13 font-medium">{playlist.title}</h4>
    <fieldset disabled={busy} className="flex flex-col gap-3 text-13">
      <div className="flex flex-wrap items-center gap-2">
        <Button {...playlist.controlProps} variant="secondary" size="sm" onClick={() => void change({ type: 'import' })}>{label('import')}</Button>
        <Select {...playlist.controlProps} label={label('add')} value="" size="compact" disabled={busy}
          options={SELECTABLE_WALLPAPER_IDS.filter(isPlaylistBuiltin).map(id => ({
            value: id, label: title(id), disabled: state?.entries.some(entry => entry.key === id),
          }))} onValueChange={id => { if (isPlaylistBuiltin(id)) void change({ type: 'add', id }); }} />
      </div>
      {!!state?.entries.length && <>
        <ul>{state.entries.map(({ key, name }) =>
          <li key={key} className="flex items-center gap-2">
            {key === state.current && <Check size={14} aria-label={label('current')} />}
            <span className="min-w-0 flex-1 truncate" title={name || title(key)}>{name || title(key)}</span>
            <Button {...playlist.controlProps} size="sm" variant="secondary" tone="quiet" aria-label={label('remove') + ' ' + (name || title(key))}
              onClick={() => void change({ type: 'remove', key })}><Trash2 size={14} /></Button>
          </li>)}</ul>
        <div className="flex flex-wrap items-center gap-2">
          <Button data-settings-search-action="Advance playback to the next playlist item" variant="secondary" size="sm" onClick={() => void change({ type: 'next' })}>{label('next')}</Button>
          {state.current && <Button data-settings-search-action="Stop current playback and restore the single wallpaper" variant="secondary" tone="quiet" size="sm" onClick={() => void change({ type: 'stop' })}>{label('stop')}</Button>}
          <Select {...playlistOrder.anchorProps} {...playlistOrder.controlProps} label={playlistOrder.title} value={state.order} size="compact" width="xs" disabled={busy}
            options={playlistOrder.options}
            onValueChange={value => { if (value === 'sequence' || value === 'random') void change({ type: 'order', value }); }} />
          <Select {...playlistTrigger.anchorProps} {...playlistTrigger.controlProps} label={playlistTrigger.title} value={state.trigger} size="compact" width="xs" disabled={busy}
            options={playlistTrigger.options}
            onValueChange={value => { if (value === 'manual' || value === 'interval' || value === 'startup') void change({ type: 'trigger', value }); }} />
          {state.trigger === 'interval' && <label {...playlistMinutes.anchorProps} className="flex items-center gap-2">{playlistMinutes.title}
            <Input {...playlistMinutes.controlProps} key={state.minutes} className="w-20" type="number" min={1} max={10080} value={minutes ?? String(state.minutes)} onChange={setMinutes}
              onBlur={event => {
                const value = event.currentTarget.valueAsNumber;
                if (event.currentTarget.validity.valid && Number.isInteger(value) && value !== state.minutes)
                  void change({ type: 'minutes', value });
                setMinutes(null);
              }} />
          </label>}
        </div>
      </>}
    </fieldset>
    {(readFailed || changeFailed) && <p role="alert">{label('error')}</p>}
  </SettingsBlock></SettingsCard>;
}
