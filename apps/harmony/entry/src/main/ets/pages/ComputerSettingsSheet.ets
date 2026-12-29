import { OnlineHostItem, SettingsService } from '../services/settingsService';
import { ComputerSettings, McpServer, McpView, VoiceChoice, VoiceRow, VoiceSwitch, VoiceView } from '../services/computerSettings';
import { managementText } from '../services/homeManagement';
import { ChoiceRow, OptionRow, PillAction } from './Controls';

@Component
export struct ComputerSettingsSheet {
  service?: SettingsService;
  hostId?: string;
  @Prop mcp: boolean = false;
  @StorageProp('interfaceLocale') private locale: string = 'zh-CN';
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @State private hosts: OnlineHostItem[] = [];
  @State private host: string = '';
  @State private busy: boolean = false;
  @State private error: string = '';
  @State private servers?: McpView = undefined;
  @State private voice?: VoiceView = undefined;
  @State private opened: string = '';
  @State private editing: string = '';
  @State private name: string = '';
  @State private url: string = '';
  @State private transport: string = 'http';
  @State private header: string = '';
  @State private secret: string = '';
  private server?: McpServer;
  private api?: ComputerSettings;
  private generation: number = 0;
  private autoName: boolean = true;
  private autoTransport: boolean = true;
  private scroller: Scroller = new Scroller();

  aboutToAppear(): void {
    this.api = this.service?.computerSettings();
    this.load('');
  }

  aboutToDisappear(): void {
    this.generation++;
    this.api?.dispose();
    this.secret = '';
  }

  private t(key: string, values: Record<string, string | number> = {}): string {
    if (key === 'callSettings.hostUpgrade' || key === 'callSettings.offline') {
      values['device'] = this.hosts.find(h => h.id === this.host)?.name ?? '';
    }
    return managementText(this.locale, key, values);
  }

  private async load(id: string, notice: string = ''): Promise<void> {
    const turn = ++this.generation;
    this.hosts = (this.api?.hosts() ?? []).filter((h:OnlineHostItem) => this.hostId === undefined || h.id === this.hostId);
    this.host = this.hosts.some(h => h.id === id) ? id : this.hosts[0]?.id ?? '';
    this.edit('');
    this.voice = undefined;
    this.servers = undefined;
    this.busy = false;
    if (!this.api || !this.host) {
      this.error = this.mcp ? 'mcp.emptyDevices' : 'voice.noOnlineHost';
      return;
    }
    this.busy = true;
    try {
      if (this.mcp) {
        const result = await this.api.loadMcp(this.host);
        if (turn !== this.generation) return;
        this.servers = result;
        this.error = notice || result.error;
      } else {
        const result = await this.api.loadVoice(this.host);
        if (turn !== this.generation) return;
        this.voice = result;
        this.error = result.error;
      }
    } catch {
      if (turn === this.generation) this.error = notice || (this.mcp ? 'mcp.deviceOffline' : 'callSettings.loadFailed');
    } finally {
      if (turn === this.generation) this.busy = false;
    }
  }

  private edit(kind: string, server?: McpServer): void {
    this.editing = kind;
    this.opened = '';
    this.server = server;
    this.name = server?.name ?? '';
    this.url = server?.url ?? '';
    this.transport = server?.transport ?? 'http';
    this.autoName = this.autoTransport = kind === 'create';
    this.secret = '';
    this.header = '';
    this.error = '';
    if (kind) this.scroller.scrollEdge(Edge.Top);
  }

  private async submit(kind: string, server?: McpServer, header: string = ''): Promise<void> {
    if (this.busy || !this.api) return;
    const turn = ++this.generation;
    this.busy = true;
    this.error = '';
    try {
      const operation = this.api.changeMcp(kind, server?.itemId ?? '', {
        name: this.name, url: this.url, transport: this.transport, header: header || this.header, secret: this.secret
      });
      this.secret = '';
      const error = await operation;
      if (turn !== this.generation) return;
      if (!error || ['mcp.errors.unknownOutcome', 'mcp.errors.expired', 'mcp.errors.changed', 'mcp.errors.revoked'].includes(error)) {
        await this.load(this.host, error);
      } else this.error = error;
    } catch {
      if (turn === this.generation) this.error = 'mcp.errors.unavailable';
    } finally {
      if (turn === this.generation) this.busy = false;
    }
  }

  private confirmChange(kind: string, server: McpServer, header: string = ''): void {
    const key = 'mcp.confirm.' + (kind === 'edit' ? 'endpointChange' : kind);
    const turn = this.generation;
    this.getUIContext().showAlertDialog({
      title: this.t(key + 'Title'), message: this.t(key + 'Body', { 'name': server.name, 'header': header }),
      primaryButton: { value: $r('app.string.cancel'), action: () => {} },
      secondaryButton: { value: $r('app.string.confirm'), action: () => {
        if (turn === this.generation) this.submit(kind, server, header);
      } }
    });
  }

  private save(): void {
    if (this.editing === 'edit' && this.server && this.url.trim() && this.url.trim() !== this.server.url) {
      this.confirmChange('edit', this.server);
    } else this.submit(this.editing, this.server);
  }

  private infer(value: string): void {
    this.url = value;
    const inferred = this.api?.infer(value);
    if (!inferred?.valid) return;
    if (this.autoTransport) this.transport = inferred.suggestedTransport;
    if (this.autoName) this.name = inferred.suggestedName;
  }

  private async change(key: string, value: string): Promise<void> {
    if (!this.api || this.busy) return;
    const turn = ++this.generation;
    this.busy = true;
    this.error = '';
    try {
      const result = await this.api.changeVoice(key, value);
      if (turn !== this.generation) return;
      this.voice = result;
      this.opened = '';
      this.name = '';
    } catch {
      if (turn === this.generation) this.error = 'callSettings.saveFailed';
    } finally {
      if (turn === this.generation) this.busy = false;
    }
  }

  private label(item: VoiceChoice): string {
    return item.translated ? this.t(item.label) : item.label;
  }

  @Builder
  voiceRows() {
    ForEach(this.voice?.rows ?? [], (row: VoiceRow) => {
      OptionRow({ label: this.t(row.label), control: 'voice-' + row.key,
        value: row.selected ? this.label(row.selected) : row.active || '—',
        action: () => { this.opened = this.opened === row.key ? '' : row.key; this.name = ''; } })
      if (this.opened === row.key) {
        ForEach(row.options, (item: VoiceChoice) => {
          ChoiceRow({ label: this.label(item), control: row.key + '-' + item.id, group: row.key, selected: row.active === item.id,
            action: () => { this.change(row.key, item.id); } })
        })
        if (row.manual) {
          Row({ space: 8 }) {
            TextInput({ text: this.name, placeholder: $r('app.string.voice_call_custom_voice') }).layoutWeight(1)
              .maxLength(128).onChange(v => { this.name = v; })
            PillAction({ label: $r('app.string.save'), available: !!this.name.trim(), onTap: () => this.change(row.key, this.name) })
          }
        }
      }
    })
    if (this.voice?.rows?.length === 0) { this.hint(this.t('callSettings.noModelsHint')) }
    ForEach(this.voice?.switches ?? [], (item: VoiceSwitch) => {
      Row({ space: 12 }) {
        Text(this.t(item.label)).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
        Toggle({ type: ToggleType.Switch, isOn: item.enabled }).id('voice-' + item.key)
          .accessibilityText(this.t(item.label)).selectedColor($r('app.color.action'))
          .onChange(v => { if (v !== item.enabled) this.change(item.key, String(v)); })
      }.constraintSize({ minHeight: 52 }).width('100%').padding({ left: 12, right: 12 })
    }, (item: VoiceSwitch) => item.key + String(item.enabled) + String(this.busy))
    if (this.voice?.draft) { this.hint(this.t('callSettings.manualVoicePlaceholder')) }
    if (this.voice?.rows) {
      OptionRow({ label: this.t('voice.restoreDefaults'), control: 'voice-reset', action: () => this.change('reset', '') })
    }
  }

  @Builder
  hint(value: string) {
    Text(value).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).width('100%').padding(10)
  }

  @Builder
  mcpEditor() {
    if (this.editing === 'create' || this.editing === 'edit') {
      TextInput({ text: this.url, placeholder: this.t('mcp.fields.urlPlaceholder') }).id('mcp-url').onChange(v => this.infer(v))
      TextInput({ text: this.name, placeholder: this.t('mcp.fields.namePlaceholder') }).id('mcp-name')
        .onChange(v => { this.autoName = false; this.name = v; })
      this.hint(this.t('mcp.fields.transport'))
      ForEach(['http', 'sse'], (v: string) => {
        ChoiceRow({ label: v.toUpperCase(), group: 'transport', control: 'mcp-' + v, selected: this.transport === v,
          action: () => { this.autoTransport = false; this.transport = v; } })
      })
    } else {
      if (this.editing === 'setHeader') {
        TextInput({ text: this.header, placeholder: this.t('mcp.fields.headerNamePlaceholder') }).id('mcp-header')
          .maxLength(128).onChange(v => { this.header = v; })
      }
      TextInput({ text: this.secret, placeholder: this.t(this.editing === 'setToken' ? 'mcp.fields.tokenPlaceholder' : 'mcp.fields.headerValuePlaceholder') })
        .id('mcp-secret').type(InputType.Password).enableAutoFill(false).onChange(v => { this.secret = v; })
    }
    Row({ space: 12 }) {
      PillAction({ label: $r('app.string.cancel'), onTap: () => this.edit('') })
      PillAction({ label: $r('app.string.save'), prominent: true, onTap: () => this.save() })
    }.padding(12)
  }

  @Builder
  mcpList() {
    if (this.servers?.create) {
      OptionRow({ label: this.t('mcp.actions.addServer'), control: 'mcp-create', action: () => this.edit('create') })
    }
    if (!this.servers?.error && this.servers?.servers.length === 0) { this.hint(this.t('mcp.emptyServers')) }
    ForEach(this.servers?.servers ?? [], (s: McpServer) => {
      Column() {
        OptionRow({ label: s.name, value: s.transport.toUpperCase(), control: 'mcp-server-' + s.itemId,
          action: () => { this.opened = this.opened === s.itemId ? '' : s.itemId; } })
        if (this.opened === s.itemId) {
          if (s.url) { this.hint(s.url) }
          if (s.actions.edit) { OptionRow({ label: this.t('mcp.actions.edit'), action: () => this.edit('edit', s) }) }
          if (s.actions.setToken) {
            OptionRow({ label: this.t(s.hasToken ? 'mcp.actions.replaceToken' : 'mcp.actions.setToken'), action: () => this.edit('setToken', s) })
          }
          if (s.actions.removeToken) {
            OptionRow({ label: this.t('mcp.actions.removeToken'), action: () => this.confirmChange('removeToken', s) })
          }
          if (s.actions.setHeader) {
            OptionRow({ label: this.t('mcp.actions.addHeader'), action: () => this.edit('setHeader', s) })
          }
          ForEach(s.headerNames, (h: string) => {
            OptionRow({ label: this.t('mcp.actions.removeNamedHeader', { 'header': h }), action: () => this.confirmChange('removeHeader', s, h) })
          })
          if (s.actions.delete) {
            OptionRow({ label: this.t('mcp.actions.delete'), action: () => this.confirmChange('delete', s) })
          }
        }
      }.width('100%').backgroundColor($r('app.color.chip')).borderRadius(16)
    })
  }

  build() {
    Column({ space: 12 }) {
      Row({ space: 8 }) {
        Text(this.t(this.mcp ? 'mcp.title' : 'callSettings.editGlobalVoice')).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.ink')).layoutWeight(1)
        if (this.busy) { LoadingProgress().width(28).height(28) }
        else if (!this.editing) {
          PillAction({ label: managementText(this.locale, 'mcp.refresh'), onTap: () => this.load(this.host) })
        }
      }.width('100%').padding({ left: 8, right: 48 })
      if (this.hostId === undefined && this.hosts.length && !this.editing) {
        Scroll() {
          Row({ space: 8 }) {
            ForEach(this.hosts, (h: OnlineHostItem) => {
              PillAction({ label: h.name, prominent: this.host === h.id, available: true,
                onTap: () => { if (this.host !== h.id) this.load(h.id); } })
            })
          }
        }.scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Off).width('100%').align(Alignment.Start).enabled(!this.busy)
      }
      if (this.editing) { this.hint(this.server?.name ?? this.t('mcp.editor.addTitle')) }
      if (this.error) { this.hint(this.t(this.error)) }
      Scroll(this.scroller) {
        Column({ space: 8 }) {
          if (this.editing) { this.mcpEditor() }
          else if (this.mcp) { this.mcpList() }
          else { this.voiceRows() }
        }.width('100%').enabled(!this.busy).padding({ bottom: 32 })
      }.layoutWeight(1).width('100%').align(Alignment.Top)
    }.width('100%').height('100%').padding({ left: 16, right: 16, top: 8 })
  }
}
