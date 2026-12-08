import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { mountPage, subscription, ctx } from '../../ui-page/harness';
import { getProjectPickerDisplayName, useProjectPickerOptions } from '../../../src/renderer/hooks/useProjectPickerOptions';
import { setDefaultNewTaskWorkingDir } from '../../../src/renderer/state/defaultNewTaskWorkingDir';
import { getLastCreatedTaskWorkspace, rememberCreatedTaskWorkspace, resolveDeviceSwitchWorkspace } from '../../../src/renderer/state/lastCreatedTaskWorkspace';
import { patchDraft, setNewMakerDraftOwner, useNewMakerDraft } from '../../../src/renderer/state/newMakerDraft';
import { clearHiddenLocalProjectWorkspace, resolveVisibleLocalDefaultWorkingDir } from '../../../src/renderer/state/removedProjectWorkspace';
import { DefaultNewTaskWorkingDirSection } from '../../../src/renderer/components/settings/DefaultNewTaskWorkingDirSection';
import { FolderPickerPopover } from '../../../src/renderer/components/new-chat/FolderPickerPopover';
import { SessionProjectMoveSubmenu } from '../../../src/renderer/features/cc-agent/sidebar/SessionProjectMoveSubmenu';
import { Button } from '../../../src/renderer/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../../../src/renderer/components/ui/dropdown-menu';

setDataOwnerGeneration('fixture', 1);
const localProject = 'D:/work/cindy';
const defaultRemovalCase = ctx.case === 'removed-local-default';
const defaultReselectionCase = ctx.case === 'reselected-local-default';
const removalCase = ctx.case === 'removed-local' || defaultRemovalCase || defaultReselectionCase;
const hiddenProjects = ['local:d:/work/cindy'];
let settingsHiddenProjects = hiddenProjects;
if (defaultReselectionCase) {
  setDefaultNewTaskWorkingDir('fixture', localProject);
} else if (defaultRemovalCase) {
  setNewMakerDraftOwner('fixture');
  setDefaultNewTaskWorkingDir('fixture', localProject);
  patchDraft({ deviceLinkDeviceId: 'studio', workingDir: '/studio/Remote Project', explicitNoProject: false });
} else if (removalCase) {
  setNewMakerDraftOwner('fixture');
  const workspace = { deviceId: null, deviceName: null, remoteHostId: null, workingDir: localProject };
  rememberCreatedTaskWorkspace('fixture', workspace);
  patchDraft({ workingDir: localProject, explicitNoProject: false });
}

function RemovedLocalProjectFixture() {
  const options = useProjectPickerOptions();
  const savedDraft = useNewMakerDraft();
  const [open, setOpen] = useState(false);
  const { t } = useTranslation();
  const reopen = () => {
    clearHiddenLocalProjectWorkspace('fixture', hiddenProjects, 'win32');
    if (defaultRemovalCase) {
      const fallback = resolveVisibleLocalDefaultWorkingDir('fixture', hiddenProjects, 'win32');
      const local = resolveDeviceSwitchWorkspace('fixture', null, fallback);
      patchDraft({ deviceLinkDeviceId: null, deviceLinkDeviceName: null, ...local });
      return;
    }
    const saved = getLastCreatedTaskWorkspace('fixture');
    if (saved) patchDraft({ workingDir: saved.workingDir, explicitNoProject: saved.workingDir === null });
  };
  return <div className="space-y-4 p-8">
    <Button data-testid="reopen-new-chat" onClick={reopen}>{t('ccAgent.sidebar.newDialogue')}</Button>
    <FolderPickerPopover open={open} onOpenChange={setOpen} projectOptions={options}
      onSelect={workingDir => patchDraft({ workingDir, explicitNoProject: !workingDir })}>
      <Button data-testid="open-picker">
        {getProjectPickerDisplayName(savedDraft.workingDir, options) ?? t('newChat.folderPicker.dialogue')}
      </Button>
    </FolderPickerPopover>
  </div>;
}

function ReselectedLocalDefaultFixture() {
  const options = useProjectPickerOptions();
  const [workingDir, setWorkingDir] = useState(() =>
    resolveVisibleLocalDefaultWorkingDir('fixture', settingsHiddenProjects, 'win32'),
  );
  const { t } = useTranslation();
  return <div className="space-y-4 p-8">
    <DefaultNewTaskWorkingDirSection ownerId="fixture" />
    <Button data-testid="reopen-new-chat" onClick={() =>
      setWorkingDir(resolveVisibleLocalDefaultWorkingDir('fixture', settingsHiddenProjects, 'win32'))}>
      {t('ccAgent.sidebar.newDialogue')}
    </Button>
    <output data-testid="local-default-selection" className="ms-3 text-sm">
      {getProjectPickerDisplayName(workingDir, options) ?? t('newChat.folderPicker.dialogue')}
    </output>
  </div>;
}

function PickerFixture() {
  const options = useProjectPickerOptions();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState('');
  const { t } = useTranslation();
  return <div className="p-8">
    {ctx.case.startsWith('move') ? <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild><Button data-testid="open-picker">{t('ccAgent.sidebar.sessionMenu.moveToProjectHeading')}</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80">
        <SessionProjectMoveSubmenu projectOptions={options}
          currentSession={{ projectDir: 'D:/work/cindy', workingDir: 'D:/tmp/checkout' }}
          isDialogue={ctx.case !== 'move-explicit-project'} onSelectProject={setSelected} />
      </DropdownMenuContent>
    </DropdownMenu> : <FolderPickerPopover open={open} onOpenChange={setOpen} projectOptions={options}
      onSelect={path => setSelected(path)}>
      <Button data-testid="open-picker">{t('newChat.folderPicker.dialogueOrSelectProject')}</Button>
    </FolderPickerPopover>}
    <output data-testid="selected-path" className="mt-6 block text-sm">{selected}</output>
  </div>;
}

mountPage({
  host: () => ({
    platform: 'win32',
    showOpenDirectoryDialog: async () => ({ canceled: false, path: localProject }),
    sidebarSettings: {
      setProjectHidden: async (key: string, hidden: boolean, stamp: { dataOwnerId: string; ownerGeneration: number }) => {
        if (key !== `local:${localProject}` || hidden || stamp.dataOwnerId !== 'fixture' || stamp.ownerGeneration !== 1) {
          throw new Error('Unexpected default project selection');
        }
        settingsHiddenProjects = [];
        return true;
      },
    },
    localDb: {
      recentWorkdirs: { list: async () => [
        ...(!removalCase ? [{ path: localProject, exists: true, lastUsedAt: '2026-10-29T00:00:00.000Z' }] : []),
        { path: 'D:/archive/cindy', exists: true, lastUsedAt: '2026-10-28T00:00:00.000Z' },
      ] },
      projectAliases: {
        snapshot: async () => ({ aliases: [], icons: ctx.case === 'automatic' ? {} : { 'local:d:/WORK/Cindy': 'text:CY:blue' },
          platform: 'win32', settingsSupported: true, settingsVersion: 5,
          ownerStamp: { dataOwnerId: 'fixture', ownerGeneration: 1 } }),
        autoIcon: async (input: { projectKey: string }) => ({ image: ctx.case === 'automatic' && input.projectKey === 'local:D:/work/cindy' ? ctx.data.avatarData : null, candidate: false, source: 'assets/icon.png', kind: 'local' }),
        list: async () => [{ projectKey: 'local:d:/WORK/Cindy', alias: '项目新名称 · Cindy', updatedAt: '2026-10-29T00:00:00.000Z' }],
        onChanged: subscription('project-aliases-changed'),
      },
    },
  }),
  render: () => defaultReselectionCase
    ? <ReselectedLocalDefaultFixture />
    : removalCase ? <RemovedLocalProjectFixture /> : <PickerFixture />,
});
