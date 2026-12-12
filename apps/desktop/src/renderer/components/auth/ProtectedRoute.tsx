import { Navigate, Outlet } from 'react-router-dom';

import { useAuth } from '@/contexts/AuthContext';

export function ProtectedRoute() {
  const { canEnterApp, isInitializing, dataOwnerId } = useAuth();

  if (isInitializing) return null;
  if (!canEnterApp) return <Navigate to="/login" replace />;

  return <Outlet key={dataOwnerId ?? 'signed-out'} />;
}
