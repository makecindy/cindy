import { lazy, Suspense, useMemo, useState } from 'react';
import type { CatalogTab } from '@/features/plugin/PluginManagementLayout';
import { RemotePluginCatalogSource } from '@/features/plugin/RemotePluginCatalogSource';
import {
  usePluginDeviceDirectory,
  type CatalogDeviceControl,
} from '@/features/plugin/PluginDevicePicker';

const RemoteSkillsPage = lazy(() =>
  import('@/features/skillhub/RemoteSkillsPage').then((module) => ({
    default: module.RemoteSkillsPage,
  })),
);

export function CloudPluginManagement({
  deviceId,
  name,
  active,
}: {
  deviceId: string;
  name: string;
  active: boolean;
}) {
  const device = useMemo(() => ({ deviceId, name }), [deviceId, name]);
  const directory = usePluginDeviceDirectory(device);
  const control: CatalogDeviceControl = {
    selected: device,
    onSelect: () => {},
    directory,
    fixed: true,
  };
  const [tab, setTab] = useState<'plugins' | 'skills'>('plugins');
  const [skillsOpened, setSkillsOpened] = useState(false);
  const select = (next: CatalogTab) => {
    if (next === 'prompts') return;
    if (next === 'skills') setSkillsOpened(true);
    setTab(next);
  };
  return (
    <div className="h-full min-h-0">
      <div className={tab === 'plugins' ? 'h-full min-h-0' : 'hidden'}>
        <RemotePluginCatalogSource
          device={device}
          online={directory.online}
          active={active && tab === 'plugins'}
          embedded
          deviceControl={control}
          onSelectCatalogTab={select}
          hideManagingNotice
        />
      </div>
      {skillsOpened && (
        <div className={tab === 'skills' ? 'h-full min-h-0' : 'hidden'}>
          <Suspense fallback={null}>
            <RemoteSkillsPage
              device={device}
              online={directory.online}
              active={active && tab === 'skills'}
              embedded
              deviceControl={control}
              onSelectCatalogTab={select}
              hideManagingNotice
            />
          </Suspense>
        </div>
      )}
    </div>
  );
}
