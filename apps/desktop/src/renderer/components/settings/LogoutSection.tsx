import { useAuth } from '@/contexts/AuthContext';
import { AccountDeletionSection } from './AccountDeletionSection';

export function LogoutSection() {
  const { mode } = useAuth();

  if (mode !== 'cloud') return null;

  return <AccountDeletionSection />;
}
