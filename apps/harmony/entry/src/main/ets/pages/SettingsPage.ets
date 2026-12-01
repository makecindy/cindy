import { bundleManager, common } from '@kit.AbilityKit';
import { deviceInfo } from '@kit.BasicServicesKit';
import { changeDisplayMode, changeInterfaceLanguage, changeTextSize, textSizeChoices, interfaceLanguages, TextSizeChoice, DisplayMode, InterfaceLanguage } from '../services/interfacePreferences';
import { BubblePicker, bubbleLabel } from './BubblePicker';
import { DictionaryView, VoiceTerm } from '../services/workspace';
import { ChoiceRow, OptionRow } from './Controls';

@Component
export struct SettingsPage {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  scroller: Scroller = new Scroller();
  dictionary: () => Promise<DictionaryView> = async () => ({ rows: [], available: false });
  @State private terms: VoiceTerm[] = [];
  @State private dictionaryBusy: boolean = false;
  @State private dictionaryAvailable: boolean = false;
  private dictionaryGeneration: number = 0;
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
  valueRow(label: Resource, value: ResourceStr, control: string) {
    Row({ space: 12 }) {
      Text(label).fontSize(16 * this.uiScale).lineHeight(22 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).layoutWeight(1)
      Text(value).fontSize(16 * this.uiScale).lineHeight(22 * this.uiScale).fontColor($r('app.color.muted')).textAlign(TextAlign.End)
        .constraintSize({ maxWidth: '62%' })
    }.id(control).accessibilityGroup(true).width('100%').constraintSize({ minHeight: 52 })
      .padding({ left: 16, right: 16, top: 8, bottom: 8 })
  }

  @Builder
  identity() {
    Row({ space: 12 }) {
      Stack() {
        Text(Array.from(this.account.trim())[0] || 'C').fontSize(22).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
        if (this.avatar && this.avatar !== this.failedAvatar) {
          ForEach([this.avatar], (url: string) => {
            Image(url).width(56).height(56).objectFit(ImageFit.Cover)
              .onError(() => { if (this.avatar === url) this.failedAvatar = url; })
          }, (url: string) => url)
        }
      }.width(56).height(56).backgroundColor($r('app.color.chip')).borderRadius(28).clip(true).accessibilityLevel('no-hide-descendants')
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
            Row().width(8).height(8).borderRadius(4).backgroundColor(this.relay === 'online' ? $r('app.color.status_awaiting') : $r('app.color.line'))
          }
          Text(this.relay === 'online' ? $r('app.string.settings_relay_online') :
            this.relay === 'connecting' ? $r('app.string.settings_relay_connecting') : $r('app.string.settings_relay_offline'))
            .id('settings-connection').fontSize(14 * this.uiScale).lineHeight(20 * this.uiScale).fontColor($r('app.color.muted'))
        }
      }.layoutWeight(1).alignItems(HorizontalAlign.Start)
    }.id('settings-identity').width('100%').padding({ left: 20, right: 20, top: 12, bottom: 12 })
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
  separator() { Divider().strokeWidth('1px').color($r('app.color.line')).margin({ left: 16, right: 16 }) }

  @Builder
  notifications() {
    ListItem() {
      SettingsGroup({ title: $r('app.string.settings_notifications_group'), footer: this.pushStatus ? this.notificationStatus() : '', footerId: 'settings-push-status' }) {
          Row({ space: 12 }) {
            Text($r('app.string.notification_settings')).fontSize(16 * this.uiScale).lineHeight(22 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).layoutWeight(1)
            ForEach([this.toggleRevision], (_rev: number) => {
              Toggle({ type: ToggleType.Switch, isOn: this.pushEnabled }).id('push-switch').enabled(!this.busy)
                .selectedColor($r('app.color.action')).accessibilityText($r('app.string.notification_settings'))
                .onChange(async (enabled: boolean) => {
                  if (enabled !== this.pushEnabled && !this.busy) {
                    try { await this.changePush(enabled); } finally { this.toggleRevision++; }
                  }
                })
            }, (rev: number) => rev.toString())
          }.width('100%').constraintSize({ minHeight: 52 }).padding({ left: 16, right: 16 })
        this.separator()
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
          }.width('100%').constraintSize({ minHeight: 52 }).padding({ left: 16, right: 16 })
        this.separator()
        OptionRow({ settingsRow: true, label: $r('app.string.settings_notifications'), action: this.openNotifications, control: 'system-notifications' })
      }
    }
  }

  @Builder
  valueGroup(title: Resource, label: Resource, value: ResourceStr, control: string) {
    ListItem() {
      SettingsGroup({ title: title }) {
        this.valueRow(label, value, control)
      }
    }
  }

  private choiceLabel(value: string): ResourceStr {
    switch (value) {
      case 'interface': return $r('app.string.size_follow_interface');
      case 'small': return $r('app.string.size_small');
      case 'standard': return $r('app.string.size_standard');
      case 'large': return $r('app.string.size_large');
      case 'extraLarge': return $r('app.string.size_extra_large');
      case 'light': return $r('app.string.settings_light');
      case 'dark': return $r('app.string.settings_dark');
      case 'zh-CN': return '简体中文';
      case 'zh-TW': return '繁體中文';
      case 'en-US': return 'English';
      case 'ja': return '日本語';
      case 'ko': return '한국어';
      case 'es': return 'Español';
      case 'fr': return 'Français';
      case 'de': return 'Deutsch';
      case 'pt-PT': return 'Português (Portugal)';
      case 'pt-BR': return 'Português (Brasil)';
      case 'lzh': return '文言';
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
    return this.picker === 'theme' ? this.modes : interfaceLanguages;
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

  private async loadDictionary(): Promise<void> {
    const request = ++this.dictionaryGeneration;
    this.picker = 'dictionary';
    this.dictionaryBusy = true;
    try {
      const result = await this.dictionary();
      if (request === this.dictionaryGeneration && this.picker === 'dictionary') {
        this.terms = result.rows;
        this.dictionaryAvailable = result.available;
      }
    } catch {
      if (request === this.dictionaryGeneration) this.dictionaryAvailable = false;
    } finally {
      if (request === this.dictionaryGeneration) this.dictionaryBusy = false;
    }
  }

  @Builder
  dictionarySheet() {
    Column() {
      Text($r('app.string.settings_dictionary')).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
      if (this.dictionaryBusy) {
        LoadingProgress().width(28).height(28).margin(12)
      } else {
        if (!this.terms.length) {
          Text(this.dictionaryAvailable ? $r('app.string.settings_dictionary_count', 0) : $r('app.string.settings_dictionary_unavailable'))
            .fontSize(15 * this.uiScale).fontColor($r('app.color.muted')).padding(12)
        }
        List() {
          ForEach(this.terms, (term: VoiceTerm) => {
            ListItem() {
              Column({ space: 3 }) {
                Text(term.text).fontSize(16 * this.uiScale).fontColor($r('app.color.ink'))
                if (term.aliases.length) {
                  Text($r('app.string.settings_dictionary_aliases', term.aliases.join(this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.settings_dictionary_separator').id))))
                    .fontSize(14 * this.uiScale).fontColor($r('app.color.muted'))
                }
              }.width('100%').alignItems(HorizontalAlign.Start).padding(12)
            }
          }, (term: VoiceTerm) => term.key)
        }.layoutWeight(1).width('100%').id('settings-dictionary-list')
        OptionRow({ settingsRow: true, label: $r('app.string.refresh'), control: 'dictionary-refresh', action: () => this.loadDictionary() })
      }
    }.width('100%').height('100%').padding(16)
  }

  @Builder
  choices() {
    if (this.picker === 'bubble') { BubblePicker() }
    else if (this.picker === 'dictionary') { this.dictionarySheet() }
    else if (this.picker === 'language') {
      Scroll() { this.interfaceChoices() }.id('language-choices').width('100%').height('100%').scrollBar(BarState.Auto)
    }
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
    List({ space: 24, scroller: this.scroller }) {
      ListItem() { this.identity() }
      this.valueGroup($r('app.string.settings_relay'), $r('app.string.settings_current_relay'), $r('app.string.settings_official_relay'), 'settings-relay')
      ListItem() {
        SettingsGroup({ title: $r('app.string.settings_version') }) {
          if (this.version) { this.valueRow($r('app.string.settings_current_version'), this.version, 'settings-version') }
          else { this.valueRow($r('app.string.settings_current_version'), '—', 'settings-version') }
        }
      }
      this.notifications()
      ListItem() {
        SettingsGroup({ title: $r('app.string.settings_appearance') }) {
          OptionRow({ settingsRow: true, selectValue: true, label: $r('app.string.settings_theme'), value: this.choiceLabel(this.mode),
            control: 'settings-theme', action: () => { this.picker = 'theme'; } })
          this.separator()
          OptionRow({ settingsRow: true, selectValue: true, label: $r('app.string.settings_font_size'), value: this.choiceLabel(this.uiSize),
            control: 'settings-font-size', action: () => { this.picker = 'interfaceTextSize'; } })
          this.separator()
          OptionRow({ settingsRow: true, selectValue: true, label: $r('app.string.settings_message_size'), value: this.choiceLabel(this.messageSize),
            control: 'settings-message-size', action: () => { this.picker = 'messageTextSize'; } })
          this.separator()
          OptionRow({ settingsRow: true, selectValue: true, label: $r('app.string.settings_bubble'), value: bubbleLabel(this.bubble),
            control: 'settings-bubble', action: () => { this.picker = 'bubble'; } })
        }
      }
      ListItem() {
        SettingsGroup({ title: $r('app.string.task_composer_preferences'), footer: $r('app.string.settings_prompt_hint') }) {
          Row() {
            Text($r('app.string.task_prompt_setting')).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
            Toggle({ type: ToggleType.Switch, isOn: this.prompts }).id('settings-prompt-switch').selectedColor($r('app.color.action'))
              .accessibilityText($r('app.string.task_prompt_setting')).onChange((value: boolean) => this.changePrompts(value))
          }.width('100%').constraintSize({ minHeight: 52 }).padding({ left: 16, right: 16 })
        }
      }
      ListItem() {
        SettingsGroup({ title: $r('app.string.settings_dictionary'), footer: $r('app.string.settings_dictionary_hint') }) {
          OptionRow({ settingsRow: true, label: $r('app.string.settings_dictionary_open'), control: 'settings-dictionary', action: () => { this.loadDictionary(); } })
        }
      }
      ListItem() {
        SettingsGroup({ title: $r('app.string.settings_language'), footer: $r('app.string.settings_language_hint') }) {
          OptionRow({ settingsRow: true, selectValue: true, label: $r('app.string.settings_app_language'), value: this.choiceLabel(this.language),
            control: 'settings-language', action: () => { this.picker = 'language'; } })
        }
      }
      ListItem() {
        SettingsGroup({ title: $r('app.string.settings_about') }) {
          OptionRow({ settingsRow: true, label: $r('app.string.settings_device_name'), value: this.selfName,
            control: 'settings-device-name', action: this.editDeviceName })
          if (deviceInfo.marketName || deviceInfo.productModel) {
            this.separator()
            this.valueRow($r('app.string.settings_phone_model'), deviceInfo.marketName || deviceInfo.productModel, 'settings-phone')
          }
          this.separator()
          this.valueRow($r('app.string.settings_system'), deviceInfo.osFullName, 'settings-os')
        }
      }
      ListItem() {
        SettingsGroup({ title: $r('app.string.settings_legal') }) {
          OptionRow({ settingsRow: true, label: $r('app.string.privacy'), action: this.openPrivacy, control: 'settings-privacy' })
          this.separator()
          OptionRow({ settingsRow: true, label: $r('app.string.settings_agreement'), action: this.openTerms, control: 'settings-agreement' })
        }
      }
      ListItem() {
        Button($r('app.string.sign_out'), { type: ButtonType.Normal }).id('settings-logout').width('100%')
          .constraintSize({ minHeight: 52 }).fontSize(16 * this.uiScale).fontColor($r('app.color.danger')).backgroundColor($r('app.color.panel'))
          .borderRadius(12).enabled(!this.busy).onClick(this.logout)
      }.padding({ left: 16, right: 16 })
    }.id('settings-scroll').width('100%').height('100%').scrollBar(BarState.Auto).contentStartOffset(4).contentEndOffset(12)
      .bindSheet(!!this.picker, this.choices(), { height: this.picker === 'bubble' || this.picker === 'language' || this.picker === 'dictionary' ? SheetSize.LARGE : SheetSize.FIT_CONTENT, dragBar: true, showClose: this.picker === 'bubble' || this.picker === 'dictionary',
        backgroundColor: $r('app.color.panel'), onWillDismiss: (event: DismissSheetAction) => { this.picker = ''; event.dismiss(); } })
  }
}


@Component
struct SettingsGroup {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop title: ResourceStr = '';
  @Prop footer: ResourceStr = '';
  footerId: string = '';
  @BuilderParam content: () => void;

  build() {
    Column({ space: 8 }) {
      Text(this.title).fontSize(14 * this.uiScale).lineHeight(20 * this.uiScale).fontWeight(FontWeight.Medium)
        .fontColor($r('app.color.muted')).width('100%').padding({ left: 4, right: 4 })
      Column() { this.content() }.width('100%').backgroundColor($r('app.color.panel'))
        .border({ width: '1px', color: $r('app.color.line'), radius: 14 }).clip(true)
      if (this.footer) {
        Text(this.footer).id(this.footerId).fontSize(14 * this.uiScale).lineHeight(20 * this.uiScale)
          .fontColor($r('app.color.muted')).width('100%').padding({ left: 4, right: 4 })
      }
    }.width('100%').padding({ left: 16, right: 16 })
  }
}
