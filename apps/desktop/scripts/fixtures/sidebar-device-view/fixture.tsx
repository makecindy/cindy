import { useMemo } from 'react';
import { AppFrame, mountPage } from '../../ui-page/harness';
import { MainListScopeHeader } from '../../../src/renderer/features/cc-agent/sidebar/MainListScopeHeader';
import { DeviceLampsContext } from '../../../src/renderer/features/cc-agent/sidebar/deviceLampsContext';
import type { SessionLampAggregate } from '../../../src/renderer/features/cc-agent/lib/sessionLampAggregation';
import type { UseSidebarFilterReturn } from '../../../src/renderer/features/cc-agent/hooks/useSidebarFilter';

// Device list, selection and the stored view are replaced at build time (ui-page.mjs
// `stubs`); the header, switch, labels, scope menu and their styles are production code.
const filter = {
  status: 'active',
  projects: 'all',
  vendor: 'all',
  lastActivity: 'all',
  creators: 'all',
  hideAutomations: false,
  hideTaskCreated: false,
} as unknown as UseSidebarFilterReturn;

function DeviceViewPage({ data }: { data: Record<string, unknown> }) {
  const lamps = useMemo(
    () => new Map(Object.entries((data.lamps ?? {}) as Record<string, SessionLampAggregate>)),
    [data.lamps],
  );
  // Containers mirror ExpandedView's scroll column and ProjectsSection's root.
  const sidebar = (
    <div
      className="flex flex-1 flex-col gap-2 overflow-y-auto pt-3 pb-4"
      style={{ scrollbarGutter: 'stable' }}
    >
      <DeviceLampsContext.Provider value={lamps}>
        <div
          className="flex w-full flex-col gap-0.5"
          data-testid="device-view-header"
          data-ui-page-subject
        >
          <MainListScopeHeader filter={filter} allKnownProjects={[]} hasRemoteDevices />
        </div>
      </DeviceLampsContext.Provider>
    </div>
  );
  return <AppFrame sidebar={sidebar} />;
}

void mountPage({
  route: '/cc-agent/task-1',
  render: (ctx) => <DeviceViewPage data={ctx.data} />,
});
