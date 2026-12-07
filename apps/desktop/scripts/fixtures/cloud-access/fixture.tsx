import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { mountPage, forbid } from '../../ui-page/harness';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import {
  CloudInstanceAccessProvider,
  useCloudInstanceAccess,
} from '../../../src/renderer/features/cloud-settings/CloudInstanceAccess';
import { RemoteControlSection } from '../../../src/renderer/components/settings/RemoteControlSection';

export const CLOUD = 'cloud-device-0123456789abcdef01234567';

function Preview() {
  const access = useCloudInstanceAccess();
  return (
    <main data-access={access} className="mx-auto max-w-[920px] p-6">
      <RemoteControlSection />
    </main>
  );
}

mountPage({
  host: (ctx) => {
    const allowed = ctx.data.access === 'allowed';
    const instances = (ctx.data.instances ?? []) as { deviceId: string; policy?: unknown }[];
    const project = (instance: (typeof instances)[number], maintenance: unknown) => {
      const view: Partial<typeof instance> = { ...instance };
      delete view.policy;
      return { ...view, maintenance };
    };
    return {
      cloudLoginWindow: { open: forbid('cloudLoginWindow.open'), onCompleted: () => () => {} },
      cloudSettings: {
        instanceAccess: async () => {
          if (ctx.data.access === 'hidden') return { schemaVersion: 1, allowed: false };
          if (ctx.data.access === 'checking') return new Promise(() => {});
          return { schemaVersion: 1, allowed: true };
        },
        instanceList: allowed
          ? async () => instances.map((view) => project(view, null))
          : forbid('cloudSettings.instanceList'),
        instanceRead: async ({ deviceId }: { deviceId: string }) => {
          const view = instances.find((item) => item.deviceId === deviceId)!;
          return project(view, view.policy ?? null);
        },
        instanceCapacity: async () => (ctx.data.capacity as { limit: number; used: number } | undefined) ?? null,
        instanceClaim: forbid('cloudSettings.instanceClaim'),
        instancePower: ctx.data.several ? async () => undefined : forbid('cloudSettings.instancePower'),
        instanceUpgrade: forbid('cloudSettings.instanceUpgrade'),
        instancePolicy: forbid('cloudSettings.instancePolicy'),
        instanceInitialize: forbid('cloudSettings.instanceInitialize'),
      },
      openRemoteDesktop: forbid('openRemoteDesktop'),
      openDeviceTerminal: forbid('openDeviceTerminal'),
      remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: () => () => {} },
      sshDeviceHosts: {
        read: async () => ctx.data.sshHosts ?? [],
        restore: forbid('sshDeviceHosts.restore'),
        onChanged: () => () => {},
      },
    };
  },
  render: (ctx) => {
    setDataOwnerGeneration('fixture-owner', 1);
    const router = createMemoryRouter([{ path: '*', element: <Preview /> }], {
      initialEntries: [
        ctx.data.section
          ? `/settings?tab=remote-control&section=${ctx.data.section}`
          : `/settings?tab=remote-control&section=remoteControl.cloudInstances&device=${CLOUD}`,
      ],
    });
    return (
      <CloudInstanceAccessProvider>
        <RouterProvider router={router} />
      </CloudInstanceAccessProvider>
    );
  },
});
