import { MemoryRouter } from 'react-router-dom';
import { mountPage } from '../../ui-page/harness';
import { SettingsSearchNavigationContext } from '../../../src/renderer/components/settings/SettingsSearchNavigation';
import { KeyboardShortcutsSection } from '../../../src/renderer/components/settings/KeyboardShortcutsSection';
import { CommandPaletteDialog } from '../../../src/renderer/components/shortcuts/CommandPaletteDialog';
import { ShortcutCheatSheetDialog } from '../../../src/renderer/components/shortcuts/ShortcutCheatSheetDialog';
import { SessionSnoozePickerDialog } from '../../../src/renderer/features/cc-agent/sidebar/SessionSnoozeAction';
import {
  clearFixtureShortcutOverride,
  resetAllFixtureShortcuts,
  resetFixtureShortcuts,
  setFixtureShortcutOverride,
} from './stubs';

const noop = () => {};

mountPage({
  host: (ctx) => {
    resetFixtureShortcuts();
    return {
      platform: 'darwin',
      ...(ctx.case === 'privacy-screen' ? {
        osRelease: '24.0.0',
        windowBehavior: {
          getAwayGuardState: async () => ({ available: true, enabled: false, delaySeconds: null, appearance: 'default', permission: 'granted' }),
        },
      } : {}),
      localDb: { projectAliases: { list: async () => [], onChanged: () => noop } },
      appShortcuts: {
        setOverride: setFixtureShortcutOverride,
        clearOverride: clearFixtureShortcutOverride,
        resetAll: resetAllFixtureShortcuts,
        setRecording: noop,
      },
    };
  },
  render: (ctx) => {
    if (ctx.case === 'palette') {
      return (
        <MemoryRouter>
          <div className="h-screen w-screen bg-content-area">
            <CommandPaletteDialog open mode="all" activeSessionId="sess-1" onClose={noop} />
          </div>
        </MemoryRouter>
      );
    }
    if (ctx.case === 'cheatsheet') {
      return (
        <MemoryRouter>
          <div className="h-screen w-screen bg-content-area">
            <ShortcutCheatSheetDialog open onClose={noop} />
          </div>
        </MemoryRouter>
      );
    }
    if (ctx.case === 'snooze') {
      return (
        <MemoryRouter>
          <div className="h-screen w-screen bg-content-area">
            <SessionSnoozePickerDialog
              session={{}}
              action={{ snooze: async () => {}, saving: false }}
              onCustom={noop}
              onDismiss={noop}
            />
          </div>
        </MemoryRouter>
      );
    }
    const shortcuts = (
      <SettingsSearchNavigationContext.Provider value={{ entry: null, activation: 0, openSetting: noop }}>
        <div className="mx-auto h-screen max-w-[740px] overflow-y-auto p-6">
          <KeyboardShortcutsSection />
        </div>
      </SettingsSearchNavigationContext.Provider>
    );
    return ctx.case === 'privacy-screen' ? <MemoryRouter>{shortcuts}</MemoryRouter> : shortcuts;
  },
});
