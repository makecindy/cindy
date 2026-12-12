import { useState } from 'react';
import { ScreenshotAiMenu } from '../../../src/renderer/features/region-screenshot/ScreenshotToolbar';
import { mountPage } from '../../ui-page/harness';

function Fixture() {
  const [open, setOpen] = useState(true);
  return <div style={{ position: 'absolute', top: 24, right: 24 }}>
    <ScreenshotAiMenu canAsk aiMenuOpen={open} onToggleAiMenu={() => setOpen((value) => !value)}
      onAction={() => {}} translationPreference="ui" onTranslationPreferenceChange={async () => {}} />
  </div>;
}
void mountPage({ render: () => <Fixture /> });
