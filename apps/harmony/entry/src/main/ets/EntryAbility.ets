import { UIAbility, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';

import { followSystemLanguage, restoreInterface, setChatSnowForeground } from './services/interfacePreferences';
import { launch, foreground } from './services/nativeEntry';

export default class EntryAbility extends UIAbility {
  onCreate(want: Want): void { launch(want, this); }
  onNewWant(want: Want): void { launch(want, this); }

  onForeground(): void { followSystemLanguage(this.context); setChatSnowForeground(true); foreground(true); }
  onBackground(): void { setChatSnowForeground(false); foreground(false); }

  onWindowStageCreate(stage: window.WindowStage): void {
    this.loadWindow(stage);
  }

  private async loadWindow(stage: window.WindowStage): Promise<void> {
    try { await stage.getMainWindowSync().setWindowLayoutFullScreen(true); }
    catch {}
    await stage.loadContent('pages/Index');
    restoreInterface(this.context);
  }
}
