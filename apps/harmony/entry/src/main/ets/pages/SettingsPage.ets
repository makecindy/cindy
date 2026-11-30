import { bundleManager, common } from '@kit.AbilityKit';
import { deviceInfo } from '@kit.BasicServicesKit';
import { changeDisplayMode, changeInterfaceLanguage, changeTextSize, textSizeChoices, TextSizeChoice, DisplayMode, InterfaceLanguage } from '../services/interfacePreferences';
import { BubblePicker, bubbleLabel } from './BubblePicker';
import { ChoiceRow, OptionRow } from './Controls';

@Component
export struct SettingsPage {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  scroller: Scroller = new Scroller();
  @Prop account: string = '';
  @Prop email: string = '';
  @Prop avatar: string = '';
  @Prop relay: string = '';
  @StorageProp('userBubble') private bubble: string = 'default';
  @Prop selfName: string = '';
  @Prop pushPreview: boolean = true;
  @Prop pushEnabled: boolean = false;
  @Prop pushStatus: string = '';
  @Prop pushDetail: string = '';
  @Prop busy: boolean = false;
  @State private version: string = '';
  @State private failedAvatar: string = '';
  @State private toggleRevision: number = 0;
  @StorageProp('displayMode') private mode: DisplayMode = 'system';
  @StorageProp('interfaceLanguage') private language: InterfaceLanguage = 'system';
  @StorageProp('interfaceTextSize') private uiSize: TextSizeChoice = 'system';
  @StorageProp('messageTextSize') private messageSize: TextSizeChoice = 'interface';
  @State private picker: string = '';
  @State private saving: boolean = false;
  private modes: DisplayMode[] = ['system', 'light', 'dark'];
  private languages: InterfaceLanguage[] = ['system', 'zh-CN', 'en-US'];

  @Prop prompts: boolean = true;
  changePrompts: (enabled: boolean) => void = () => {};

  editDeviceName: () => void = () => {};
  changePreview: (enabled: boolean) => Promise<void> = async () => {};
  changePush: (enabled: boolean) => Promise<void> = async () => {};
  openNotifications: () => void = () => {};
  openPrivacy: () => void = () => {};
  openTerms: () => void = () => {};
  logout: () => void = () => {};

  aboutToAppear(): void {
    bundleManager.getBundleInfoForSelf(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT)
      .then((info: bundleManager.BundleInfo) => { this.version = info.versionName; })
      .catch(() => { this.version = ''; });
  }

  @Builder
  heading(title: Resource) {
    Text(title).fontSize(14 * this.uiScale).lineHeight(20 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted'))
      .width('100%').padding({ left: 12, right: 12 }).accessibilityLevel('yes')
  }

  @Builder
  valueRow(label: Resource, value: ResourceStr, control: string) {
    Row({ space: 12 }) {
      Text(label).fontSize(16 * this.uiScale).lineHeight(23 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
      Text(value).fontSize(15 * this.uiScale).lineHeight(21 * this.uiScale).fontColor($r('app.color.muted')).textAlign(TextAlign.End)
        .constraintSize({ maxWidth: '62%' })
    }.id(control).accessibilityGroup(true).width('100%').constraintSize({ minHeight: 48 })
      .padding({ left: 12, right: 12, top: 8, bottom: 8 })
  }

  @Builder
  identity() {
    Row({ space: 12 }) {
      Stack() {
        Text(Array.from(this.account.trim())[0] || 'C').fontSize(22).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
        if (this.avatar && this.avatar !== this.failedAvatar) {
          ForEach([this.avatar], (url: string) => {
            Image(url).width(52).height(52).objectFit(ImageFit.Cover)
              .onError(() => { if (this.avatar === url) this.failedAvatar = url; })
          }, (url: string) => url)
        }
      }.width(52).height(52).backgroundColor($r('app.color.chip')).borderRadius(26).clip(true).accessibilityLevel('no-hide-descendants')
      Column({ space: 3 }) {
        Text(this.account).fontSize(20 * this.uiScale).lineHeight(26 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
          .maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
        if (this.email && this.email !== this.account) {
          Text(this.email).id('settings-email').fontSize(14 * this.uiScale).lineHeight(20 * this.uiScale).fontColor($r('app.color.muted'))
            .maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
        }
        Row({ space: 6 }) {
          if (this.relay === 'connecting') {
            LoadingProgress().width(12).height(12).color($r('app.color.muted'))
          } else {
            Row().width(7).height(7).borderRadius(4).backgroundColor(this.relay === 'online' ? $r('app.color.ink') : $r('app.color.line'))
          }
          Text(this.relay === 'online' ? $r('app.string.settings_relay_online') :
            this.relay === 'connecting' ? $r('app.string.settings_relay_connecting') : $r('app.string.settings_relay_offline'))
            .id('settings-connection').fontSize(14 * this.uiScale).lineHeight(20 * this.uiScale).fontColor($r('app.color.muted'))
        }
      }.layoutWeight(1).alignItems(HorizontalAlign.Start)
    }.id('settings-identity').width('100%').padding(16).backgroundColor($r('app.color.panel')).borderRadius(14)
  }

  private notificationStatus(): ResourceStr {
    switch (this.pushStatus) {
      case 'push_enabled': return $r('app.string.feedback_push_enabled');
      case 'push_signature': return $r('app.string.feedback_push_signature');
      case 'push_unconfigured': return $r('app.string.feedback_push_unconfigured');
      case 'push_code': return $r('app.string.feedback_push_code', this.pushDetail);
      case 'push_permission': return $r('app.string.feedback_push_permission');
      case 'push_token': return $r('app.string.feedback_push_token');
      case 'push_server': return $r('app.string.feedback_push_server');
      case 'push_retry': return $r('app.string.feedback_push_retry');
      case 'detail': return this.pushDetail;
      default: return $r('app.string.feedback_push_unavailable');
    }
  }

  @Builder
  notifications() {
    ListItemGroup({ header: this.heading($r('app.string.settings_notifications_group')), style: ListItemGroupStyle.CARD }) {
      ListItem() {
        Row({ space: 12 }) {
          Text($r('app.string.notification_settings')).fontSize(16 * this.uiScale).lineHeight(23 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
          ForEach([this.toggleRevision], (_rev: number) => {
            Toggle({ type: ToggleType.Switch, isOn: this.pushEnabled }).id('push-switch').enabled(!this.busy)
              .selectedColor($r('app.color.action')).accessibilityText($r('app.string.notification_settings'))
              .onChange(async (enabled: boolean) => {
                if (enabled !== this.pushEnabled && !this.busy) {
                  try { await this.changePush(enabled); } finally { this.toggleRevision++; }
                }
              })
          }, (rev: number) => rev.toString())
        }.width('100%').constraintSize({ minHeight: 48 }).padding({ left: 12, right: 12 })
      }
      ListItem() {
        Row({ space: 12 }) {
          Text($r('app.string.settings_notification_preview')).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
          ForEach([this.toggleRevision], (_rev: number) => {
            Toggle({ type: ToggleType.Switch, isOn: this.pushPreview }).id('push-preview-switch')
              .enabled(this.pushEnabled && !this.busy).selectedColor($r('app.color.action'))
              .accessibilityText($r('app.string.settings_notification_preview')).onChange(async (enabled: boolean) => {
                if (this.pushEnabled && !this.busy && enabled !== this.pushPreview) {
                  try { await this.changePreview(enabled); } finally { this.toggleRevision++; }
                }
              })
          }, (rev: number) => rev.toString())
        }.width('100%').constraintSize({ minHeight: 48 }).padding({ left: 12, right: 12 })
      }
      ListItem() { OptionRow({ label: $r('app.string.settings_notifications'), action: this.openNotifications, control: 'system-notifications' }) }
      if (this.pushStatus) {
        ListItem() {
          Text(this.notificationStatus()).id('settings-push-status').fontSize(14 * this.uiScale).lineHeight(20 * this.uiScale).fontColor($r('app.color.muted'))
            .width('100%').padding(12)
        }
      }
    }.settingsDividers()
  }

  @Builder
  valueGroup(title: Resource, label: Resource, value: ResourceStr, control: string) {
    ListItemGroup({ header: this.heading(title), style: ListItemGroupStyle.CARD }) {
      ListItem() { this.valueRow(label, value, control) }
    }
  }

  private choiceLabel(value: string): Resource {
    switch (value) {
      case 'interface': return $r('app.string.size_follow_interface');
      case 'small': return $r('app.string.size_small');
      case 'standard': return $r('app.string.size_standard');
      case 'large': return $r('app.string.size_large');
      case 'extraLarge': return $r('app.string.size_extra_large');
      case 'light': return $r('app.string.settings_light');
      case 'dark': return $r('app.string.settings_dark');
      case 'zh-CN': return $r('app.string.settings_chinese');
      case 'en-US': return $r('app.string.settings_english');
      default: return $r('app.string.settings_system_default');
    }
  }

  private pickerTitle(): Resource {
    switch (this.picker) {
      case 'interfaceTextSize': return $r('app.string.settings_font_size');
      case 'messageTextSize': return $r('app.string.settings_message_size');
      case 'theme': return $r('app.string.settings_theme');
      default: return $r('app.string.settings_app_language');
    }
  }

  private pickerChoices(): string[] {
    if (this.picker === 'interfaceTextSize' || this.picker === 'messageTextSize') return textSizeChoices(this.picker);
    return this.picker === 'theme' ? this.modes : this.languages;
  }

  private currentChoice(): string {
    if (this.picker === 'interfaceTextSize') return this.uiSize;
    if (this.picker === 'messageTextSize') return this.messageSize;
    return this.picker === 'theme' ? this.mode : this.language;
  }

  private async select(value: string): Promise<void> {
    if (this.saving || !this.picker) return;
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    this.saving = true;
    try {
      if (this.picker === 'interfaceTextSize' || this.picker === 'messageTextSize') {
        await changeTextSize(context, this.picker, value as TextSizeChoice);
      } else if (this.picker === 'theme') await changeDisplayMode(context, value as DisplayMode);
      else await changeInterfaceLanguage(context, value as InterfaceLanguage);
      this.picker = '';
    } catch {
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.settings_save_failed') });
    } finally { this.saving = false; }
  }

  @Builder
  choices() {
    if (this.picker === 'bubble') { BubblePicker() }
    else { this.interfaceChoices() }
  }

  @Builder
  interfaceChoices() {
    Column({ space: 4 }) {
      Text(this.pickerTitle())
        .fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).margin({ bottom: 8 })
      ForEach(this.pickerChoices(), (value: string) => {
        ChoiceRow({ label: this.choiceLabel(value), group: this.picker, control: 'settings-choice-' + value,
          selected: value === this.currentChoice(), available: !this.saving,
          action: () => { this.select(value); } })
      }, (value: string) => value)
    }.width('100%').padding({ left: 16, right: 16, top: 8, bottom: 16 })
  }

  build() {
    List({ space: 12, scroller: this.scroller }) {
      ListItem() { this.identity() }.padding({ left: 16, right: 16 })
      this.valueGroup($r('app.string.settings_relay'), $r('app.string.settings_current_relay'), $r('app.string.settings_official_relay'), 'settings-relay')
      ListItemGroup({ header: this.heading($r('app.string.settings_version')), style: ListItemGroupStyle.CARD }) {
        ListItem() {
          if (this.version) { this.valueRow($r('app.string.settings_current_version'), this.version, 'settings-version') }
          else { this.valueRow($r('app.string.settings_current_version'), '—', 'settings-version') }
        }
      }
      this.notifications()
      ListItemGroup({ header: this.heading($r('app.string.settings_appearance')), style: ListItemGroupStyle.CARD }) {
        ListItem() { OptionRow({ label: $r('app.string.settings_theme'), value: this.choiceLabel(this.mode),
          control: 'settings-theme', action: () => { this.picker = 'theme'; } }) }
        ListItem() { OptionRow({ label: $r('app.string.settings_font_size'), value: this.choiceLabel(this.uiSize),
          control: 'settings-font-size', action: () => { this.picker = 'interfaceTextSize'; } }) }
        ListItem() { OptionRow({ label: $r('app.string.settings_message_size'), value: this.choiceLabel(this.messageSize),
          control: 'settings-message-size', action: () => { this.picker = 'messageTextSize'; } }) }
        ListItem() { OptionRow({ label: $r('app.string.settings_bubble'), value: bubbleLabel(this.bubble),
          control: 'settings-bubble', action: () => { this.picker = 'bubble'; } }) }
      }
      ListItemGroup({ header: this.heading($r('app.string.task_composer_preferences')), style: ListItemGroupStyle.CARD }) {
        ListItem() {
          Row() {
            Text($r('app.string.task_prompt_setting')).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
            Toggle({ type: ToggleType.Switch, isOn: this.prompts }).id('settings-prompt-switch').selectedColor($r('app.color.action'))
              .accessibilityText($r('app.string.task_prompt_setting')).onChange((value: boolean) => this.changePrompts(value))
          }.width('100%').height(48).padding({ left: 12, right: 12 })
        }
      }
      ListItemGroup({ header: this.heading($r('app.string.settings_language')), style: ListItemGroupStyle.CARD }) {
        ListItem() { OptionRow({ label: $r('app.string.settings_app_language'), value: this.choiceLabel(this.language),
          control: 'settings-language', action: () => { this.picker = 'language'; } }) }
      }
      ListItemGroup({ header: this.heading($r('app.string.settings_about')), style: ListItemGroupStyle.CARD }) {
        ListItem() { OptionRow({ label: $r('app.string.settings_device_name'), value: this.selfName,
          control: 'settings-device-name', action: this.editDeviceName }) }
        if (deviceInfo.marketName || deviceInfo.productModel) {
          ListItem() { this.valueRow($r('app.string.settings_phone_model'), deviceInfo.marketName || deviceInfo.productModel, 'settings-phone') }
        }
        ListItem() { this.valueRow($r('app.string.settings_system'), deviceInfo.osFullName, 'settings-os') }
      }.settingsDividers()
      ListItemGroup({ header: this.heading($r('app.string.settings_legal')), style: ListItemGroupStyle.CARD }) {
        ListItem() { OptionRow({ label: $r('app.string.privacy'), action: this.openPrivacy, control: 'settings-privacy' }) }
        ListItem() { OptionRow({ label: $r('app.string.settings_agreement'), action: this.openTerms, control: 'settings-agreement' }) }
      }.settingsDividers()
      ListItem() {
        Button($r('app.string.sign_out'), { type: ButtonType.Normal }).id('settings-logout').width('100%')
          .constraintSize({ minHeight: 48 }).fontSize(16 * this.uiScale).fontColor($r('app.color.danger')).backgroundColor($r('app.color.panel'))
          .borderRadius(12).enabled(!this.busy).onClick(this.logout)
      }.padding({ left: 16, right: 16 })
    }.id('settings-scroll').width('100%').height('100%').scrollBar(BarState.Auto).contentStartOffset(4).contentEndOffset(12)
      .bindSheet(!!this.picker, this.choices(), { height: this.picker === 'bubble' ? SheetSize.LARGE : SheetSize.FIT_CONTENT, dragBar: true, showClose: this.picker === 'bubble',
        backgroundColor: $r('app.color.panel'), onWillDismiss: (event: DismissSheetAction) => { this.picker = ''; event.dismiss(); } })
  }
}

@Extend(ListItemGroup) function settingsDividers() {
  .divider({ strokeWidth: 0.5, color: $r('app.color.line'), startMargin: 12, endMargin: 12 })
}
