import { RelayOffer, RelaySettings } from '../services/relaySettings';
import { managementText } from '../services/homeManagement';
import { OptionRow, PillAction } from './Controls';

@Component
export struct RelaySettingsSheet {
  api?: RelaySettings;
  close: () => void = () => {};
  @StorageProp('interfaceLocale') private locale: string = 'zh-CN';
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @State private offers: RelayOffer[] = [];
  @State private link: string = '';
  @State private code: string = '';
  @State private error: string = '';
  @State private busy: boolean = false;
  @State private loading: boolean = false;
  @State private directoryError: boolean = false;
  @State private computer: string = '';
  private current: boolean = false;

  aboutToAppear(): void {
    this.current = true;
    this.link = this.api?.takeInvitation() || '';
    this.refresh();
  }

  aboutToDisappear(): void {
    this.current = false;
    this.link = '';
    this.code = '';
    if (this.busy) this.api?.cancel();
  }

  private t(key: string, name: string = '', device: string = ''): string {
    const values: Record<string, string | number> = {
      'appName': 'Cindy', 'name': name, 'device': device || this.computer, 'address': this.api?.address() || ''
    };
    return managementText(this.locale, 'relay.' + key, values);
  }

  private owner(item: RelayOffer): string {
    const values: Record<string, string | number> = { 'owner': item.sharedBy || '', 'device': item.ownerDeviceName };
    const key = item.kind === 'shared' ? (item.sharedBy ? 'accountSharedBy' : 'accountSharedOn') : 'accountManagedOn';
    return managementText(this.locale, 'relay.settings.' + key, values);
  }

  private async refresh(): Promise<void> {
    if (!this.api || this.loading) return;
    this.loading = true;
    try {
      const offers = await this.api.offers();
      if (!this.current) return;
      this.offers = offers;
      this.directoryError = false;
    } catch {
      if (this.current) this.directoryError = true;
    } finally {
      if (this.current) this.loading = false;
    }
  }

  private confirm(official: boolean, offer?: RelayOffer): void {
    if (!this.api || this.busy) return;
    const text = official || offer ? '' : this.link.trim();
    const preview = !official && !offer ? this.api.preview(text) : undefined;
    this.error = preview?.error?.slice(6) || '';
    if (this.error) return;
    const title = official ? this.t('settings.confirmTitle') :
      offer ? this.t('settings.accountSwitchTitle', offer.name) : this.t('join.title');
    const body = official ? this.t('settings.confirmBody', this.api.name()) :
      (offer?.baseUrl || preview?.address) + '\n\n' +
      (offer ? this.t('settings.accountSwitchBody', '', offer.ownerDeviceName) : this.t('join.body'));
    this.getUIContext().showAlertDialog({
      title: title, message: body,
      primaryButton: { value: $r('app.string.cancel'), action: () => {} },
      secondaryButton: { value: this.t(official ? 'settings.confirmAction' : 'join.action'),
        action: () => { if (this.current) this.applyRelay(text, offer); } }
    });
  }

  private async applyRelay(text: string, offer?: RelayOffer): Promise<void> {
    if (this.busy || !this.api) return;
    this.busy = true;
    this.link = '';
    this.computer = offer?.ownerDeviceName || '';
    const error = await this.api.switchTo(text, offer, (code: string) => {
      if (this.current) this.code = code;
    });
    if (!this.current) return;
    this.busy = false;
    this.code = '';
    if (error) this.error = error.slice(6);
    else this.close();
  }

  @Builder
  hint(value: string) {
    Text(value).width('100%').fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).padding({ left: 8, right: 8 })
  }

  build() {
    Scroll() {
      Column({ space: 16 }) {
        Row({ space: 8 }) {
          Text($r('app.string.settings_relay')).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.ink')).layoutWeight(1)
          if (this.loading || this.busy) { LoadingProgress().width(28).height(28) }
          else { PillAction({ label: managementText(this.locale, 'mcp.refresh'), onTap: () => this.refresh() }) }
        }.width('100%').padding({ left: 8, right: 48 })
        if (this.busy) {
          if (this.code) {
            this.hint(this.t('join.pairingCodeLabel'))
            Text(this.code).fontSize(32 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
            this.hint(this.t('join.verifyHint'))
          } else {
            this.hint(this.t(this.computer ? 'join.accountRequesting' : 'join.checking'))
          }
          PillAction({ label: $r('app.string.cancel'), onTap: () => this.api?.cancel() })
        } else {
          Column() {
            OptionRow({ label: this.api?.name() || $r('app.string.settings_official_relay'), checked: true, control: 'relay-current' })
            if (this.api?.address()) { this.hint(this.api.address()) }
          }.padding(8).backgroundColor($r('app.color.chip')).borderRadius(16)
          if (this.api?.name()) {
            this.hint(this.t('settings.pushUnavailable'))
            OptionRow({ label: this.t('settings.switchToOfficial'), control: 'relay-official', action: () => this.confirm(true) })
          }
          ForEach(this.offers, (item: RelayOffer) => {
            OptionRow({ label: item.name, value: this.owner(item), control: 'relay-offer-' + item.ownerDeviceId,
              action: () => this.confirm(false, item) })
          })
          if (this.directoryError) { this.hint(this.t('errors.accountDirectoryUnavailable')) }
          TextInput({ text: this.link, placeholder: $r('app.string.group_invite_link') })
            .id('relay-link').type(InputType.Password).enableAutoFill(false)
            .onChange(value => { this.link = value; this.error = ''; })
          if (this.error) { this.hint(this.t(this.error)) }
          PillAction({ label: this.t('join.title'), prominent: true, available: !!this.link.trim(), onTap: () => this.confirm(false) })
        }
      }.width('100%').padding({ left: 16, right: 16, top: 8, bottom: 32 })
    }.height('100%').width('100%').align(Alignment.Top)
  }
}
