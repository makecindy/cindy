import { useSegments } from 'expo-router';
import { useEffect, useSyncExternalStore } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { useDeviceLinkStatus } from '@/device-link/deviceLinkStateStore';
import { deriveDiagnosticsAuthScope } from './diagnosticsAuthScope';
import {
  markMobileStartupEndpointsResolved,
  setMobileDiagnosticsAuthScope,
  setMobileDiagnosticsRoute,
  setMobileDiagnosticsDeviceLinkStatus,
} from './mobileStructuredDiagnostics';

export function StructuredDiagnosticsBridge(): null {
  const { initialized, user } = useAuth();
  const status = useDeviceLinkStatus();
  const segments = useSegments();
  const route = '/' + segments.join('/');
  useEffect(() => {
    setMobileDiagnosticsRoute(route);
    return () => setMobileDiagnosticsRoute(null);
  }, [route]);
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
