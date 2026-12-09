import { useState } from 'react';

import { GhostPluginPage } from '@/features/plugin/GhostPluginPage';
import { SkillhubHomeView } from '@/features/skillhub/SkillhubHomeView';
import { LocalSkillhubStoreSync } from '@/features/skillhub/SkillhubFeatureLayout';
import { CatalogDeviceScope, useCatalogDevice } from '@/features/plugin/useCatalogDevice';
import type { CatalogTab } from '@/features/plugin/PluginManagementLayout';
import { PromptHomeView } from '@/features/skillhub/PromptHomeView';

export function SettingsCatalogPanel() {
  const { device } = useCatalogDevice();
  const [selectedTab, setCatalogTab] = useState<CatalogTab>('plugins');
  const [skillsVisited, setSkillsVisited] = useState(false);
  const [promptsVisited, setPromptsVisited] = useState(false);
  const showPromptsTab = !device;
  const catalogTab = !showPromptsTab && selectedTab === 'prompts' ? 'plugins' : selectedTab;
  const showSkills = catalogTab === 'skills' || skillsVisited;
  const selectTab = (tab: CatalogTab) => {
    if (tab === 'prompts' && !showPromptsTab) return;
    if (tab === 'skills') setSkillsVisited(true);
    if (tab === 'prompts') setPromptsVisited(true);
    setCatalogTab(tab);
  };

  return (
    <div className="h-full min-h-0">
      <div className={catalogTab === 'plugins' ? 'h-full min-h-0' : 'hidden'}>
        <GhostPluginPage
          embedded
          active={catalogTab === 'plugins'}
          showPromptsTab={showPromptsTab}
          onSelectCatalogTab={selectTab}
        />
      </div>
      {showSkills ? (
        <SettingsSkillsPane active={catalogTab === 'skills'} showPromptsTab={showPromptsTab} onSelectTab={selectTab} />
      ) : null}
      {showPromptsTab && promptsVisited ? (
        <div className={catalogTab === 'prompts' ? 'h-full min-h-0' : 'hidden'}>
          <CatalogDeviceScope>
            {(target, _online, _generation, deviceControl) => !target && <PromptHomeView active={catalogTab === 'prompts'} onSelectCatalogTab={selectTab} deviceControl={deviceControl} />}
          </CatalogDeviceScope>
        </div>
      ) : null}
    </div>
  );
}

function SettingsSkillsPane({
  active,
  showPromptsTab,
  onSelectTab,
}: {
  active: boolean;
  showPromptsTab: boolean;
  onSelectTab: (tab: CatalogTab) => void;
}) {
  const { device } = useCatalogDevice();
  return (
    <div className={active ? 'h-full min-h-0' : 'hidden'}>
      {!device ? <LocalSkillhubStoreSync /> : null}
      <SkillhubHomeView embedded active={active} showPromptsTab={showPromptsTab} onSelectCatalogTab={onSelectTab} />
    </div>
  );
}
