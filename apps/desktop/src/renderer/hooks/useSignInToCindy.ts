import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';

import { useAuth } from '@/contexts/AuthContext';

export function useSignInToCindy(returnTo?: string): () => Promise<void> {
  const { mode, exitLocalMode } = useAuth();
  const navigate = useNavigate();

  return useCallback(async () => {
    if (mode === 'local') {
      try {
        await exitLocalMode();
      } catch {
      }
    }
    navigate('/login', returnTo ? { state: { returnTo } } : undefined);
  }, [mode, exitLocalMode, navigate, returnTo]);
}
