import { Redirect } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';
import { PluginCardActions } from '@/plugins/PluginCardActions';
import { PREVIEW_FIXTURE_PLUGIN } from '@/debug/pluginPreviewFixture';
import { useTheme } from '@/theme';

export default function PluginPreviewRegression() {
  const { colors } = useTheme();
  if (!MOBILE_VISUAL_MOCK_ENABLED) return <Redirect href="/" />;
  return <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface }}>
    <PluginCardActions deviceId="cindy-visual-mock-mac" sessionId="qa-preview" callId="qa-preview-card"
      text="Preview QA · Synthetic Host" data={{ pluginId: PREVIEW_FIXTURE_PLUGIN, revision: '1', items: [
        { id: 'link:0', label: 'Preview QA · Synthetic Host', url: 'http://localhost:1234/editor/', disabled: false },
        { id: 'link:1', label: 'Computer link', url: 'http://127.0.0.1:1234/editor/', disabled: false },
        { id: 'editor', label: 'Local editor', disabled: false },
        { id: 'canvas', label: 'Local canvas', disabled: false },
      ] }} />
  </SafeAreaView>;
}
