import { useEffect, useSyncExternalStore } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { deriveDiagnosticsAuthScope } from './diagnosticsAuthScope';
import {
  markMobileStartupEndpointsResolved,
  setMobileDiagnosticsAuthScope,
  setMobileDiagnosticsDeviceLinkStatus,
} from './mobileStructuredDiagnostics';

export function StructuredDiagnosticsBridge(): null {
  const { initialized, user } = useAuth();
  const { status } = useDeviceLink();
  const owner = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner, getMobileAuthOwner);
  const scope = deriveDiagnosticsAuthScope({
    initialized,
    switching: owner.switching === true,
    accountKey: owner.accountKey,
    hasUser: user !== null,
  });

  useEffect(() => {
    markMobileStartupEndpointsResolved();
  }, []);

  useEffect(() => {
    setMobileDiagnosticsAuthScope(scope);
  }, [scope]);

  useEffect(() => {
    setMobileDiagnosticsDeviceLinkStatus(typeof status === 'string' ? status : null);
  }, [status]);

  return null;
}
