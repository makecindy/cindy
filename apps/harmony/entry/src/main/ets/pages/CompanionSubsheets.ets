import { ChoiceRow, IconAction, OptionRow, PillAction } from './Controls';
import { CompanionAvatar } from './CompanionAvatar';
import {
  CompanionFieldOption,
  CompanionActionConfirmation,
  CompanionActionSnapshot,
  CompanionMemoryEditSnapshot,
  CompanionFormField,
  CompanionImportEntry,
  CompanionImportPreview,
  CompanionImportReceipt,
  CompanionImportSource,
  CompanionListEntry,
  CompanionMemoryDetail,
  CompanionMemoryGroup,
  CompanionPanelAction,
  CompanionProfilePanel,
  CompanionProfileSnapshot,
  companionActionDecision,
  companionActionSnapshotMatches,
  isCompanionActionReady,
  VoiceCallOverrideInput,
  VoiceCallSelectionInput,
  VoiceCallSettingsSnapshot,
  VoiceModelItem,
  VoiceOptionItem,
} from '../services/companionDetails';
import { CallTurn, Companion, CreationHost, Row as OptionItem, Workspace } from '../services/workspace';

@Component
export struct CompanionProfileSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  workspace?: Workspace;
  @Prop buddy: Companion = { key: '', host: '', id: '', title: '', avatar: '' };
  @Prop hostName: string = '';
  @Prop isCloud: boolean = false;
  onOpenVoiceSettings: () => void = () => {};
  onDeleted: () => void = () => {};
  @State private page: string = 'home';
  @State private loading: boolean = true;
  @State private busy: boolean = false;
  @State private profile?: CompanionProfileSnapshot = undefined;
  @State private failure: string = '';
  @State private receipt: string = '';
  @State private memoryQuery: string = '';
  @State private memoryGroups: CompanionMemoryGroup[] = [];
  @State private memoryEnabled: boolean = true;
  @State private memoryLoading: boolean = false;
  @State private memoryDetail?: CompanionMemoryDetail = undefined;
  @State private editingMemory: boolean = false;
  @State private draftMemTitle: string = '';
  @State private draftMemBody: string = '';
  @State private activePanel?: CompanionProfilePanel = undefined;
  @State private textValues: Record<string, string> = {};
  @State private boolValues: Record<string, boolean> = {};
  @State private homeTargets: OptionItem[] = [];
  @State private homeTargetsLoading: boolean = false;
  @State private confirmationOpen: boolean = false;
  private pendingForm?: CompanionActionSnapshot = undefined;
  private pendingMemoryEdit?: CompanionMemoryEditSnapshot = undefined;
  private alive: boolean = false;

  aboutToAppear(): void {
    this.alive = true;
    this.loadProfile();
  }

  aboutToDisappear(): void {
    this.alive = false;
    this.confirmationOpen = false;
    this.pendingForm = undefined;
    this.pendingMemoryEdit = undefined;
  }

  private async loadProfile(): Promise<void> {
    if (!this.workspace || !this.buddy.host || !this.buddy.id) {
      this.loading = false;
      return;
    }
    this.loading = true;
    this.failure = '';
    try {
      this.profile = await this.workspace.companionDetails.profile(this.buddy.host, this.buddy.id);
      this.memoryEnabled = this.profile.memoryEnabled;
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.loading = false;
    }
  }

  private async openMemories(): Promise<void> {
    if (!this.workspace || !this.buddy.host) return;
    this.page = 'memory';
    this.memoryDetail = undefined;
    this.editingMemory = false;
    await this.loadMemories();
  }

  private async loadMemories(): Promise<void> {
    if (!this.workspace || !this.buddy.host) return;
    this.memoryLoading = true;
    this.failure = '';
    try {
      const res = await this.workspace.companionDetails.memoryList(
        this.buddy.host,
        this.profile?.memoryListId || '',
        this.memoryQuery,
      );
      this.memoryGroups = res.groups;
      this.memoryEnabled = res.memoryEnabled;
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.memoryLoading = false;
    }
  }

  private async openMemoryEntry(entry: CompanionListEntry): Promise<void> {
    if (!this.workspace || !this.buddy.host) return;
    if (!entry.resourceId) {
      this.memoryDetail = {
        resourceId: '',
        revision: '',
        title: entry.title,
        body: entry.subtitle,
        subtitle: '',
        timestamp: entry.timestamp,
        editActionId: '',
        editConfirmationTitle: '',
        editConfirmationBody: '',
        editConfirmationLabel: '',
        deleteActionId: '',
        deleteLabel: '',
        deleteConfirmTitle: '',
        deleteConfirmBody: '',
        deleteConfirmLabel: '',
      };
      this.page = 'memory-detail';
      this.editingMemory = false;
      return;
    }
    this.busy = true;
    this.failure = '';
    try {
      this.memoryDetail = await this.workspace.companionDetails.memoryDetail(this.buddy.host, entry.resourceId);
      this.draftMemTitle = this.memoryDetail.title;
      this.draftMemBody = this.memoryDetail.body;
      this.editingMemory = false;
      this.page = 'memory-detail';
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  private async saveMemoryEdit(confirmed: boolean = false): Promise<void> {
    if (!this.alive || !this.workspace || !this.memoryDetail || !this.memoryDetail.editActionId || this.busy) return;
    const detail = this.memoryDetail;
    const title = this.draftMemTitle.trim();
    const body = this.draftMemBody.trim();
    const confirmation: CompanionActionConfirmation | null = detail.editConfirmationTitle || detail.editConfirmationBody || detail.editConfirmationLabel
      ? { title: detail.editConfirmationTitle, body: detail.editConfirmationBody, confirmLabel: detail.editConfirmationLabel } : null;
    const decision = companionActionDecision(confirmation, this.confirmationOpen, confirmed);
    if (decision === 'ignore') return;
    if (decision === 'confirm') {
      this.pendingMemoryEdit = { resourceId: detail.resourceId, revision: detail.revision, title, body };
      this.confirmationOpen = true;
      this.getUIContext().showAlertDialog({
        title: detail.editConfirmationTitle || $r('app.string.companion_memory_title'),
        message: detail.editConfirmationBody || detail.title,
        primaryButton: { value: $r('app.string.cancel'), action: () => { this.confirmationOpen = false; this.pendingMemoryEdit = undefined; } },
        secondaryButton: {
          value: detail.editConfirmationLabel || $r('app.string.save'),
          fontColor: $r('app.color.action'),
          action: () => {
            const pending = this.pendingMemoryEdit;
            this.confirmationOpen = false;
            this.pendingMemoryEdit = undefined;
            if (pending && this.alive && this.page === 'memory-detail' && this.memoryDetail?.resourceId === pending.resourceId
              && this.memoryDetail.revision === pending.revision && this.draftMemTitle.trim() === pending.title && this.draftMemBody.trim() === pending.body) {
              this.saveMemoryEdit(true);
            }
          },
        },
        cancel: () => { this.confirmationOpen = false; this.pendingMemoryEdit = undefined; },
      });
      return;
    }
    this.busy = true;
    this.failure = '';
    try {
      const payload: Record<string, string | boolean> = {};
      payload['title'] = title;
      payload['body'] = body;
      await this.workspace.companionDetails.runProfileAction(
        this.buddy.host,
        this.memoryDetail.resourceId,
        this.memoryDetail.editActionId,
        payload,
        this.memoryDetail.revision,
      );
      this.editingMemory = false;
      this.memoryDetail = await this.workspace.companionDetails.memoryDetail(this.buddy.host, this.memoryDetail.resourceId);
      this.receipt = '';
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  private confirmDeleteMemory(): void {
    if (!this.alive || !this.memoryDetail || !this.memoryDetail.deleteActionId || this.busy || this.confirmationOpen) return;
    const detail = this.memoryDetail;
    this.confirmationOpen = true;
    this.getUIContext().showAlertDialog({
      title: detail.deleteConfirmTitle || detail.deleteLabel || $r('app.string.companion_memory_delete'),
      message: detail.deleteConfirmBody || detail.title,
      primaryButton: { value: $r('app.string.cancel'), action: () => { this.confirmationOpen = false; } },
      secondaryButton: {
        value: detail.deleteConfirmLabel || detail.deleteLabel || $r('app.string.companion_memory_delete'),
        fontColor: $r('app.color.danger'),
        action: () => { this.confirmationOpen = false; if (this.alive) this.deleteMemoryEntry(detail); },
      },
      cancel: () => { this.confirmationOpen = false; },
    });
  }

  private async deleteMemoryEntry(expected?: CompanionMemoryDetail): Promise<void> {
    if (!this.alive || !this.workspace || !this.memoryDetail || !this.memoryDetail.deleteActionId || this.busy) return;
    if (expected && (this.page !== 'memory-detail' || this.memoryDetail.resourceId !== expected.resourceId
      || this.memoryDetail.revision !== expected.revision || this.memoryDetail.deleteActionId !== expected.deleteActionId)) return;
    this.busy = true;
    this.failure = '';
    try {
      await this.workspace.companionDetails.runProfileAction(
        this.buddy.host,
        this.memoryDetail.resourceId,
        this.memoryDetail.deleteActionId,
        {},
        this.memoryDetail.revision,
      );
      this.memoryDetail = undefined;
      this.page = 'memory';
      await this.loadMemories();
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  private openFormPanel(panel: CompanionProfilePanel): void {
    this.activePanel = panel;
    const nextText: Record<string, string> = {};
    const nextBool: Record<string, boolean> = {};
    if (panel.action) {
      for (const f of panel.action.fields) {
        if (f.kind === 'toggle') nextBool[f.id] = f.checked;
        else nextText[f.id] = f.value;
      }
    }
    this.textValues = nextText;
    this.boolValues = nextBool;
    this.failure = '';
    this.page = 'form';
  }

  private async submitActiveForm(confirmed: boolean = false): Promise<void> {
    if (!this.alive || !this.workspace || !this.activePanel?.action || this.busy) return;
    const act: CompanionPanelAction = this.activePanel.action;
    const payload: Record<string, string | boolean> = {};
    for (const f of act.fields) {
      if (f.kind === 'toggle') payload[f.id] = !!this.boolValues[f.id];
      else payload[f.id] = this.textValues[f.id] || '';
    }
    if (!isCompanionActionReady(act.fields, payload)) return;
    const confirmation = act.confirmation;
    const decision = companionActionDecision(confirmation, this.confirmationOpen, confirmed);
    if (decision === 'ignore') return;
    if (decision === 'confirm') {
      if (!confirmation) return;
      const snapshotPayload: Record<string, string | boolean> = {};
      for (const key of Object.keys(payload)) snapshotPayload[key] = payload[key];
      this.pendingForm = { panelId: this.activePanel.id, actionId: act.id, host: this.buddy.host, botId: this.buddy.id, revision: this.profile?.revision || '', payload: snapshotPayload };
      this.confirmationOpen = true;
      this.getUIContext().showAlertDialog({
        title: confirmation.title || act.label,
        message: confirmation.body || act.label,
        primaryButton: { value: $r('app.string.cancel'), action: () => { this.confirmationOpen = false; this.pendingForm = undefined; } },
        secondaryButton: {
          value: confirmation.confirmLabel || act.label,
          fontColor: act.destructive ? $r('app.color.danger') : $r('app.color.action'),
          action: () => {
            const pending = this.pendingForm;
            this.confirmationOpen = false;
            this.pendingForm = undefined;
            if (pending) this.submitConfirmedForm(pending);
          },
        },
        cancel: () => { this.confirmationOpen = false; this.pendingForm = undefined; },
      });
      return;
    }
    const panelId = this.activePanel.id;
    this.busy = true;
    this.failure = '';
    try {
      const res = await this.workspace.companionDetails.runProfileAction(
        this.buddy.host,
        this.buddy.id,
        act.id,
        payload,
        this.profile?.revision || '',
        panelId,
      );
      if (res.deleted) {
        this.onDeleted();
        return;
      }
      if (res.message) this.receipt = res.message;
      this.page = 'home';
      this.activePanel = undefined;
      await this.loadProfile();
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  private async submitConfirmedForm(pending: CompanionActionSnapshot): Promise<void> {
    if (!this.alive || !this.workspace || this.page !== 'form' || !this.activePanel?.action) return;
    const current: Record<string, string | boolean> = {};
    for (const f of this.activePanel.action.fields) current[f.id] = f.kind === 'toggle' ? !!this.boolValues[f.id] : this.textValues[f.id] || '';
    const currentSnapshot: CompanionActionSnapshot = {
      panelId: this.activePanel.id,
      actionId: this.activePanel.action.id,
      host: this.buddy.host,
      botId: this.buddy.id,
      revision: this.profile?.revision || '',
      payload: current,
    };
    if (!companionActionSnapshotMatches(pending, currentSnapshot)) return;
    await this.submitActiveForm(true);
  }

  private async openHomeSwitch(): Promise<void> {
    if (!this.workspace) return;
    this.page = 'home-switch';
    this.homeTargetsLoading = true;
    this.failure = '';
    try {
      this.homeTargets = await this.workspace.roomTargets();
    } catch (e) {
      this.failure = (e as Error).message || '';
      this.homeTargets = [];
    } finally {
      this.homeTargetsLoading = false;
    }
  }

  private async switchCloudHome(targetId: string): Promise<void> {
    if (!this.workspace || this.busy) return;
    this.busy = true;
    this.failure = '';
    try {
      await this.workspace.moveRoom(targetId, false);
      this.page = 'home';
      this.receipt = '';
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  private editablePanels(): CompanionProfilePanel[] {
    if (!this.profile) return [];
    return this.profile.panels.filter((p: CompanionProfilePanel) => !!p.action && p.id !== 'memories' && p.id !== 'artifacts');
  }

  private infoPanels(): CompanionProfilePanel[] {
    if (!this.profile) return [];
    return this.profile.panels.filter((p: CompanionProfilePanel) => !p.action && !!p.text && p.id !== 'memories' && p.id !== 'artifacts');
  }

  build() {
    Column({ space: 10 }) {
      if (this.page !== 'home') {
        Row({ space: 8 }) {
          IconAction({
            icon: $r('sys.symbol.chevron_left'),
            label: $r('app.string.back'),
            controlId: 'companion-profile-back',
            onTap: () => {
              this.failure = '';
              if (this.page === 'memory-detail') {
                this.editingMemory = false;
                this.page = 'memory';
              } else {
                this.page = 'home';
              }
            },
          })
          Text(
            this.page === 'memory' || this.page === 'memory-detail'
              ? $r('app.string.companion_memory_title')
              : this.page === 'artifacts'
                ? $r('app.string.companion_artifacts_title')
                : this.page === 'home-switch'
                  ? $r('app.string.companion_home_switch_title')
                  : (this.activePanel?.title || this.activePanel?.action?.label || ''),
          )
            .fontSize(16 * this.uiScale)
            .fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.ink'))
            .layoutWeight(1)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        }.width('100%').padding({ left: 4, right: 8 })
      }

      if (this.failure) {
        Text(this.failure).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%').padding({ left: 12, right: 12 })
      }
      if (this.receipt) {
        Text(this.receipt).fontSize(13 * this.uiScale).fontColor($r('app.color.action')).width('100%').padding({ left: 12, right: 12 })
      }

      if (this.page === 'home') {
        Scroll() {
          Column({ space: 10 }) {
            Row({ space: 12 }) {
              CompanionAvatar({
                row: this.buddy,
                portraitSize: 48,
                load: (row: Companion, visible: () => boolean) =>
                  this.workspace ? this.workspace.companionAvatar(row, visible) : Promise.resolve(''),
              })
              Column({ space: 2 }) {
                Text(this.profile?.title || this.buddy.title)
                  .fontSize(17 * this.uiScale)
                  .fontWeight(FontWeight.Medium)
                  .fontColor($r('app.color.ink'))
                if (this.profile?.subtitle || this.hostName) {
                  Text(this.profile?.subtitle || this.hostName)
                    .fontSize(13 * this.uiScale)
                    .fontColor($r('app.color.muted'))
                    .maxLines(2)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                }
              }.layoutWeight(1).alignItems(HorizontalAlign.Start)
            }
              .width('100%')
              .padding(12)
              .backgroundColor($r('app.color.chip'))
              .borderRadius(12)

            if (this.loading) {
              LoadingProgress().width(28).height(28).margin({ top: 12 })
            } else {
              ForEach(this.infoPanels(), (panel: CompanionProfilePanel) => {
                Column({ space: 4 }) {
                  if (panel.title) {
                    Text(panel.title).fontSize(13 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted'))
                  }
                  Text(panel.text).fontSize(14 * this.uiScale).fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
                }
                  .width('100%')
                  .alignItems(HorizontalAlign.Start)
                  .padding(12)
                  .backgroundColor($r('app.color.chip'))
                  .borderRadius(12)
              }, (panel: CompanionProfilePanel) => panel.id)

              OptionRow({
                label: $r('app.string.companion_memory_title'),
                value: this.memoryEnabled ? '' : $r('app.string.off'),
                leadingIcon: $r('sys.symbol.book'),
                control: 'companion-profile-memory',
                action: () => { this.openMemories(); },
              })

              if ((this.profile?.artifacts?.length || 0) > 0) {
                OptionRow({
                  label: $r('app.string.companion_artifacts_title'),
                  value: String(this.profile?.artifacts?.length || 0),
                  leadingIcon: $r('sys.symbol.folder'),
                  control: 'companion-profile-artifacts',
                  action: () => { this.page = 'artifacts'; },
                })
              }

              OptionRow({
                label: $r('app.string.voice_call_settings_title'),
                value: '',
                leadingIcon: $r('sys.symbol.phone'),
                control: 'companion-profile-voice-settings',
                action: () => { this.onOpenVoiceSettings(); },
              })

              if (this.isCloud) {
                OptionRow({
                  label: $r('app.string.companion_home_switch_title'),
                  value: this.hostName,
                  leadingIcon: $r('sys.symbol.desktop'),
                  control: 'companion-profile-home-switch',
                  action: () => { this.openHomeSwitch(); },
                })
              }

              ForEach(this.editablePanels(), (panel: CompanionProfilePanel) => {
                OptionRow({
                  label: panel.title || panel.action?.label || panel.id,
                  value: panel.text && panel.text !== (panel.title || panel.action?.label || panel.id) ? panel.text : '',
                  control: 'companion-panel-' + panel.id,
                  action: () => { this.openFormPanel(panel); },
                })
              }, (panel: CompanionProfilePanel) => panel.id)
            }
          }.width('100%').padding({ bottom: 16 })
        }.width('100%').layoutWeight(1).align(Alignment.Top)
      } else if (this.page === 'memory') {
        Column({ space: 8 }) {
          if (!this.memoryEnabled) {
            Text($r('app.string.companion_memory_disabled')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
          }
          Row({ space: 8 }) {
            TextInput({ text: this.memoryQuery, placeholder: $r('app.string.companion_memory_search') })
              .layoutWeight(1)
              .id('companion-memory-search')
              .onChange((v: string) => { this.memoryQuery = v; })
              .onSubmit(() => { this.loadMemories(); })
            PillAction({
              label: $r('app.string.search'),
              available: !this.memoryLoading,
              onTap: () => { this.loadMemories(); },
            })
          }.width('100%')

          if (this.memoryLoading) {
            LoadingProgress().width(28).height(28).margin({ top: 12 })
          } else if (this.memoryGroups.length === 0) {
            Text($r('app.string.companion_memory_empty')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).margin({ top: 12 })
          } else {
            Scroll() {
              Column({ space: 10 }) {
                ForEach(this.memoryGroups, (group: CompanionMemoryGroup) => {
                  Column({ space: 4 }) {
                    if (group.title) {
                      Text(group.title + ' · ' + group.count)
                        .fontSize(12 * this.uiScale)
                        .fontColor($r('app.color.muted'))
                        .width('100%')
                        .padding({ left: 8, top: 4 })
                    }
                    ForEach(group.entries, (entry: CompanionListEntry) => {
                      OptionRow({
                        label: entry.title,
                        value: '',
                        control: 'memory-entry-' + entry.id,
                        action: () => { this.openMemoryEntry(entry); },
                      })
                    }, (entry: CompanionListEntry) => entry.id)
                  }.width('100%')
                }, (group: CompanionMemoryGroup) => group.id)
              }.width('100%').padding({ bottom: 16 })
            }.width('100%').layoutWeight(1)
          }
        }.width('100%').layoutWeight(1)
      } else if (this.page === 'memory-detail' && this.memoryDetail) {
        Scroll() {
          Column({ space: 10 }) {
            if (this.editingMemory) {
              Text($r('app.string.companion_memory_title_label')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
              TextInput({ text: this.draftMemTitle })
                .maxLength(100)
                .id('companion-memory-edit-title')
                .onChange((v: string) => { this.draftMemTitle = v; })
              Text($r('app.string.companion_memory_body_label')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
              TextArea({ text: this.draftMemBody })
                .height(160)
                .id('companion-memory-edit-body')
                .onChange((v: string) => { this.draftMemBody = v; })
              Row({ space: 8 }) {
                PillAction({
                  label: $r('app.string.cancel'),
                  available: !this.busy,
                  onTap: () => { this.editingMemory = false; },
                })
                PillAction({
                  label: $r('app.string.save'),
                  prominent: true,
                  available: !this.busy && !!this.draftMemTitle.trim() && !!this.draftMemBody.trim(),
                  onTap: () => { this.saveMemoryEdit(); },
                })
              }
            } else {
              Text(this.memoryDetail.title)
                .fontSize(17 * this.uiScale)
                .fontWeight(FontWeight.Medium)
                .fontColor($r('app.color.ink'))
                .width('100%')
              if (this.memoryDetail.subtitle) {
                Text(this.memoryDetail.subtitle).fontSize(12 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
              }
              Text(this.memoryDetail.body)
                .fontSize(14 * this.uiScale)
                .fontColor($r('app.color.ink'))
                .copyOption(CopyOptions.InApp)
                .width('100%')
                .padding(12)
                .backgroundColor($r('app.color.chip'))
                .borderRadius(12)
              if (this.memoryDetail.editActionId) {
                PillAction({
                  label: $r('app.string.companion_memory_edit'),
                  available: !this.busy,
                  onTap: () => {
                    this.draftMemTitle = this.memoryDetail?.title || '';
                    this.draftMemBody = this.memoryDetail?.body || '';
                    this.editingMemory = true;
                  },
                })
              }
              if (this.memoryDetail.deleteActionId) {
                OptionRow({
                  label: this.memoryDetail.deleteLabel || $r('app.string.companion_memory_delete'),
                  value: '',
                  control: 'companion-memory-delete',
                  action: () => { this.confirmDeleteMemory(); },
                })
              }
            }
          }.width('100%').padding({ bottom: 16 })
        }.width('100%').layoutWeight(1).align(Alignment.Top)
      } else if (this.page === 'artifacts') {
        Scroll() {
          Column({ space: 6 }) {
            if ((this.profile?.artifacts?.length || 0) === 0) {
              Text($r('app.string.companion_artifacts_empty')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).margin({ top: 12 })
            } else {
              ForEach(this.profile?.artifacts || [], (item: CompanionListEntry) => {
                Column({ space: 2 }) {
                  Text(item.title).fontSize(15 * this.uiScale).fontColor($r('app.color.ink'))
                  if (item.subtitle) {
                    Text(item.subtitle).fontSize(12 * this.uiScale).fontColor($r('app.color.muted')).maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
                  }
                }
                  .width('100%')
                  .alignItems(HorizontalAlign.Start)
                  .padding(12)
                  .backgroundColor($r('app.color.chip'))
                  .borderRadius(12)
              }, (item: CompanionListEntry) => item.id)
            }
          }.width('100%').padding({ bottom: 16 })
        }.width('100%').layoutWeight(1).align(Alignment.Top)
      } else if (this.page === 'home-switch') {
        Scroll() {
          Column({ space: 8 }) {
            Text($r('app.string.companion_home_switch_desc'))
              .fontSize(13 * this.uiScale)
              .fontColor($r('app.color.muted'))
              .width('100%')
              .padding({ left: 8, right: 8 })
            if (this.homeTargetsLoading) {
              LoadingProgress().width(28).height(28).margin({ top: 12 })
            } else if (this.homeTargets.length === 0) {
              Text($r('app.string.companion_home_switch_empty')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).margin({ top: 12 })
            } else {
              ForEach(this.homeTargets, (host: OptionItem) => {
                ChoiceRow({
                  label: host.title,
                  detail: host.detail || '',
                  selected: host.id === this.buddy.host,
                  available: !this.busy,
                  control: 'switch-home-' + host.id,
                  action: () => { this.switchCloudHome(host.id); },
                })
              }, (host: OptionItem) => host.id)
            }
          }.width('100%').padding({ bottom: 16 })
        }.width('100%').layoutWeight(1).align(Alignment.Top)
      } else if (this.page === 'form' && this.activePanel?.action) {
        Scroll() {
          Column({ space: 10 }) {
            if (this.activePanel.text) {
              Text(this.activePanel.text).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
            }
            ForEach(this.activePanel.action.fields, (field: CompanionFormField) => {
              Column({ space: 4 }) {
                if (field.kind === 'toggle') {
                  Row({ space: 12 }) {
                    Text(field.label).fontSize(15 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
                    Toggle({ type: ToggleType.Switch, isOn: !!this.boolValues[field.id] })
                      .enabled(!this.busy)
                      .onChange((checked: boolean) => {
                        const next: Record<string, boolean> = {};
                        for (const k of Object.keys(this.boolValues)) next[k] = this.boolValues[k];
                        next[field.id] = checked;
                        this.boolValues = next;
                      })
                  }.width('100%').padding({ left: 4, right: 4 })
                } else if (field.kind === 'select') {
                  Text(field.label).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
                  ForEach(field.options, (opt: CompanionFieldOption) => {
                    ChoiceRow({
                      label: opt.label,
                      selected: (this.textValues[field.id] || '') === opt.value,
                      available: !this.busy,
                      control: 'field-' + field.id + '-' + opt.value,
                      action: () => {
                        const next: Record<string, string> = {};
                        for (const k of Object.keys(this.textValues)) next[k] = this.textValues[k];
                        next[field.id] = opt.value;
                        this.textValues = next;
                      },
                    })
                  }, (opt: CompanionFieldOption) => opt.value)
                } else if (field.kind === 'multiline') {
                  Text(field.label).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
                  TextArea({ text: this.textValues[field.id] || '' })
                    .height(140)
                    .enabled(!this.busy)
                    .onChange((v: string) => {
                      const next: Record<string, string> = {};
                      for (const k of Object.keys(this.textValues)) next[k] = this.textValues[k];
                      next[field.id] = v;
                      this.textValues = next;
                    })
                } else {
                  Text(field.label).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
                  TextInput({ text: this.textValues[field.id] || '' })
                    .enabled(!this.busy)
                    .onChange((v: string) => {
                      const next: Record<string, string> = {};
                      for (const k of Object.keys(this.textValues)) next[k] = this.textValues[k];
                      next[field.id] = v;
                      this.textValues = next;
                    })
                }
              }.width('100%')
            }, (field: CompanionFormField) => field.id)
            PillAction({
              label: this.activePanel.action.label,
              prominent: !this.activePanel.action.destructive,
              available: !this.busy && !this.confirmationOpen && !this.activePanel.action.disabled && isCompanionActionReady(this.activePanel.action.fields, this.formValues()),
              onTap: () => { this.submitActiveForm(); },
            })
          }.width('100%').padding({ bottom: 16 })
        }.width('100%').layoutWeight(1).align(Alignment.Top)
      }
    }.width('100%').layoutWeight(1)
  }

  private formValues(): Record<string, string | boolean> {
    const values: Record<string, string | boolean> = {};
    for (const f of this.activePanel?.action?.fields || []) values[f.id] = f.kind === 'toggle' ? !!this.boolValues[f.id] : this.textValues[f.id] || '';
    return values;
  }
}

@Component
export struct CompanionImportSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  workspace?: Workspace;
  @Prop initialHost: string = '';
  @Prop hosts: CreationHost[] = [];
  @Prop devices: OptionItem[] = [];
  onImported: (companionKey: string) => void = () => {};
  @State private hostId: string = '';
  @State private loading: boolean = false;
  @State private busy: boolean = false;
  @State private failure: string = '';
  @State private sources: CompanionImportSource[] = [];
  @State private preview?: CompanionImportPreview = undefined;
  @State private name: string = '';
  @State private takeover: boolean = true;
  @State private selectedIds: string[] = [];
  @State private pendingRequestId: string = '';
  @State private receipt?: CompanionImportReceipt = undefined;

  aboutToAppear(): void {
    if (this.initialHost) {
      this.selectHost(this.initialHost);
    } else if (this.hosts.length === 1) {
      this.selectHost(this.hosts[0].id);
    }
  }

  private hostTitle(id: string): string {
    return this.devices.find((d: OptionItem) => d.id === id)?.title || id;
  }

  private async selectHost(id: string): Promise<void> {
    if (!this.workspace || !id) return;
    this.hostId = id;
    this.loading = true;
    this.failure = '';
    this.preview = undefined;
    this.pendingRequestId = '';
    this.receipt = undefined;
    try {
      this.sources = await this.workspace.companionDetails.listImports(id);
    } catch (e) {
      this.failure = (e as Error).message || '';
      this.sources = [];
    } finally {
      this.loading = false;
    }
  }

  private async loadPreview(source: CompanionImportSource): Promise<void> {
    if (!this.workspace || !this.hostId || this.busy) return;
    this.busy = true;
    this.failure = '';
    try {
      const p = await this.workspace.companionDetails.previewImport(this.hostId, source.id);
      this.preview = p;
      this.pendingRequestId = '';
      this.name = p.name;
      this.takeover = p.sourceKind !== 'grok-bot';
      this.selectedIds = p.entries.filter((e: CompanionImportEntry) => e.selected).map((e: CompanionImportEntry) => e.id);
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  private toggleEntry(id: string): void {
    if (!this.workspace || !this.preview) return;
    this.pendingRequestId = '';
    const checked = !this.selectedIds.includes(id);
    this.selectedIds = this.workspace.companionDetails.toggleImportEntries(
      this.preview.entries,
      this.selectedIds,
      [id],
      checked,
    );
  }

  private async runImport(): Promise<void> {
    if (!this.workspace || !this.hostId || !this.preview || !this.name.trim() || this.busy) return;
    this.busy = true;
    this.failure = '';
    if (!this.pendingRequestId) {
      this.pendingRequestId = this.workspace.companionDetails.newImportRequestId();
    }
    try {
      this.receipt = await this.workspace.companionDetails.executeImport(this.hostId, this.preview.sourceId, {
        requestId: this.pendingRequestId,
        previewId: this.preview.id,
        name: this.name.trim(),
        entryIds: this.selectedIds,
        takeover: this.takeover,
      });
      if (this.receipt.saved) this.pendingRequestId = '';
    } catch (e) {
      const msg = (e as Error).message || '';
      if (/INVALID_SELECTION|PROFILE_TEXT_TOO_LARGE|IMPORT_NAME_EXISTS|PREVIEW_EXPIRED|SELECTION_CHANGED|SOURCE_CHANGED/.test(msg)) {
        this.pendingRequestId = '';
      }
      this.failure = msg;
    } finally {
      this.busy = false;
    }
  }

  build() {
    Scroll() {
      Column({ space: 10 }) {
        if (this.failure) {
          Text(this.failure).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%')
        }
        if (this.receipt) {
          Text(this.receipt.summary || $r('app.string.companion_import_done'))
            .fontSize(16 * this.uiScale)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.receipt.saved ? $r('app.color.ink') : $r('app.color.danger'))
            .width('100%')
          ForEach(this.receipt.issues, (issue: string, idx: number) => {
            Text(issue)
              .fontSize(13 * this.uiScale)
              .fontColor($r('app.color.muted'))
              .width('100%')
          }, (issue: string, idx: number) => idx + ':' + issue)
          if (this.receipt.companionKey) {
            PillAction({
              label: $r('app.string.companion_import_open'),
              prominent: true,
              onTap: () => { this.onImported(this.receipt?.companionKey || ''); },
            })
          }
        } else if (!this.hostId) {
          ForEach(this.hosts, (host: CreationHost) => {
            ChoiceRow({
              label: this.hostTitle(host.id),
              control: 'import-host-' + host.id,
              action: () => { this.selectHost(host.id); },
            })
          }, (host: CreationHost) => host.id)
        } else if (this.loading) {
          LoadingProgress().width(28).height(28).margin({ top: 12 })
        } else if (!this.preview) {
          if (this.sources.length === 0) {
            Text($r('app.string.companion_import_empty')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).margin({ top: 12 })
          } else {
            ForEach(this.sources, (src: CompanionImportSource) => {
              ChoiceRow({
                label: src.name,
                detail: src.kind,
                available: !this.busy,
                control: 'import-source-' + src.id,
                action: () => { this.loadPreview(src); },
              })
            }, (src: CompanionImportSource) => src.id)
          }
        } else {
          Row({ space: 8 }) {
            IconAction({
              icon: $r('sys.symbol.chevron_left'),
              label: $r('app.string.back'),
              controlId: 'import-preview-back',
              onTap: () => { this.preview = undefined; this.pendingRequestId = ''; this.failure = ''; },
            })
            Text(this.preview.sourceKind).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).layoutWeight(1)
          }.width('100%')

          TextInput({ text: this.name, placeholder: $r('app.string.home_opt_name') })
            .maxLength(200)
            .id('companion-import-name')
            .enabled(!this.busy)
            .onChange((v: string) => {
              if (v !== this.name) this.pendingRequestId = '';
              this.name = v;
            })

          Row({ space: 12 }) {
            Text($r('app.string.companion_import_takeover')).fontSize(15 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
            Toggle({ type: ToggleType.Switch, isOn: this.takeover })
              .enabled(!this.busy)
              .onChange((v: boolean) => {
                if (v !== this.takeover) this.pendingRequestId = '';
                this.takeover = v;
              })
          }.width('100%').padding({ left: 4, right: 4 })

          ForEach(this.preview.entries, (entry: CompanionImportEntry) => {
            ChoiceRow({
              label: entry.platform ? (entry.platform + ' · ' + entry.name) : entry.name,
              detail: entry.description || entry.category,
              multi: true,
              selected: this.selectedIds.includes(entry.id),
              available: !this.busy,
              control: 'import-entry-' + entry.id,
              action: () => { this.toggleEntry(entry.id); },
            })
          }, (entry: CompanionImportEntry) => entry.id)

          PillAction({
            label: $r('app.string.companion_import_submit'),
            prominent: true,
            available: !this.busy && !!this.name.trim(),
            onTap: () => { this.runImport(); },
          })
        }
      }.width('100%').padding({ bottom: 16 })
    }.width('100%').layoutWeight(1).align(Alignment.Top)
  }
}

@Component
export struct VoiceCallSettingsSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  workspace?: Workspace;
  @Prop hostId: string = '';
  @Prop botId: string = '';
  @Prop botName: string = '';
  @State private loading: boolean = true;
  @State private saving: boolean = false;
  @State private failure: string = '';
  @State private data?: VoiceCallSettingsSnapshot = undefined;
  @State private customVoice: string = '';

  aboutToAppear(): void {
    this.load();
  }

  private async load(): Promise<void> {
    if (!this.workspace || !this.hostId || !this.botId) {
      this.loading = false;
      return;
    }
    this.loading = true;
    this.failure = '';
    try {
      this.data = await this.workspace.companionDetails.voiceCallSettings(this.hostId, this.botId);
      this.customVoice = this.data.selectedVoice || '';
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.loading = false;
    }
  }

  private async saveOverride(override: VoiceCallOverrideInput | null): Promise<void> {
    if (!this.workspace || !this.hostId || !this.botId || this.saving) return;
    this.saving = true;
    this.failure = '';
    try {
      this.data = await this.workspace.companionDetails.saveVoiceCallSettings(this.hostId, this.botId, { override });
      this.customVoice = this.data.selectedVoice || '';
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.saving = false;
    }
  }

  private async saveSelection(selection: VoiceCallSelectionInput | null): Promise<void> {
    if (!this.workspace || !this.hostId || !this.botId || this.saving) return;
    this.saving = true;
    this.failure = '';
    try {
      this.data = await this.workspace.companionDetails.saveVoiceCallSettings(this.hostId, this.botId, { selection });
      this.customVoice = this.data.selectedVoice || '';
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.saving = false;
    }
  }

  private activeModels(): VoiceModelItem[] {
    if (!this.data) return [];
    return this.data.effectiveMode === 'speech' ? this.data.speechModels : this.data.models;
  }

  private activeModel(): VoiceModelItem | undefined {
    const models = this.activeModels();
    return models.find((m: VoiceModelItem) => m.id === this.data?.selectedModelId && (!this.data?.selectedProviderId || m.providerId === this.data?.selectedProviderId))
      || models.find((m: VoiceModelItem) => m.id === this.data?.selectedModelId)
      || models[0];
  }

  private activeVoices(): VoiceOptionItem[] {
    return this.activeModel()?.voices || [];
  }

  private activeModelCompatKey(): string {
    if (!this.data?.selectedModelId) return '';
    return JSON.stringify([this.data.selectedProviderId || 'xd', this.data.selectedAgent || '', this.data.selectedModelId]);
  }

  private selectLegacyModel(model: VoiceModelItem): void {
    const voice = model.voices.length > 0
      ? model.voices[0].id
      : (model.providerId === 'xd' ? '' : (this.data?.selectedVoice || 'alloy'));
    const next: VoiceCallSelectionInput = {
      mode: 'realtime',
      providerId: model.providerId,
      modelId: model.id,
      voice,
      protocol: model.protocol,
    };
    if (model.providerId !== 'xd' && model.agent) {
      next.agent = model.agent;
    }
    this.saveSelection(next);
  }

  private saveVoice(voice: string): void {
    if (!this.data) return;
    const trimmed = voice.trim();
    if (!trimmed) return;
    if (!this.data.isV2) {
      const matched = this.activeModel();
      if (!matched) return;
      const next: VoiceCallSelectionInput = {
        mode: 'realtime',
        providerId: matched.providerId,
        modelId: matched.id,
        voice: trimmed,
        protocol: matched.protocol,
      };
      if (matched.providerId !== 'xd' && matched.agent) {
        next.agent = matched.agent;
      }
      this.saveSelection(next);
      return;
    }
    const next: VoiceCallOverrideInput = {};
    if (this.data.overrideMode) {
      next.mode = this.data.overrideMode;
    }
    const key = this.activeModelCompatKey();
    const protocol = this.data.selectedProtocol || this.activeModel()?.protocol || '';
    if (this.data.effectiveMode === 'speech') {
      next.speechVoice = trimmed;
      if (key) next.speechModelKey = key;
      if (protocol) next.speechProtocol = protocol;
    } else {
      next.realtimeVoice = trimmed;
      if (key) next.realtimeModelKey = key;
      if (protocol) next.realtimeProtocol = protocol;
    }
    this.saveOverride(next);
  }

  build() {
    Scroll() {
      Column({ space: 10 }) {
        if (this.botName) {
          Text(this.botName).fontSize(15 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted')).width('100%').padding({ left: 8 })
        }
        if (this.failure) {
          Text(this.failure).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%').padding({ left: 8 })
        }
        if (this.loading) {
          LoadingProgress().width(28).height(28).margin({ top: 12 })
        } else if (this.data) {
          if (this.data.isV2) {
            Text($r('app.string.voice_call_mode_label')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%').padding({ left: 8 })
            ChoiceRow({
              label: $r('app.string.voice_call_mode_global'),
              group: 'vc-mode',
              selected: !this.data.overrideMode,
              available: !this.saving,
              control: 'vc-mode-global',
              action: () => { this.saveOverride(null); },
            })
            ChoiceRow({
              label: $r('app.string.voice_call_mode_realtime'),
              group: 'vc-mode',
              selected: this.data.overrideMode === 'realtime',
              available: !this.saving,
              control: 'vc-mode-realtime',
              action: () => { this.saveOverride({ mode: 'realtime' }); },
            })
            if (this.data.speechModels.length > 0) {
              ChoiceRow({
                label: $r('app.string.voice_call_mode_speech'),
                group: 'vc-mode',
                selected: this.data.overrideMode === 'speech',
                available: !this.saving,
                control: 'vc-mode-speech',
                action: () => { this.saveOverride({ mode: 'speech' }); },
              })
            }
          }

          if (this.data.isV2) {
            if (this.data.selectedModelName || this.data.selectedModelId) {
              Text($r('app.string.voice_call_model_label')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%').padding({ left: 8, top: 6 })
              Text(this.data.selectedModelName || this.data.selectedModelId)
                .fontSize(15 * this.uiScale)
                .fontColor($r('app.color.ink'))
                .width('100%')
                .padding({ left: 12, right: 12, top: 10, bottom: 10 })
                .backgroundColor($r('app.color.chip'))
                .borderRadius(12)
            }
          } else if (this.data.models.length > 0) {
            Text($r('app.string.voice_call_model_label')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%').padding({ left: 8, top: 6 })
            ForEach(this.data.models, (model: VoiceModelItem) => {
              ChoiceRow({
                label: model.name,
                detail: [model.providerName, model.agent, model.estimate].filter((s: string) => !!s).join(' · '),
                group: 'vc-model',
                selected: model.id === this.data?.selectedModelId && model.providerId === this.data?.selectedProviderId,
                available: !this.saving,
                control: 'vc-model-' + model.providerId + '-' + model.agent + '-' + model.id,
                action: () => { this.selectLegacyModel(model); },
              })
            }, (model: VoiceModelItem) => model.providerId + ':' + model.agent + ':' + model.id)
          }

          if (this.activeVoices().length > 0) {
            Text($r('app.string.voice_call_voice_label')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%').padding({ left: 8, top: 6 })
            ForEach(this.activeVoices(), (voice: VoiceOptionItem) => {
              ChoiceRow({
                label: voice.name,
                group: 'vc-voice',
                selected: voice.id === this.data?.selectedVoice,
                available: !this.saving,
                control: 'vc-voice-' + voice.id,
                action: () => { this.saveVoice(voice.id); },
              })
            }, (voice: VoiceOptionItem) => voice.id)
          }

          Row({ space: 8 }) {
            TextInput({ text: this.customVoice, placeholder: $r('app.string.voice_call_custom_voice') })
              .layoutWeight(1)
              .enabled(!this.saving)
              .id('vc-custom-voice')
              .onChange((v: string) => { this.customVoice = v; })
            PillAction({
              label: $r('app.string.save'),
              available: !this.saving && !!this.customVoice.trim(),
              onTap: () => { this.saveVoice(this.customVoice); },
            })
          }.width('100%').padding({ top: 4 })

          if (this.data.isV2 && this.data.hasOverride) {
            OptionRow({
              label: $r('app.string.voice_call_reset_override'),
              value: '',
              control: 'vc-reset-override',
              action: () => { this.saveOverride(null); },
            })
          }
        }
      }.width('100%').padding({ bottom: 16 })
    }.width('100%').layoutWeight(1).align(Alignment.Top)
  }
}

@Component
export struct VoiceCallTranscriptSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  workspace?: Workspace;
  @Prop buddy: Companion = { key: '', host: '', id: '', title: '', avatar: '' };
  @Prop statusText: string = '';
  @Prop callPhase: string = '';
  @Prop callMuted: boolean = false;
  @Prop callText: string = '';
  @Prop callTurns: CallTurn[] = [];
  @Prop modelName: string = '';
  @Prop voiceName: string = '';
  onToggleMute: () => void = () => {};
  onOpenSettings: () => void = () => {};
  onEndCall: () => void = () => {};

  build() {
    Column({ space: 10 }) {
      Row({ space: 12 }) {
        CompanionAvatar({
          row: this.buddy,
          portraitSize: 44,
          load: (row: Companion, visible: () => boolean) =>
            this.workspace ? this.workspace.companionAvatar(row, visible) : Promise.resolve(''),
        })
        Column({ space: 2 }) {
          Text(this.buddy.title)
            .fontSize(17 * this.uiScale)
            .fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.ink'))
          if (this.statusText) {
            Text(this.statusText).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
          }
          Text($r('app.string.ai_generated')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
          if (this.modelName || this.voiceName) {
            Text([this.modelName, this.voiceName].filter((v: string) => !!v).join(' · '))
              .fontSize(12 * this.uiScale)
              .fontColor($r('app.color.muted'))
          }
        }.layoutWeight(1).alignItems(HorizontalAlign.Start)
        IconAction({
          icon: $r('sys.symbol.gearshape'),
          label: $r('app.string.voice_call_settings_title'),
          controlId: 'buddy-call-settings',
          onTap: () => { this.onOpenSettings(); },
        })
      }.width('100%').padding({ left: 4, right: 4 })

      Scroll() {
        Column({ space: 8 }) {
          if (this.callTurns.length === 0 && !this.callText) {
            Text($r('app.string.voice_call_transcript_empty'))
              .fontSize(14 * this.uiScale)
              .fontColor($r('app.color.muted'))
              .width('100%')
              .textAlign(TextAlign.Center)
              .margin({ top: 24 })
          }
          ForEach(this.callTurns, (turn: CallTurn) => {
            Column({ space: 3 }) {
              Text(turn.role === 'user' ? $r('app.string.voice_call_role_you') : this.buddy.title)
                .fontSize(12 * this.uiScale)
                .fontColor($r('app.color.muted'))
              Text(turn.text)
                .fontSize(15 * this.uiScale)
                .fontColor(turn.failed ? $r('app.color.danger') : $r('app.color.ink'))
                .copyOption(CopyOptions.InApp)
            }
              .width('100%')
              .alignItems(turn.role === 'user' ? HorizontalAlign.End : HorizontalAlign.Start)
              .padding(10)
              .backgroundColor($r('app.color.chip'))
              .borderRadius(12)
          }, (turn: CallTurn) => turn.id || (turn.role + ':' + turn.at))

          if (this.callText) {
            Column({ space: 2 }) {
              Text(this.callText)
                .fontSize(15 * this.uiScale)
                .fontColor($r('app.color.ink'))
                .copyOption(CopyOptions.InApp)
            }
              .width('100%')
              .alignItems(HorizontalAlign.Start)
              .padding(10)
              .backgroundColor($r('app.color.chip'))
              .borderRadius(12)
          }
        }.width('100%').padding({ bottom: 12 })
      }.width('100%').layoutWeight(1)

      Row({ space: 10 }) {
        if (this.callPhase && !['error', 'idle', 'connecting', 'microphone', 'paused'].includes(this.callPhase)) {
          PillAction({
            label: this.callMuted ? $r('app.string.buddy_call_unmute') : $r('app.string.buddy_call_mute'),
            onTap: () => { this.onToggleMute(); },
          })
        }
        PillAction({
          label: $r('app.string.buddy_call_end'),
          prominent: true,
          onTap: () => { this.onEndCall(); },
        })
      }.width('100%').justifyContent(FlexAlign.Center).padding({ top: 4, bottom: 4 })
    }.width('100%').layoutWeight(1)
  }
}
