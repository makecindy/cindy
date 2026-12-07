import { useState } from 'react';

import { GhostPluginPage } from '@/features/plugin/GhostPluginPage';
import { SkillhubHomeView } from '@/features/skillhub/SkillhubHomeView';
import { LocalSkillhubStoreSync } from '@/features/skillhub/SkillhubFeatureLayout';
import { useCatalogDevice } from '@/features/plugin/useCatalogDevice';

export function SettingsCatalogPanel() {
  const [catalogTab, setCatalogTab] = useState<'plugins' | 'skills'>('plugins');
  const [skillsVisited, setSkillsVisited] = useState(false);
  const showSkills = catalogTab === 'skills' || skillsVisited;

  return (
    <div className="h-full min-h-0">
      <div className={catalogTab === 'plugins' ? 'h-full min-h-0' : 'hidden'}>
        <GhostPluginPage
          embedded
          active={catalogTab === 'plugins'}
          onSelectCatalogTab={(tab) => {
            if (tab === 'skills') setSkillsVisited(true);
            setCatalogTab(tab);
          }}
        />
      </div>
      {showSkills ? (
        <SettingsSkillsPane active={catalogTab === 'skills'} onSelectTab={setCatalogTab} />
      ) : null}
    </div>
  );
}

function SettingsSkillsPane({
  active,
  onSelectTab,
}: {
  active: boolean;
  onSelectTab: (tab: 'plugins' | 'skills') => void;
}) {
  const { device } = useCatalogDevice();
  return (
    <div className={active ? 'h-full min-h-0' : 'hidden'}>
      {!device ? <LocalSkillhubStoreSync /> : null}
      <SkillhubHomeView embedded active={active} onSelectCatalogTab={onSelectTab} />
    </div>
  );
}
