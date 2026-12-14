import { lazy } from 'react';
import { CloudSettingsView } from './CloudSettingsView';

const CloudPluginManagement = lazy(() =>
  import('./CloudPluginManagement').then((module) => ({ default: module.CloudPluginManagement })),
);

export function CloudSettingsRoute() {
  return <CloudSettingsView plugins={CloudPluginManagement} />;
}
