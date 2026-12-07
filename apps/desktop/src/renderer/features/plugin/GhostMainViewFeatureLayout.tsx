import { useAuth } from '@/contexts/AuthContext';
import { useRegisterCCAgentSidebar } from '@/features/cc-agent/useRegisterCCAgentSidebar';

import { GhostMainViewHost } from './GhostMainViewHost';
import { ghostWebviewOwnerKey } from './lib/ghostPluginViewModel';

export function GhostMainViewFeatureLayout() {
  useRegisterCCAgentSidebar();
  const { mode, dataOwnerId } = useAuth();
  return <GhostMainViewHost key={ghostWebviewOwnerKey(mode, dataOwnerId)} />;
}
