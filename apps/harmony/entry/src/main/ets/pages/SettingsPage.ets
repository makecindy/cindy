import { bundleManager, common } from '@kit.AbilityKit';
import { deviceInfo } from '@kit.BasicServicesKit';
import {
  changeBooleanPreference,
  changeDisplayMode,
  changeInterfaceLanguage,
  changeClassicalScript,
  changeTextSize,
  ClassicalStyle,
  DisplayMode,
  InterfaceLanguage,
  interfaceLanguages,
  TextSizeChoice,
  textSizeChoices,
  WallpaperChoice,
} from '../services/interfacePreferences';
import { managementText } from '../services/homeManagement';
import { RelaySettingsSheet } from './RelaySettingsSheet';
import { ComputerSettingsSheet } from './ComputerSettingsSheet';
import { SettingsService } from '../services/settingsService';
import { BubblePicker, bubbleLabel } from './BubblePicker';
import {
  AccountDeletionSheet,
  DeveloperSettingsSheet,
  GiftCardSheet,
  ProviderSharesSheet,
  VoiceSettingsSheet,
  WallpaperSheet,
} from './SettingsSubpages';
import { DictionaryView, VoiceTerm } from '../services/workspace';
import { ChoiceRow, OptionRow } from './Controls';

@Component
export struct SettingsPage {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @StorageProp('interfaceLocale') private connectionLocale: string = 'zh-CN';
  scroller: Scroller = new Scroller();
  settingsService?: SettingsService;
  dictionary: () => Promise<DictionaryView> = async () => ({ rows: [], available: false });
  @StorageProp('colorBlindFriendly') private colorBlind: boolean = false;
  @StorageProp('appWallpaper') private wallpaper: WallpaperChoice = 'none';
  @StorageProp('classicalStyle') private classicalStyle: ClassicalStyle = 'traditional';
  @State private terms: VoiceTerm[] = [];
  @State private dictionaryBusy: boolean = false;
  @State private dictionaryAvailable: boolean = false;
  private dictionaryGeneration: number = 0;
  @Prop account: string = '';
  @Prop email: string = '';
  @Prop avatar: string = '';
  @Prop relay: string = '';
  @Prop @Watch('incomingRelay') relayInvitation: number = 0;
  @State private relayName: string = '';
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
  @State private colorRevision: number = 0;
  @StorageProp('displayMode') private mode: DisplayMode = 'system';
  @StorageProp('interfaceLanguage') private language: InterfaceLanguage = 'system';
  @StorageProp('interfaceTextSize') private uiSize: TextSizeChoice = 'system';
  @StorageProp('messageTextSize') private messageSize: TextSizeChoice = 'interface';
  @State private picker: string = '';
  @State private defaultPermission: string = '';
  private permissionRevision: number = 0;

  private permissionName(mode: string): Resource {
    return mode === 'auto' ? $r('app.string.composer_perm_auto') : mode === 'bypassPermissions' ?
      $r('app.string.composer_perm_bypass') : $r('app.string.permission_last');
  }

  private async setPermission(mode: string): Promise<void> {
    if (!this.settingsService || this.saving) return;
    this.permissionRevision++;
    this.saving = true;
    try {
      await this.settingsService.setDefaultPermission(mode);
      this.defaultPermission = mode;
      this.picker = '';
    } catch {
      this.getUIContext().getPromptAction().showToast({message:$r('app.string.settings_save_failed')});
    } finally { this.saving = false; }
  }
  @State private saving: boolean = false;
  private modes: DisplayMode[] = ['system', 'light', 'dark'];

  @Prop prompts: boolean = true;
  @State private promptRevision: number = 0;
  changePrompts: (enabled: boolean) => Promise<void> = async () => {};

  editDeviceName: () => void = () => {};
  changePreview: (enabled: boolean) => Promise<void> = async () => {};
  changePush: (enabled: boolean) => Promise<void> = async () => {};
  openNotifications: () => void = () => {};
  openSharedTasks: () => void = () => {};
  openPrivacy: () => void = () => {};
  openTerms: () => void = () => {};
  logout: () => void = () => {};

  private incomingRelay(): void {
    if (this.settingsService?.relays.invitation) this.picker = 'relay';
  }

  aboutToAppear(): void {
    const revision = ++this.permissionRevision;
    this.settingsService?.defaultPermission().then((value: string) => {
      if (revision === this.permissionRevision) this.defaultPermission = value;
    }).catch(() => { if (revision === this.permissionRevision) this.defaultPermission = 'unreadable'; });
    this.relayName = this.settingsService?.relays.name() || '';
    this.incomingRelay();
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
            Row().width(8).height(8).borderRadius(4).backgroundColor(this.relay === 'online' ? (this.colorBlind ? $r('app.color.accessible_done') : $r('app.color.status_awaiting')) : $r('app.color.line'))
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
      case 'push_task_only': return $r('app.string.feedback_push_task_only');
      case 'push_chat_only': return $r('app.string.feedback_push_chat_only');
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

  private pairedVersionSummary(): string {
    const hosts = this.settingsService ? this.settingsService.pairedDesktopVersions() : [];
    const withVer = hosts.filter(h => !!h.version);
    if (!withVer.length) return '—';
    return withVer.slice(0, 2).map(h => h.name + ' ' + h.version).join(' · ');
  }

  private wallpaperLabel(value: WallpaperChoice): Resource {
    switch (value) {
      case 'paper': return $r('app.string.wallpaper_paper');
      case 'mist': return $r('app.string.wallpaper_mist');
      case 'aurora': return $r('app.string.wallpaper_aurora');
      case 'dusk': return $r('app.string.wallpaper_dusk');
      default: return $r('app.string.wallpaper_none');
    }
  }

  private async toggleColorBlind(enabled: boolean): Promise<void> {
    const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
    if (this.saving || this.colorBlind === enabled) return;
    this.saving = true;
    try { await changeBooleanPreference(ctx, 'colorBlindFriendly', enabled); }
    catch { this.getUIContext().getPromptAction().showToast({ message: $r('app.string.settings_save_failed') }); }
    finally { this.saving = false; this.colorRevision++; }
  }

  private async pickClassicalStyle(style: ClassicalStyle): Promise<void> {
    const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
    if (this.saving) return;
    this.saving = true;
    try {
      await changeClassicalScript(ctx, style);
      this.picker = '';
    } catch { this.getUIContext().getPromptAction().showToast({ message: $r('app.string.settings_save_failed') }); }
    finally { this.saving = false; }
  }

  @Builder
  choices() {
    if (this.picker === 'bubble') { BubblePicker() }
    else if (this.picker === 'wallpaper') { WallpaperSheet() }
    else if (this.picker === 'relay') {
      RelaySettingsSheet({ api: this.settingsService?.relays, close: () => {
        this.relayName = this.settingsService?.relays.name() || '';
        this.picker = '';
      } })
    }
    else if (this.picker === 'mcp' || this.picker === 'global-voice') {
      ComputerSettingsSheet({ service: this.settingsService, mcp: this.picker === 'mcp' })
    }
    else if (this.picker === 'voice') { VoiceSettingsSheet({ service: this.settingsService, dictionary: this.dictionary }) }
    else if (this.picker === 'provider-shares') { ProviderSharesSheet({ service: this.settingsService }) }
    else if (this.picker === 'gift-card') { GiftCardSheet({ service: this.settingsService, close: () => { this.picker = ''; } }) }
    else if (this.picker === 'account-deletion') { AccountDeletionSheet({ service: this.settingsService, close: () => { this.picker = ''; } }) }
    else if (this.picker === 'developer') { DeveloperSettingsSheet({ service: this.settingsService }) }
    else if (this.picker === 'default-permission') {
      Column({space:4}) {
        Text($r('app.string.permission_default')).fontSize(18*this.uiScale).fontColor($r('app.color.ink'))
        ForEach(['','auto','bypassPermissions'], (mode:string) => {
          ChoiceRow({ label:this.permissionName(mode), group:'default-permission', control:'default-permission-'+(mode || 'last'),
            selected:this.defaultPermission === mode, action:()=>{this.setPermission(mode);} })
        }, (mode:string)=>mode || 'last')
      }.width('100%').padding(16)
    }
    else if (this.picker === 'classical') {
      Column({ space: 4 }) {
        Text($r('app.string.settings_classical_style')).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).margin({ bottom: 8 })
        ChoiceRow({ label: $r('app.string.classical_traditional'), group: 'classical', control: 'classical-traditional',
          selected: this.classicalStyle === 'traditional', action: () => { this.pickClassicalStyle('traditional'); } })
        ChoiceRow({ label: $r('app.string.classical_simplified'), group: 'classical', control: 'classical-simplified',
          selected: this.classicalStyle === 'simplified', action: () => { this.pickClassicalStyle('simplified'); } })
      }.width('100%').padding({ left: 16, right: 16, top: 8, bottom: 16 })
    }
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
      ListItem() {
        SettingsGroup({ title: $r('app.string.settings_relay') }) {
          OptionRow({ settingsRow: true, label: $r('app.string.settings_current_relay'),
            value: this.relayName || $r('app.string.settings_official_relay'), control: 'settings-relay',
            action: () => { this.picker = 'relay'; } })
        }
      }
      ListItem() {
        SettingsGroup({ title: $r('app.string.settings_version') }) {
          if (this.version) { this.valueRow($r('app.string.settings_current_version'), this.version, 'settings-version') }
          else { this.valueRow($r('app.string.settings_current_version'), '—', 'settings-version') }
          this.separator()
          this.valueRow($r('app.string.settings_paired_desktop_version'), this.pairedVersionSummary(), 'settings-paired-version')
        }
      }
      this.notifications()
      ListItem() {
        SettingsGroup({ title: $r('app.string.settings_collaboration_group') }) {
          OptionRow({ settingsRow: true, label: managementText(this.connectionLocale, 'mcp.title'), control: 'settings-mcp', action: () => { this.picker = 'mcp'; } })
          this.separator()
          OptionRow({ settingsRow: true, label: $r('app.string.guest_title'), control: 'settings-shared-tasks', action: this.openSharedTasks })
          this.separator()
          OptionRow({ settingsRow: true, label: $r('app.string.provider_shares_title'), control: 'settings-provider-shares', action: () => { this.picker = 'provider-shares'; } })
          this.separator()
          OptionRow({ settingsRow: true, label: $r('app.string.gift_card_title'), control: 'settings-gift-card', action: () => { this.picker = 'gift-card'; } })
        }
      }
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
          this.separator()
          OptionRow({ settingsRow: true, selectValue: true, label: $r('app.string.settings_wallpaper'), value: this.wallpaperLabel(this.wallpaper),
            control: 'settings-wallpaper', action: () => { this.picker = 'wallpaper'; } })
          this.separator()
          Row({ space: 12 }) {
            Text($r('app.string.settings_status_colors')).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
            ForEach([this.colorRevision], (_revision: number) => {
              Toggle({ type: ToggleType.Switch, isOn: this.colorBlind }).id('settings-colorblind-switch').selectedColor($r('app.color.action'))
                .enabled(!this.saving).accessibilityText($r('app.string.settings_status_colors'))
                .onChange((v: boolean) => { this.toggleColorBlind(v); })
            }, (rev: number) => rev.toString())
          }.width('100%').constraintSize({ minHeight: 52 }).padding({ left: 16, right: 16 })
        }
      }
      ListItem() {
        SettingsGroup({ title: $r('app.string.task_composer_preferences'), footer: $r('app.string.settings_prompt_hint') }) {
          OptionRow({settingsRow:true,label:$r('app.string.permission_default'), control:'new-permission',
            value:this.defaultPermission === 'unreadable' ? $r('app.string.retry') : this.permissionName(this.defaultPermission),
            action:()=>{this.picker='default-permission';} })
          Row() {
            Text($r('app.string.task_prompt_setting')).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
            ForEach([this.promptRevision], (_rev: number) => {
              Toggle({ type: ToggleType.Switch, isOn: this.prompts }).id('settings-prompt-switch').enabled(!this.busy && !this.saving)
                .selectedColor($r('app.color.action')).accessibilityText($r('app.string.task_prompt_setting'))
                .onChange(async (value: boolean) => {
                  if (value === this.prompts || this.busy || this.saving) return;
                  this.saving = true;
                  try { await this.changePrompts(value); }
                  catch { this.getUIContext().getPromptAction().showToast({ message: $r('app.string.settings_save_failed') }); }
                  finally { this.saving = false; this.promptRevision++; }
                })
            }, (rev: number) => rev.toString())
          }.width('100%').constraintSize({ minHeight: 52 }).padding({ left: 16, right: 16 })
        }
      }
      ListItem() {
        SettingsGroup({ title: $r('app.string.settings_voice') }) {
          OptionRow({ settingsRow: true, label: managementText(this.connectionLocale, 'callSettings.editGlobalVoice'), control: 'settings-global-voice', action: () => { this.picker = 'global-voice'; } })
          this.separator()
          OptionRow({ settingsRow: true, label: $r('app.string.settings_voice'), control: 'settings-voice', action: () => { this.picker = 'voice'; } })
        }
      }
      ListItem() {
        SettingsGroup({ title: $r('app.string.settings_language'), footer: $r('app.string.settings_language_hint') }) {
          OptionRow({ settingsRow: true, selectValue: true, label: $r('app.string.settings_app_language'), value: this.choiceLabel(this.language),
            control: 'settings-language', action: () => { this.picker = 'language'; } })
          if (this.language === 'lzh') {
            this.separator()
            OptionRow({ settingsRow: true, selectValue: true, label: $r('app.string.settings_classical_style'),
              value: this.classicalStyle === 'simplified' ? $r('app.string.classical_simplified') : $r('app.string.classical_traditional'),
              control: 'settings-classical', action: () => { this.picker = 'classical'; } })
          }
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
          this.separator()
          OptionRow({ settingsRow: true, label: $r('app.string.settings_developer'), control: 'settings-developer', action: () => { this.picker = 'developer'; } })
        }
      }
      ListItem() {
        SettingsGroup({ title: $r('app.string.settings_legal') }) {
          OptionRow({ settingsRow: true, label: $r('app.string.privacy'), action: this.openPrivacy, control: 'settings-privacy' })
          this.separator()
          OptionRow({ settingsRow: true, label: $r('app.string.settings_agreement'), action: this.openTerms, control: 'settings-agreement' })
          this.separator()
          this.valueRow($r('app.string.settings_filing_label'), $r('app.string.settings_filing_value'), 'settings-filing')
          this.separator()
          OptionRow({ settingsRow: true, label: $r('app.string.account_delete_title'), control: 'settings-delete-account', action: () => { this.picker = 'account-deletion'; } })
        }
      }
      ListItem() {
        Button($r('app.string.sign_out'), { type: ButtonType.Normal }).id('settings-logout').width('100%')
          .constraintSize({ minHeight: 52 }).fontSize(16 * this.uiScale).fontColor($r('app.color.danger')).backgroundColor($r('app.color.panel'))
          .borderRadius(12).enabled(!this.busy).onClick(this.logout)
      }.padding({ left: 16, right: 16 })
    }.id('settings-scroll').width('100%').height('100%').scrollBar(BarState.Auto).contentStartOffset(4).contentEndOffset(12)
      .bindSheet(!!this.picker, this.choices(), {
        height: ['bubble', 'language', 'dictionary', 'voice', 'global-voice', 'mcp', 'relay', 'provider-shares', 'account-deletion', 'developer', 'wallpaper'].includes(this.picker) ? SheetSize.LARGE : SheetSize.FIT_CONTENT,
        dragBar: true,
        showClose: ['bubble', 'dictionary', 'voice', 'global-voice', 'mcp', 'relay', 'provider-shares', 'account-deletion', 'developer', 'wallpaper', 'gift-card'].includes(this.picker),
        backgroundColor: $r('app.color.panel'),
        onWillDismiss: (event: DismissSheetAction) => { this.picker = ''; event.dismiss(); }
      })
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
