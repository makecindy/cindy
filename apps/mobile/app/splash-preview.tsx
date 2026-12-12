import { Redirect } from 'expo-router';
import { CenteredScreen } from '@/components/CenteredScreen';
import { MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';

export default function SplashPreviewScreen() {
  if (!MOBILE_VISUAL_MOCK_ENABLED) return <Redirect href="/" />;
  return <CenteredScreen title="Cindy" variant="splash" />;
}
