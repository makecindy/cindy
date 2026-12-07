import { mountPage, subscription } from '../../ui-page/harness';
import { DockIconPicker } from '../../../src/renderer/components/settings/DockIconPicker';
import { DEFAULT_APPEARANCE_SETTINGS } from '../../../src/shared/appearanceSettings';

void mountPage({
  host: (ctx) => ({
    appearanceSettings: {
      getSync: () => DEFAULT_APPEARANCE_SETTINGS,
      onChanged: subscription('appearanceChanged'),
      setPatch: async (patch: { appIcon: string }) => {
        ctx.data.savedIcon = patch.appIcon;
        return { ...DEFAULT_APPEARANCE_SETTINGS, ...patch };
      },
    },
  }),
  render: () => (
    <main className="p-8">
      <button type="button" data-ui-page-control data-testid="before-picker">
        Before
      </button>
      <DockIconPicker />
      <button type="button" data-ui-page-control data-testid="after-picker">
        After
      </button>
    </main>
  ),
});
