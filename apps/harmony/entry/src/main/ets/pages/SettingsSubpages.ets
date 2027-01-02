import { SpeakerSettings } from './SpeakerSettings';
import { managementText } from '../services/homeManagement';
import { AppWallpaper } from './AppWallpaper';
import { common } from '@kit.AbilityKit';
import { pasteboard } from '@kit.BasicServicesKit';
import { ChoiceRow, IconAction, OptionRow, PillAction } from './Controls';
import {
  changeBooleanPreference,
  changeStringPreference,
  WallpaperChoice,
  wallpaperChoices,
  WallpaperMotion,
} from '../services/interfacePreferences';
import {
  DeletionAvailability,
  DeletionChallenge,
  DiagnosticRow,
  GiftCardPreview,
  GiftCardRedeemOutcome,
  OnlineHostItem,
  ProviderShareGroup,
  ProviderShareItem,
  ProviderShareMember,
  ProviderSharePicker,
  ProviderShareRequest,
  UnusedShareLink,
  shareExpiry,
  SettingsService,
  ShareableProvider,
} from '../services/settingsService';
import { DictionaryView, VoiceTerm } from '../services/workspace';

@Component
export struct AccountDeletionSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  service?: SettingsService;
  close: () => void = () => {};
  @State private loading: boolean = true;
  @State private busy: boolean = false;
  @State private availability?: DeletionAvailability = undefined;
  @State private challenge?: DeletionChallenge = undefined;
  @State private code: string = '';
  @State private acknowledged: boolean = false;
  @State private failure: string = '';

  aboutToAppear(): void {
    this.checkAvailability();
  }

  private async checkAvailability(): Promise<void> {
    if (!this.service) return;
    this.loading = true;
    this.failure = '';
    try {
      this.availability = await this.service.accountDeletionAvailability();
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.loading = false;
    }
  }

  private async sendCode(): Promise<void> {
    if (!this.service || this.busy) return;
    this.busy = true;
    this.failure = '';
    try {
      this.challenge = await this.service.requestAccountDeletionChallenge();
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  private async confirmDelete(): Promise<void> {
    if (!this.service || !this.challenge || this.busy || !this.acknowledged || this.code.trim().length < 4) return;
    this.busy = true;
    this.failure = '';
    try {
      await this.service.confirmAccountDeletion(this.challenge.challengeId, this.challenge.receiptToken, this.code.trim());
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.account_delete_done') });
      this.close();
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  build() {
    Scroll() {
      Column({ space: 14 }) {
        Text($r('app.string.account_delete_title')).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).width('100%').constraintSize({ minHeight: 44 }).padding({ right: 56 })
        Text($r('app.string.account_delete_warning')).fontSize(14 * this.uiScale).lineHeight(20 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
        if (this.failure) {
          Text(this.failure).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%')
        }
        if (this.loading) {
          LoadingProgress().width(24).height(24)
        } else if (this.availability && !this.availability.available) {
          Text(this.availability.reason || $r('app.string.account_delete_unavailable'))
            .fontSize(14 * this.uiScale).fontColor($r('app.color.danger')).width('100%')
          PillAction({ label: $r('app.string.retry'), onTap: () => this.checkAvailability() })
        } else if (!this.challenge) {
          if (this.availability?.maskedTarget) {
            Text($r('app.string.account_delete_target', this.availability.maskedTarget))
              .fontSize(14 * this.uiScale).fontColor($r('app.color.ink')).width('100%')
          }
          PillAction({
            label: $r('app.string.account_delete_send_code'),
            prominent: true,
            available: !this.busy,
            onTap: () => this.sendCode(),
          }).id('account-delete-send-code')
        } else {
          if (this.challenge.maskedTarget) {
            Text($r('app.string.account_delete_code_sent', this.challenge.maskedTarget))
              .fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
          }
          TextInput({ text: this.code, placeholder: $r('app.string.account_delete_code_placeholder') })
            .id('account-delete-code').type(InputType.Number).maxLength(6).fontSize(16 * this.uiScale)
            .fontColor($r('app.color.ink')).backgroundColor($r('app.color.chip'))
            .onChange((v: string) => { this.code = v; })
          Row({ space: 8 }) {
            Checkbox({ name: 'ack' }).select(this.acknowledged).selectedColor($r('app.color.danger'))
              .onChange((v: boolean) => { this.acknowledged = v; }).id('account-delete-ack')
            Text($r('app.string.account_delete_ack')).fontSize(13 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
          }.width('100%')
          Button($r('app.string.account_delete_confirm_btn'), { type: ButtonType.Normal })
            .id('account-delete-confirm').width('100%').constraintSize({ minHeight: 48 }).borderRadius(12)
            .fontSize(15 * this.uiScale).fontColor($r('app.color.on_action')).backgroundColor($r('app.color.danger'))
            .enabled(!this.busy && this.acknowledged && this.code.trim().length >= 4)
            .onClick(() => this.confirmDelete())
        }
      }.width('100%').padding(16)
    }.width('100%').height('100%').align(Alignment.Top)
  }
}

@Component
export struct GiftCardSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  service?: SettingsService;
  close: () => void = () => {};
  @State private code: string = '';
  @State private busy: boolean = false;
  @State private preview?: GiftCardPreview = undefined;
  @State private outcome?: GiftCardRedeemOutcome = undefined;
  @State private failure: string = '';

  private async checkCode(): Promise<void> {
    if (!this.service || this.busy || !this.code.trim()) return;
    this.busy = true;
    this.failure = '';
    this.outcome = undefined;
    try {
      this.preview = await this.service.previewGiftCard(this.code.trim());
    } catch (e) {
      this.preview = undefined;
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  private async redeem(): Promise<void> {
    if (!this.service || this.busy || !this.code.trim()) return;
    this.busy = true;
    this.failure = '';
    try {
      const outcome = await this.service.redeemGiftCard(this.code.trim());
      this.outcome = outcome;
      if (outcome.state === 'PENDING') {
        this.getUIContext().getPromptAction().showToast({ message: outcome.title || outcome.message });
      } else {
        this.getUIContext().getPromptAction().showToast({
          message: outcome.title || outcome.message || $r('app.string.gift_card_redeemed'),
        });
        this.close();
      }
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  build() {
    Column({ space: 12 }) {
      Text($r('app.string.gift_card_title')).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).width('100%')
      Text($r('app.string.gift_card_hint')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
      TextInput({ text: this.code, placeholder: $r('app.string.gift_card_placeholder') })
        .id('gift-card-input').fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).backgroundColor($r('app.color.chip'))
        .onChange((v: string) => { this.code = v; this.preview = undefined; this.outcome = undefined; })
      if (this.failure) {
        Text(this.failure).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%')
      }
      if (this.outcome && this.outcome.state === 'PENDING') {
        Column({ space: 4 }) {
          Text(this.outcome.title).fontSize(15 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).width('100%')
          if (this.outcome.message) {
            Text(this.outcome.message).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
          }
        }.width('100%').padding(12).backgroundColor($r('app.color.chip')).borderRadius(12)
      }
      if (this.preview) {
        Column({ space: 4 }) {
          Text(this.preview.title).fontSize(15 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).width('100%')
          if (this.preview.amountLabel) {
            Text(this.preview.amountLabel).fontSize(14 * this.uiScale).fontColor($r('app.color.action')).width('100%')
          }
          if (this.preview.note) {
            Text(this.preview.note).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
          }
        }.width('100%').padding(12).backgroundColor($r('app.color.chip')).borderRadius(12)
      }
      Row({ space: 8 }) {
        PillAction({ label: $r('app.string.gift_card_preview'), available: !this.busy && !!this.code.trim(), onTap: () => this.checkCode() })
        PillAction({ label: $r('app.string.gift_card_redeem'), prominent: true, available: !this.busy && !!this.code.trim() && !this.outcome, onTap: () => this.redeem() }).id('gift-card-redeem')
      }.width('100%')
    }.width('100%').padding(16)
  }
}

@Component
export struct WallpaperSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @StorageProp('appWallpaper') private selected: WallpaperChoice = 'none';
  @StorageProp('wallpaperMotion') private motion: WallpaperMotion = 'subtle';
  @State private saving: boolean = false;

  private labelFor(choice: WallpaperChoice): Resource {
    switch (choice) {
      case 'paper': return $r('app.string.wallpaper_paper');
      case 'mist': return $r('app.string.wallpaper_mist');
      case 'aurora': return $r('app.string.wallpaper_aurora');
      case 'dusk': return $r('app.string.wallpaper_dusk');
      default: return $r('app.string.wallpaper_none');
    }
  }

  private async pickWallpaper(choice: WallpaperChoice): Promise<void> {
    if (this.saving) return;
    this.saving = true;
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      await changeStringPreference(ctx, 'appWallpaper', 'none', choice);
    } catch {
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.settings_save_failed') });
    } finally {
      this.saving = false;
    }
  }

  private async pickMotion(next: WallpaperMotion): Promise<void> {
    if (this.saving) return;
    this.saving = true;
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      await changeStringPreference(ctx, 'wallpaperMotion', 'subtle', next);
    } catch {
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.settings_save_failed') });
    } finally {
      this.saving = false;
    }
  }

  build() {
    Scroll() {
      Column({ space: 8 }) {
        Text($r('app.string.settings_wallpaper')).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).width('100%').constraintSize({ minHeight: 44 }).padding({ right: 56 }).margin({ bottom: 4 })
        AppWallpaper().width('100%').height(104).borderRadius(12).clip(true)
        ForEach(wallpaperChoices, (choice: WallpaperChoice) => {
          ChoiceRow({
            label: this.labelFor(choice),
            group: 'wallpaper',
            control: 'wallpaper-' + choice,
            selected: this.selected === choice,
            available: !this.saving,
            action: () => { this.pickWallpaper(choice); },
          })
        }, (choice: WallpaperChoice) => choice)
        if (this.selected !== 'none') {
          Divider().strokeWidth('1px').color($r('app.color.line')).margin({ top: 6, bottom: 6 })
          Text($r('app.string.wallpaper_motion')).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted')).width('100%')
          ChoiceRow({ label: $r('app.string.wallpaper_motion_subtle'), group: 'wallpaper-motion', control: 'wallpaper-subtle',
            selected: this.motion === 'subtle', available: !this.saving, action: () => { this.pickMotion('subtle'); } })
          ChoiceRow({ label: $r('app.string.wallpaper_motion_still'), group: 'wallpaper-motion', control: 'wallpaper-still',
            selected: this.motion === 'still', available: !this.saving, action: () => { this.pickMotion('still'); } })
        }
      }.width('100%').padding(16)
    }.width('100%').height('100%').align(Alignment.Top)
  }
}

@Component
export struct VoiceSettingsSheet {
  @StorageProp('interfaceLocale') private speakerLocale:string='zh-CN';
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @StorageProp('voiceAutoSend') private autoSend: boolean = false;
  @State private search: string = '';
  @State private changingSend: boolean = false;
  @State private sendRevision: number = 0;
  service?: SettingsService;
  dictionary: () => Promise<DictionaryView> = async () => ({ rows: [], available: false });
  @State private subpage: string = 'main';
  @State private terms: VoiceTerm[] = [];
  @State private dictBusy: boolean = false;
  @State private dictAvailable: boolean = false;
  @State private targetHostId: string = '';
  @State private hosts: OnlineHostItem[] = [];
  @State private editingOriginal: string = '';
  @State private termText: string = '';
  @State private aliasesText: string = '';
  @State private failure: string = '';

  aboutToAppear(): void {
    this.hosts = this.service ? this.service.onlineHosts() : [];
    if (this.hosts.length && !this.targetHostId) this.targetHostId = this.hosts[0].id;
  }

  private matchingTerms(): VoiceTerm[] {
    const query = this.search.trim().toLowerCase();
    return query ? this.terms.filter((term: VoiceTerm) => term.text.toLowerCase().includes(query) ||
      term.aliases.some((alias: string) => alias.toLowerCase().includes(query))) : this.terms;
  }

  private async openDictionary(): Promise<void> {
    if (this.dictBusy) return;
    this.subpage = 'dictionary';
    this.hosts = this.service ? this.service.onlineHosts() : [];
    if (this.hosts.length && !this.hosts.some((h: OnlineHostItem) => h.id === this.targetHostId)) {
      this.targetHostId = this.hosts[0].id;
    }
    this.dictBusy = true;
    this.failure = '';
    try {
      const res = await this.dictionary();
      this.terms = res.rows;
      this.dictAvailable = res.available;
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.dictBusy = false;
    }
  }

  private async saveTerm(): Promise<void> {
    if (!this.service || this.dictBusy || !this.termText.trim()) return;
    this.dictBusy = true;
    this.failure = '';
    try {
      const aliases = this.aliasesText.split(/[,，、\n]/).map((s: string) => s.trim()).filter((s: string) => !!s);
      const res = await this.service.mutateVoiceDictionary(this.targetHostId, {
        action: this.editingOriginal ? 'edit' : 'add',
        text: this.termText.trim(),
        originalText: this.editingOriginal || undefined,
        aliases,
      });
      this.terms = res.rows;
      this.dictAvailable = res.available;
      this.editingOriginal = '';
      this.termText = '';
      this.aliasesText = '';
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.dictBusy = false;
    }
  }

  private async removeTerm(term: VoiceTerm): Promise<void> {
    if (!this.service || this.dictBusy) return;
    this.dictBusy = true;
    this.failure = '';
    try {
      const res = await this.service.mutateVoiceDictionary(this.targetHostId, {
        action: 'delete',
        originalText: term.text,
      });
      this.terms = res.rows;
      this.dictAvailable = res.available;
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.dictBusy = false;
    }
  }

  private async changeSend(value: boolean): Promise<void> {
    if (this.changingSend || this.autoSend === value) return;
    this.changingSend = true;
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      await changeBooleanPreference(ctx, 'voiceAutoSend', value);
    } catch {
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.settings_save_failed') });
    } finally {
      this.changingSend = false;
      this.sendRevision++;
    }
  }

  build() {
    Column({ space: 8 }) {
      Row({ space: 8 }) {
        if (this.subpage !== 'main') {
          IconAction({ icon: $r('sys.symbol.chevron_left'), label: $r('app.string.back'), controlId: 'voice-sub-back',
            onTap: () => { this.subpage = 'main'; this.failure = ''; } })
        }
        Text(
          this.subpage === 'speaker' ? managementText(this.speakerLocale,'speakerFilter.title') :
          this.subpage === 'dictionary' ? $r('app.string.settings_dictionary') :
          $r('app.string.settings_voice')
        ).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).layoutWeight(1)
      }.width('100%').constraintSize({ minHeight: 44 }).padding({ right: 56 })

      if (this.failure) {
        Text(this.failure).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%')
      }

      if (this.subpage === 'main') {
        Scroll() {
          Column({ space: 8 }) {
            Row({ space: 12 }) {
              Text($r('app.string.voice_auto_send')).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
              ForEach([this.sendRevision], (_revision: number) => {
                Toggle({ type: ToggleType.Switch, isOn: this.autoSend }).id('voice-auto-send').selectedColor($r('app.color.action'))
                  .accessibilityText($r('app.string.voice_auto_send')).enabled(!this.changingSend)
                  .onChange((v: boolean) => { this.changeSend(v); })
              }, (rev: number) => rev.toString())
            }.width('100%').constraintSize({ minHeight: 50 })
            Divider().strokeWidth('1px').color($r('app.color.line'))
            Row({ space: 12 }) {
              Text($r('app.string.voice_language')).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
              Text($r('app.string.settings_chinese')).fontSize(16 * this.uiScale).fontColor($r('app.color.muted'))
            }.id('voice-lang-row').width('100%').constraintSize({ minHeight: 50 })
            if (this.service?.speaker.supported()) {
              Divider().strokeWidth('1px').color($r('app.color.line'))
              OptionRow({label:managementText(this.speakerLocale,'speakerFilter.title'),value:'',control:'voice-speaker-filter',
                action:()=>{this.subpage='speaker';}})
            }
            Divider().strokeWidth('1px').color($r('app.color.line'))
            OptionRow({ label: $r('app.string.settings_dictionary'), value: '', control: 'voice-dict-row',
              action: () => { this.openDictionary(); } })
          }.width('100%')
        }.layoutWeight(1).width('100%').align(Alignment.Top)
      } else if (this.subpage === 'speaker' && this.service) {
        SpeakerSettings({speaker:this.service.speaker,locale:this.speakerLocale})
      } else if (this.subpage === 'dictionary') {
        Row({ space: 8 }) {
          Search({ value: this.search, placeholder: $r('app.string.search') }).layoutWeight(1)
            .id('voice-dict-search').onChange((value: string) => { this.search = value; })
          IconAction({ icon: $r('sys.symbol.arrow_clockwise'), label: $r('app.string.refresh'),
            controlId: 'voice-dict-refresh', available: !this.dictBusy, onTap: () => { this.openDictionary(); } })
        }.width('100%')
        if (this.hosts.length > 1) {
          Scroll() {
            Row({ space: 8 }) {
              ForEach(this.hosts, (h: OnlineHostItem) => {
                Button(h.name, { type: ButtonType.Capsule }).height(34).fontSize(13 * this.uiScale)
                  .fontColor(this.targetHostId === h.id ? $r('app.color.on_action') : $r('app.color.ink'))
                  .backgroundColor(this.targetHostId === h.id ? $r('app.color.action') : $r('app.color.chip'))
                  .onClick(() => { this.targetHostId = h.id; })
              }, (h: OnlineHostItem) => h.id)
            }
          }.scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Off).width('100%')
        }
        Column({ space: 6 }) {
          TextInput({ text: this.termText, placeholder: $r('app.string.voice_dict_term_placeholder') })
            .id('voice-dict-term').fontSize(15 * this.uiScale).fontColor($r('app.color.ink')).backgroundColor($r('app.color.chip'))
            .onChange((v: string) => { this.termText = v; })
          TextInput({ text: this.aliasesText, placeholder: $r('app.string.voice_dict_aliases_placeholder') })
            .id('voice-dict-aliases').fontSize(14 * this.uiScale).fontColor($r('app.color.ink')).backgroundColor($r('app.color.chip'))
            .onChange((v: string) => { this.aliasesText = v; })
          Row({ space: 8 }) {
            if (this.editingOriginal) {
              PillAction({ label: $r('app.string.cancel'), available: !this.dictBusy, onTap: () => {
                this.editingOriginal = ''; this.termText = ''; this.aliasesText = '';
              } })
            }
            PillAction({ label: this.editingOriginal ? $r('app.string.save') : $r('app.string.voice_dict_add'),
              prominent: true, available: !this.dictBusy && !!this.termText.trim() && this.hosts.length > 0,
              onTap: () => this.saveTerm() }).id('voice-dict-save')
          }.width('100%')
        }.width('100%')
        if (this.dictBusy) {
          LoadingProgress().width(24).height(24).margin(8)
        } else {
          List() {
            if (!this.matchingTerms().length) {
              ListItem() {
                Text(this.dictAvailable ? $r('app.string.settings_dictionary_count', 0) : $r('app.string.settings_dictionary_unavailable'))
                  .fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).padding(12)
              }
            }
            ForEach(this.matchingTerms(), (term: VoiceTerm) => {
              ListItem() {
                Row({ space: 8 }) {
                  Column({ space: 2 }) {
                    Text(term.text).fontSize(15 * this.uiScale).fontColor($r('app.color.ink')).width('100%')
                    if (term.aliases.length) {
                      Text($r('app.string.settings_dictionary_aliases', term.aliases.join('、')))
                        .fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
                    }
                  }.layoutWeight(1)
                  IconAction({ icon: $r('sys.symbol.square_and_pencil'), label: $r('app.string.rename'), controlId: 'dict-edit-' + term.key,
                    available: !this.dictBusy && this.hosts.length > 0, onTap: () => {
                      this.editingOriginal = term.text;
                      this.termText = term.text;
                      this.aliasesText = term.aliases.join('、');
                    } })
                  IconAction({ icon: $r('sys.symbol.trash'), label: $r('app.string.remove_file', term.text), controlId: 'dict-del-' + term.key,
                    available: !this.dictBusy && this.hosts.length > 0, onTap: () => this.removeTerm(term) })
                }.width('100%').padding({ top: 6, bottom: 6 })
              }
            }, (term: VoiceTerm) => term.key + ':' + term.aliases.join(','))
          }.layoutWeight(1).width('100%').id('settings-dictionary-list')
        }
      }
    }.width('100%').height('100%').padding(16)
  }
}

@Component
export struct ProviderSharesSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  service?: SettingsService;
  @State private subpage: string = 'list';
  @State private loading: boolean = true;
  @State private busy: boolean = false;
  @State private groups: ProviderShareGroup[] = [];
  @State private listRevision: number = 0;
  @State private selectedShare?: ProviderShareItem = undefined;
  @State private pickDeviceId: string = '';
  @State private pickDeviceName: string = '';
  @State private providers: ShareableProvider[] = [];
  @StorageProp('interfaceLocale') private locale: string = 'zh-CN';
  @State private createdLink: string = '';
  @State private createdExpiry: number = 0;
  @State private now: number = Date.now();
  private timer: number = -1;
  @State private failure: string = '';
  @State private readFailure: string = '';
  private picker?: ProviderSharePicker;

  private ensurePicker(): ProviderSharePicker | undefined {
    if (!this.picker && this.service) this.picker = this.service.createProviderSharePicker();
    return this.picker;
  }

  aboutToAppear(): void {
    this.loadList();
  }

  private watchExpiry(visible: boolean): void {
    clearInterval(this.timer);
    if (!visible) return;
    this.now = Date.now();
    this.timer = setInterval(() => {
      if ((this.subpage === 'detail' && this.selectedShare?.links.length) ||
          (this.subpage === 'pick' && this.createdExpiry > this.now)) this.now = Date.now();
    }, 1000);
  }

  aboutToDisappear(): void {
    this.picker?.dispose();
    this.picker = undefined;
    clearInterval(this.timer);
    this.selectedShare = undefined;
  }

  private createdLabel(link: UnusedShareLink): string {
    return managementText(this.locale, 'providerShare.manage.link.createdAt', { time: new Date(link.createdAt).toLocaleString(this.locale) });
  }

  private confirmRevoke(link: UnusedShareLink): void {
    const share = this.selectedShare;
    if (!share || this.busy || this.loading) return;
    const revoke = managementText(this.locale, 'providerShare.manage.link.revoke');
    this.getUIContext().showAlertDialog({
      title: revoke,
      message: share.providerName + '\n' + this.createdLabel(link),
      primaryButton: { value: $r('app.string.cancel'), action: () => {} },
      secondaryButton: { value: revoke, action: () => {
        if (this.subpage === 'detail' && this.selectedShare === share) this.revokeLink(share, link);
      } }
    });
  }

  private async revokeLink(share: ProviderShareItem, link: UnusedShareLink): Promise<void> {
    if (!this.service || this.busy || this.loading || link.expiresAt <= Date.now()) return;
    this.busy = true;
    this.failure = '';
    try {
      await this.service.revokeProviderShareLink(share.deviceId, link.linkId);
      share.links = share.links.filter((item: UnusedShareLink) => item.linkId !== link.linkId);
      this.getUIContext().getPromptAction().showToast({ message: managementText(this.locale, 'providerShare.manage.link.revoked') });
      await this.loadList();
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  private async loadList(): Promise<void> {
    if (!this.service) return;
    this.loading = true;
    this.failure = '';
    try {
      const groups: ProviderShareGroup[] = await this.service.listProviderShares();
      this.groups = groups
        .map((g: ProviderShareGroup): ProviderShareGroup =>
          g.error ? (this.groups.find((old: ProviderShareGroup) => old.deviceId === g.deviceId) || g) : g)
        .filter((g: ProviderShareGroup) => !g.error);
      this.listRevision++;
      this.readFailure = groups.filter((g: ProviderShareGroup) => !!g.error)
        .map((g: ProviderShareGroup) => g.deviceName + ': ' + g.error).join('\n');
      if (this.selectedShare) {
        const sid = this.selectedShare.shareId;
        const did = this.selectedShare.deviceId;
        const refreshed = this.groups.find((g: ProviderShareGroup) => g.deviceId === did)?.shares.find((s: ProviderShareItem) => s.shareId === sid);
        this.selectedShare = refreshed;
        if (!refreshed && this.subpage === 'detail') this.subpage = 'list';
      }
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.loading = false;
    }
  }

  private async openPick(group: ProviderShareGroup): Promise<void> {
    const picker = this.ensurePicker();
    if (!picker) return;
    this.pickDeviceId = group.deviceId;
    this.pickDeviceName = group.deviceName;
    this.providers = [];
    this.createdLink = '';
    this.createdExpiry = 0;
    this.subpage = 'pick';
    this.busy = true;
    this.failure = '';
    const res = await picker.load(group.deviceId);
    if (!res.current) return;
    this.providers = res.providers;
    this.failure = res.error;
    this.busy = false;
  }

  private async createLink(providerId: string): Promise<void> {
    const picker = this.ensurePicker();
    if (!picker || this.busy || !this.pickDeviceId) return;
    this.busy = true;
    this.failure = '';
    const res = await picker.createLink(this.pickDeviceId, providerId, {
      onLink: (link: string, expiresAt: number) => {
        this.now = Date.now();
        this.createdLink = link;
        this.createdExpiry = expiresAt;
      },
      copyLink: (link: string) => pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, link)),
      onCopied: () => { this.getUIContext().getPromptAction().showToast({ message: $r('app.string.copied') }); },
      refresh: () => this.loadList(),
    });
    if (!res.current) return;
    if (res.error) this.failure = res.error;
    this.busy = false;
  }

  private async decideRequest(req: ProviderShareRequest, decision: 'approve' | 'reject'): Promise<void> {
    if (!this.service || !this.selectedShare || this.busy) return;
    this.busy = true;
    this.failure = '';
    try {
      await this.service.decideProviderShareRequest(this.selectedShare.deviceId, req.id, decision);
      await this.loadList();
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  private async updateMember(member: ProviderShareMember, action: 'pause-member' | 'resume-member' | 'remove-member'): Promise<void> {
    if (!this.service || !this.selectedShare || this.busy) return;
    this.busy = true;
    this.failure = '';
    try {
      await this.service.updateProviderShareMember(this.selectedShare.deviceId, this.selectedShare.shareId, member.id, action);
      await this.loadList();
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  build() {
    Column({ space: 8 }) {
      Row({ space: 8 }) {
        if (this.subpage !== 'list') {
          IconAction({ icon: $r('sys.symbol.chevron_left'), label: $r('app.string.back'), controlId: 'pshare-back',
            onTap: () => {
              if (this.subpage === 'pick') {
                if (this.picker?.cancel()) this.busy = false;
                this.providers = [];
                this.createdLink = '';
                this.createdExpiry = 0;
              }
              this.subpage = 'list';
              this.failure = '';
            } })
        }
        Text(
          this.subpage === 'detail' ? (this.selectedShare?.providerName || $r('app.string.provider_shares_title')) :
          this.subpage === 'pick' ? $r('app.string.provider_shares_pick') :
          $r('app.string.provider_shares_title')
        ).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).layoutWeight(1)
        IconAction({ icon: $r('sys.symbol.arrow_clockwise'), label: $r('app.string.refresh'), controlId: 'pshare-refresh',
          available: !this.loading && !this.busy, onTap: () => this.loadList() })
      }.width('100%').padding({ right: 56 })

      if (this.failure) {
        Text(this.failure).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%')
      }
      if (this.readFailure && this.subpage !== 'pick') {
        Text(this.readFailure).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%')
      }

      if (this.loading && !this.groups.length) {
        LoadingProgress().width(24).height(24).margin(12)
      } else if (this.subpage === 'list') {
        Scroll() {
          Column({ space: 14 }) {
            if (!this.groups.length && !this.readFailure) {
              Text($r('app.string.provider_shares_empty')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).padding(12)
            }
            ForEach(this.groups, (group: ProviderShareGroup) => {
              Column({ space: 6 }) {
                Text(group.deviceName).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted')).width('100%')
                if (group.unsupported) {
                  Text($r('app.string.provider_shares_needs_update')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
                } else {
                  ForEach(group.shares, (share: ProviderShareItem) => {
                    OptionRow({
                      label: share.providerName,
                      value: share.requests.length ? String(share.requests.length) : String(share.members.length),
                      control: 'pshare-' + share.shareId,
                      action: () => { this.selectedShare = share; this.subpage = 'detail'; },
                    })
                  }, (share: ProviderShareItem) => share.shareId)
                  OptionRow({
                    label: $r('app.string.provider_shares_add'),
                    value: '',
                    leadingIcon: $r('sys.symbol.plus'),
                    control: 'pshare-add-' + group.deviceId,
                    action: () => { this.openPick(group); },
                  })
                }
              }.width('100%').padding(12).backgroundColor($r('app.color.chip')).borderRadius(12)
            }, (group: ProviderShareGroup) => group.deviceId + ':' + this.listRevision)
          }.width('100%')
        }.layoutWeight(1).width('100%').align(Alignment.Top)
      } else if (this.subpage === 'pick') {
        Scroll() {
          Column({ space: 8 }) {
            Text(this.pickDeviceName).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
            if (this.createdExpiry) {
              Text(shareExpiry(this.locale, this.createdExpiry - this.now)).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
            }
            if (this.createdLink && (!this.createdExpiry || this.createdExpiry > this.now)) {
              Text(this.createdLink).fontSize(13 * this.uiScale).fontFamily('monospace').fontColor($r('app.color.ink'))
                .copyOption(CopyOptions.InApp).width('100%').padding(10).backgroundColor($r('app.color.chip')).borderRadius(8)
            }
            if (this.busy && !this.providers.length) {
              LoadingProgress().width(24).height(24)
            } else if (!this.providers.length) {
              Text($r('app.string.provider_shares_none')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).padding(8)
            } else {
              ForEach(this.providers, (p: ShareableProvider) => {
                OptionRow({ label: p.name, value: '', control: 'pshare-pick-' + p.id,
                  action: () => { this.createLink(p.id); } })
              }, (p: ShareableProvider) => p.id)
            }
          }.width('100%')
        }.layoutWeight(1).width('100%').align(Alignment.Top)
      } else if (this.subpage === 'detail' && this.selectedShare) {
        Scroll() {
          Column({ space: 12 }) {
            Text(this.selectedShare.deviceName + ' · ' + this.selectedShare.providerName)
              .fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
            if (this.selectedShare.links.length) {
              Text(managementText(this.locale, 'providerShare.manage.link.unusedTitle'))
                .fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).width('100%')
              ForEach(this.selectedShare.links, (link: UnusedShareLink) => {
                Row({ space: 8 }) {
                  Column({ space: 2 }) {
                    Text(this.createdLabel(link)).fontSize(15 * this.uiScale).fontColor($r('app.color.ink'))
                    Text(shareExpiry(this.locale, link.expiresAt - this.now)).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
                  }.layoutWeight(1).alignItems(HorizontalAlign.Start)
                  if (link.expiresAt > this.now) {
                    PillAction({ label: managementText(this.locale, 'providerShare.manage.link.revoke'),
                      available: !this.busy && !this.loading, onTap: () => this.confirmRevoke(link) })
                  }
                }.width('100%')
              }, (link: UnusedShareLink) => link.linkId)
            }
            if (this.selectedShare.requests.length) {
              Text($r('app.string.provider_shares_requests')).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).width('100%')
              ForEach(this.selectedShare.requests, (req: ProviderShareRequest) => {
                Row({ space: 8 }) {
                  Column({ space: 2 }) {
                    Text(req.name).fontSize(15 * this.uiScale).fontColor($r('app.color.ink'))
                    if (req.pairingCode) { Text(req.pairingCode).fontSize(12 * this.uiScale).fontFamily('monospace').fontColor($r('app.color.muted')) }
                  }.layoutWeight(1).alignItems(HorizontalAlign.Start)
                  PillAction({ label: $r('app.string.reject'), available: !this.busy, onTap: () => this.decideRequest(req, 'reject') })
                  PillAction({ label: $r('app.string.approve'), prominent: true, available: !this.busy, onTap: () => this.decideRequest(req, 'approve') })
                }.width('100%')
              }, (req: ProviderShareRequest) => req.id)
            }
            Divider().strokeWidth('1px').color($r('app.color.line'))
            Text($r('app.string.guest_members', this.selectedShare.members.length))
              .fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted')).width('100%')
            ForEach(this.selectedShare.members, (m: ProviderShareMember) => {
              Row({ space: 8 }) {
                Column({ space: 2 }) {
                  Text(m.name).fontSize(15 * this.uiScale).fontColor($r('app.color.ink'))
                  Text(m.status).fontSize(12 * this.uiScale).fontColor($r('app.color.muted'))
                }.layoutWeight(1).alignItems(HorizontalAlign.Start)
                PillAction({
                  label: m.status === 'paused' ? $r('app.string.resume') : $r('app.string.pause'),
                  available: !this.busy,
                  onTap: () => this.updateMember(m, m.status === 'paused' ? 'resume-member' : 'pause-member'),
                })
                IconAction({ icon: $r('sys.symbol.xmark'), label: $r('app.string.session_share_remove', m.name),
                  controlId: 'pshare-rm-' + m.id, available: !this.busy,
                  onTap: () => this.updateMember(m, 'remove-member') })
              }.width('100%')
            }, (m: ProviderShareMember) => m.id + ':' + m.status + ':' + m.name)
          }.width('100%')
        }.layoutWeight(1).width('100%').align(Alignment.Top)
      }
    }.width('100%').height('100%').padding(16)
      .onVisibleAreaChange([0], (visible: boolean) => this.watchExpiry(visible))
  }
}

@Component
export struct DeveloperSettingsSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @StorageProp('diagnosticsEnabled') private diagEnabled: boolean = false;
  service?: SettingsService;
  @State private rows: DiagnosticRow[] = [];
  @State private log: string = '';
  @State private toggleRevision: number = 0;
  @StorageProp('interfaceLocale') private locale: string = 'zh-CN';
  @State private busy: boolean = false;

  aboutToAppear(): void {
    this.rows = this.service ? this.service.diagnosticSummary() : [];
    this.log = this.service?.diagnosticLog() || '';
  }

  private async copyValue(value: string): Promise<void> {
    await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, value));
    this.getUIContext().getPromptAction().showToast({ message: $r('app.string.copied') });
  }

  private async toggleDiagnostics(v: boolean): Promise<void> {
    const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
    if (this.busy || this.diagEnabled === v) return;
    this.busy = true;
    try {
      await changeBooleanPreference(ctx, 'diagnosticsEnabled', v);
      this.service?.setDiagnostics(v);
      this.log = this.service?.diagnosticLog() || '';
    } catch {
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.settings_save_failed') });
    } finally {
      this.busy = false;
      this.toggleRevision++;
    }
  }

  private async clearCache(): Promise<void> {
    if (!this.service || this.busy) return;
    this.busy = true;
    try {
      await this.service.clearLocalCache();
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.developer_cache_cleared') });
    } catch {
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.operation_failed') });
    } finally {
      this.busy = false;
    }
  }

  build() {
    Scroll() {
      Column({ space: 12 }) {
        Text($r('app.string.settings_developer')).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).width('100%').constraintSize({ minHeight: 44 }).padding({ right: 56 })
        Row({ space: 12 }) {
          Text($r('app.string.developer_local_logs')).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
          ForEach([this.toggleRevision], (_revision: number) => {
            Toggle({ type: ToggleType.Switch, isOn: this.diagEnabled }).id('dev-logs-switch').selectedColor($r('app.color.action'))
              .accessibilityText($r('app.string.developer_local_logs')).enabled(!this.busy)
              .onChange((v: boolean) => { this.toggleDiagnostics(v); })
          }, (rev: number) => rev.toString())
        }.width('100%').constraintSize({ minHeight: 50 })
        if (this.log) {
          Text(this.log.split('\n').slice(-5).join('\n')).fontFamily('monospace').fontSize(12 * this.uiScale)
            .fontColor($r('app.color.muted')).width('100%').id('dev-logs-recent')
          Row({ space: 12 }) {
            PillAction({ label: managementText(this.locale, 'copy'), onTap: () => this.copyValue(this.log) }).id('dev-logs-copy')
            PillAction({ label: managementText(this.locale, 'clearLocalLogs'), onTap: () => {
              this.service?.clearDiagnostics(); this.log = '';
            } }).id('dev-logs-clear')
          }.width('100%')
        }
        Divider().strokeWidth('1px').color($r('app.color.line'))
        ForEach(this.rows, (row: DiagnosticRow) => {
          Row({ space: 8 }) {
            Text(row.label).fontSize(14 * this.uiScale).fontColor($r('app.color.muted'))
            Text(row.value).fontSize(14 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
              .textAlign(TextAlign.End).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
          }.width('100%').padding({ top: 8, bottom: 8 }).onClick(() => { this.copyValue(row.value); })
        }, (row: DiagnosticRow) => row.label)
        Divider().strokeWidth('1px').color($r('app.color.line'))
        PillAction({ label: $r('app.string.developer_clear_cache'), available: !this.busy, onTap: () => this.clearCache() }).id('dev-clear-cache')
      }.width('100%').padding(16)
    }.width('100%').height('100%').align(Alignment.Top)
  }
}
