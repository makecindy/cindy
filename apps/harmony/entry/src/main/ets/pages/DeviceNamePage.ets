import { titleTypography } from './titleTypography';
@Component
export struct DeviceNamePage {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop @Watch('syncName') currentName: string = '';
  saveName: (value: string | null) => Promise<void> = async () => {};
  close: () => void = () => {};
  @State private draft: string = '';
  @State private saving: boolean = false;
  @State private error: string = '';
  private touched: boolean = false;
  private active: boolean = false;

  aboutToAppear(): void { this.active = true; this.syncName(); }
  aboutToDisappear(): void { this.active = false; }
  private syncName(): void { if (!this.touched) this.draft = this.currentName; }

  private back(): boolean {
    if (this.saving) return true;
    if (this.draft.trim() === this.currentName) { this.close(); return true; }
    this.getUIContext().showAlertDialog({ message: $r('app.string.device_discard_prompt'),
      primaryButton: { value: $r('app.string.device_keep_editing'), action: () => {} },
      secondaryButton: { value: $r('app.string.device_discard'), action: this.close } });
    return true;
  }

  private async submit(value: string | null): Promise<void> {
    if (this.saving) return;
    this.saving = true;
    this.error = '';
    try {
      await this.saveName(value);
      if (!this.active) return;
      this.touched = false;
      if (value === null) {
        this.syncName();
        this.getUIContext().getPromptAction().showToast({ message: $r('app.string.device_reset_done') });
      } else this.close();
    } catch (e) {
      if (this.active) this.error = (e as Error).message;
    } finally { if (this.active) this.saving = false; }
  }

  build() {
    NavDestination() {
      Column({ space: 16 }) {
        TextInput({ text: this.draft, placeholder: $r('app.string.settings_device_name') }).fontSize(16 * this.uiScale).id('device-name-input')
          .maxLength(64).enabled(!this.saving).cancelButton({ style: CancelButtonStyle.INPUT })
          .onChange((value: string) => { this.touched = true; this.draft = value; this.error = ''; })
        if (this.error) { Text(this.error).id('device-name-error').fontSize(14 * this.uiScale).fontColor($r('app.color.danger')) }
        Button($r('app.string.device_save')).fontSize(16 * this.uiScale).id('device-name-save').width('100%')
          .enabled(!this.saving && !!this.draft.trim() && this.draft.trim() !== this.currentName)
          .onClick(() => { this.submit(this.draft.trim()); })
        Button($r('app.string.device_reset')).fontSize(16 * this.uiScale).id('device-name-reset').enabled(!this.saving).width('100%')
          .backgroundColor($r('app.color.panel')).fontColor($r('app.color.ink')).onClick(() => { this.submit(null); })
      }.padding(16).width('100%').height('100%').backgroundColor($r('app.color.canvas'))
    }.title(this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.settings_device_name').id),
      titleTypography(this.uiScale, $r('app.color.canvas'))).onBackPressed(() => this.back())
  }
}
