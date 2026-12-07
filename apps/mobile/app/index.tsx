import { Redirect } from 'expo-router';
import { useAuth } from '@/auth/AuthContext';
import HomeScreen from './devices';

export default function IndexScreen() {
  const auth = useAuth();
  if (!auth.initialized) return null;
  if (!auth.isAuthenticated) return <Redirect href="/login" />;
  return <HomeScreen />;
}
