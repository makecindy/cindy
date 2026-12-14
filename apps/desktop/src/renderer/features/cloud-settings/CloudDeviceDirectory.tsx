import { lazy, Suspense, type ReactNode } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { MyDevicesCloudSlot } from '@/components/settings/MyDevicesPanel';
import { useCloudInstanceAccess } from './CloudInstanceAccess';

const AdmittedCloudDeviceDirectory = lazy(() =>
  import('./AdmittedCloudDeviceDirectory').then((module) => ({
    default: module.AdmittedCloudDeviceDirectory,
  })),
);

export function CloudDeviceDirectory({
  enabled,
  directory,
  names,
  offline = [],
  devicesOpen,
  children,
}: {
  enabled: boolean;
  directory: readonly string[] | null;
  names?: ReadonlyMap<string, string>;
  offline?: readonly string[];
  devicesOpen: boolean;
  children(cloud: MyDevicesCloudSlot | undefined): ReactNode;
}) {
  const access = useCloudInstanceAccess();
  const { mode, dataOwnerId } = useAuth();
  if (!enabled || mode !== 'cloud' || access !== 'allowed') return <>{children(undefined)}</>;
  return (
    <Suspense fallback={children(undefined)}>
      <AdmittedCloudDeviceDirectory
        key={JSON.stringify([dataOwnerId, getDataOwnerGeneration().generation])}
        directory={directory}
        names={names}
        offline={offline}
        devicesOpen={devicesOpen}
      >
        {children}
      </AdmittedCloudDeviceDirectory>
    </Suspense>
  );
}
