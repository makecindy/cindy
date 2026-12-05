import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SettingsBlock, SettingsCard } from '@/components/ui/settings-rows';
import { SELECTABLE_WALLPAPER_IDS } from '@/../shared/appearanceSettings';
import { isPlaylistBuiltin, type PlaylistAction, type WallpaperPlaylist } from '@/../shared/wallpaperPlaylist';

export function WallpaperPlaylistCard() {
  const { t } = useTranslation();
  const [state, setState] = useState<WallpaperPlaylist>();
  const [busy, setBusy] = useState(false);
  const [minutes, setMinutes] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const revision = useRef(0);
  const bridge = window.electronAPI?.appearanceSettings;
  const label = (key: string) => t('settings.appearance.wallpaper.playlist.' + key);
  const title = (key: string) => t('settings.appearance.wallpaper.options.' + key);

  useEffect(() => {
    if (!bridge?.wallpaperPlaylist) return;
    const refresh = () => {
      const request = ++revision.current;
      void bridge.wallpaperPlaylist({ type: 'get' }).then(value => {
        if (request === revision.current) setState(value);
      }).catch(() => { if (request === revision.current) setError(true); });
    };
    const unsubscribe = bridge.onChanged(refresh);
    refresh();
    return () => { revision.current++; unsubscribe(); };
  }, [bridge]);

  const change = async (action: PlaylistAction) => {
    setBusy(true);
    setError(false);
    try {
      const value = await bridge.wallpaperPlaylist(action);
      revision.current++;
      setState(value);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  if (!bridge?.wallpaperPlaylist) return null;
  return <SettingsCard><SettingsBlock className="flex flex-col gap-3">
    <h4 className="text-13 font-medium">{label('title')}</h4>
    <fieldset disabled={busy} className="flex flex-col gap-3 text-13">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" onClick={() => void change({ type: 'import' })}>{label('import')}</Button>
        <select value="" aria-label={label('add')} onChange={event => {
          const id = event.target.value;
          if (isPlaylistBuiltin(id)) void change({ type: 'add', id });
        }}>
          <option value="">{label('add')}</option>
          {SELECTABLE_WALLPAPER_IDS.filter(isPlaylistBuiltin).map(id =>
            <option key={id} value={id} disabled={state?.entries.some(entry => entry.key === id)}>{title(id)}</option>)}
        </select>
      </div>
      {!!state?.entries.length && <>
        <ul>{state.entries.map(({ key, name }) =>
          <li key={key} className="flex items-center gap-2">
            {key === state.current && <Check size={14} aria-label={label('current')} />}
            <span className="min-w-0 flex-1 truncate" title={name || title(key)}>{name || title(key)}</span>
            <Button size="sm" variant="secondary" tone="quiet" aria-label={label('remove') + ' ' + (name || title(key))}
              onClick={() => void change({ type: 'remove', key })}><Trash2 size={14} /></Button>
          </li>)}</ul>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => void change({ type: 'next' })}>{label('next')}</Button>
          {state.current && <Button variant="secondary" tone="quiet" size="sm" onClick={() => void change({ type: 'stop' })}>{label('stop')}</Button>}
          <select aria-label={label('order')} value={state.order} onChange={event =>
            void change({ type: 'order', value: event.target.value as WallpaperPlaylist['order'] })}>
            {(['sequence', 'random'] as const).map(value => <option key={value} value={value}>{label(value)}</option>)}
          </select>
          <select aria-label={label('trigger')} value={state.trigger} onChange={event =>
            void change({ type: 'trigger', value: event.target.value as WallpaperPlaylist['trigger'] })}>
            {(['manual', 'interval', 'startup'] as const).map(value => <option key={value} value={value}>{label(value)}</option>)}
          </select>
          {state.trigger === 'interval' && <label className="flex items-center gap-2">{label('minutes')}
            <Input key={state.minutes} className="w-20" type="number" min={1} max={10080} value={minutes ?? String(state.minutes)} onChange={setMinutes}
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
    {error && <p role="alert">{label('error')}</p>}
  </SettingsBlock></SettingsCard>;
}
