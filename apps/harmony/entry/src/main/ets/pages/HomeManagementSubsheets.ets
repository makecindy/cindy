import { ChoiceRow, IconAction, OptionRow, PillAction } from './Controls';
import {
  MachineStatusInfo,
  ManagementView,
  PeerUpdateStatus,
  ScheduleRunInfo,
  SessionImportItem,
} from '../services/homeManagement';

@Component
export struct DeviceMachineStatusCard {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  view?: ManagementView;
  @Prop hostId: string = '';
  @State private info?: MachineStatusInfo = undefined;
  @State private loading: boolean = false;

  aboutToAppear(): void {
    this.load();
  }

  private async load(): Promise<void> {
    if (!this.view || !this.hostId) return;
    this.loading = true;
    try {
      const res = await this.view.deviceMachineStatus(this.hostId);
      this.info = res || undefined;
    } catch {
      this.info = undefined;
    } finally {
      this.loading = false;
    }
  }

  build() {
    if (this.loading && !this.info) {
      Row() { LoadingProgress().width(18).height(18) }.width('100%').padding(12)
    } else if (this.info) {
      Column({ space: 6 }) {
        Row({ space: 8 }) {
          Text($r('app.string.device_machine_status')).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted')).layoutWeight(1)
          IconAction({ icon: $r('sys.symbol.arrow_clockwise'), label: $r('app.string.refresh'), controlId: 'device-status-refresh',
            available: !this.loading, onTap: () => this.load() })
        }.width('100%')
        if (this.info.cpuPercent >= 0) {
          Row() {
            Text('CPU').fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).layoutWeight(1)
            Text(this.info.cpuPercent + '%').fontSize(14 * this.uiScale).fontColor($r('app.color.ink'))
          }.width('100%')
        }
        if (this.info.memTotalGb > 0) {
          Row() {
            Text($r('app.string.device_memory')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).layoutWeight(1)
            Text((this.info.memAvailGb >= 0 ? this.info.memAvailGb + ' / ' : '') + this.info.memTotalGb + ' GB')
              .fontSize(14 * this.uiScale).fontColor($r('app.color.ink'))
          }.width('100%')
        }
        if (this.info.diskFreeGb >= 0) {
          Row() {
            Text($r('app.string.device_disk_free')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).layoutWeight(1)
            Text(this.info.diskFreeGb + ' GB').fontSize(14 * this.uiScale).fontColor($r('app.color.ink'))
          }.width('100%')
        }
        if (this.info.runningTasks >= 0) {
          Row() {
            Text($r('app.string.device_running_tasks')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).layoutWeight(1)
            Text(String(this.info.runningTasks)).fontSize(14 * this.uiScale).fontColor($r('app.color.ink'))
          }.width('100%')
        }
      }.width('100%').padding({ left: 16, right: 16, top: 10, bottom: 12 })
    }
  }
}

@Component
export struct PeerUpdateSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  view?: ManagementView;
  @Prop hostId: string = '';
  @Prop hostName: string = '';
  close: () => void = () => {};
  @State private loading: boolean = true;
  @State private busy: boolean = false;
  @State private status?: PeerUpdateStatus = undefined;
  @State private failure: string = '';

  aboutToAppear(): void {
    this.refresh(false);
  }

  private async refresh(force: boolean): Promise<void> {
    if (!this.view || !this.hostId) return;
    this.loading = true;
    this.failure = '';
    try {
      this.status = await this.view.peerUpdateStatus(this.hostId, force);
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.loading = false;
    }
  }

  private confirmInstall(): void {
    const target = this.status?.targetVersion || '';
    if (!target) return;
    const warning = this.status?.busy ? $r('app.string.peer_update_busy_warning') : $r('app.string.peer_update_confirm_body', target);
    this.getUIContext().showAlertDialog({
      title: $r('app.string.peer_update_title'),
      message: warning,
      primaryButton: { value: $r('app.string.cancel'), action: () => {} },
      secondaryButton: {
        value: $r('app.string.peer_update_install'),
        action: () => { this.install(target); }
      }
    });
  }

  private async install(expectedVersion: string): Promise<void> {
    if (!this.view || !this.hostId || this.busy) return;
    this.busy = true;
    this.failure = '';
    try {
      await this.view.peerUpdateInstall(this.hostId, expectedVersion);
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.peer_update_started') });
      await this.refresh(false);
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  private async toggleAutoUpdate(enabled: boolean): Promise<void> {
    if (!this.view || !this.hostId || this.busy) return;
    this.busy = true;
    this.failure = '';
    try {
      await this.view.peerUpdatePolicy(this.hostId, enabled);
      await this.refresh(false);
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  build() {
    Scroll() {
      Column({ space: 12 }) {
        Row({ space: 8 }) {
          Text($r('app.string.peer_update_title')).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).layoutWeight(1)
          IconAction({ icon: $r('sys.symbol.arrow_clockwise'), label: $r('app.string.refresh'), controlId: 'peer-update-refresh',
            available: !this.loading && !this.busy, onTap: () => this.refresh(true) })
        }.width('100%').padding({ right: 56 })
        if (this.hostName) {
          Text(this.hostName).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
        }
        if (this.failure) {
          Text(this.failure).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%')
        }
        if (this.loading && !this.status) {
          LoadingProgress().width(24).height(24)
        } else if (this.status) {
          if (this.status.state === 'unsupported') {
            Text($r('app.string.peer_update_unsupported')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
          } else {
            Row() {
              Text($r('app.string.settings_current_version')).fontSize(15 * this.uiScale).fontColor($r('app.color.muted')).layoutWeight(1)
              Text(this.status.currentVersion || '—').fontSize(15 * this.uiScale).fontColor($r('app.color.ink'))
            }.width('100%')
            if (this.status.targetVersion) {
              Row() {
                Text($r('app.string.peer_update_target_version')).fontSize(15 * this.uiScale).fontColor($r('app.color.muted')).layoutWeight(1)
                Text(this.status.targetVersion).fontSize(15 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.action'))
              }.width('100%')
            }
            if (this.status.state === 'up-to-date') {
              Text($r('app.string.peer_update_up_to_date')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
            } else if (this.status.state === 'available' || this.status.state === 'ready') {
              PillAction({ label: $r('app.string.peer_update_install'), prominent: true, available: !this.busy,
                onTap: () => this.confirmInstall() }).id('peer-update-install')
            } else if (this.status.state === 'downloading' || this.status.state === 'relaunching') {
              Text($r('app.string.peer_update_in_progress')).fontSize(14 * this.uiScale).fontColor($r('app.color.action')).width('100%')
            }
            if (this.status.canManageAutoUpdate) {
              Divider().strokeWidth('1px').color($r('app.color.line'))
              Row({ space: 12 }) {
                Text($r('app.string.peer_update_auto_idle')).fontSize(15 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
                Toggle({ type: ToggleType.Switch, isOn: this.status.autoRelaunchOnIdle }).id('peer-update-auto')
                  .enabled(!this.busy).selectedColor($r('app.color.action'))
                  .onChange((v: boolean) => { if (v !== this.status?.autoRelaunchOnIdle) this.toggleAutoUpdate(v); })
              }.width('100%').constraintSize({ minHeight: 48 })
            }
          }
        }
      }.width('100%').padding(16)
    }.width('100%').height('100%').align(Alignment.Top)
  }
}

@Component
export struct SessionImportSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  view?: ManagementView;
  @Prop hostId: string = '';
  @Prop hostName: string = '';
  onImported: (sessionId: string) => void = () => {};
  @State private loading: boolean = true;
  @State private busy: boolean = false;
  @State private unsupported: boolean = false;
  @State private items: SessionImportItem[] = [];
  @State private selectedKeys: string[] = [];
  @State private failure: string = '';

  aboutToAppear(): void {
    this.load();
  }

  private async load(): Promise<void> {
    if (!this.view || !this.hostId) return;
    this.loading = true;
    this.failure = '';
    try {
      const res = await this.view.listSessionImports(this.hostId);
      this.items = res.items;
      this.unsupported = res.unsupported;
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.loading = false;
    }
  }

  private toggleKey(id: string): void {
    if (this.selectedKeys.includes(id)) {
      this.selectedKeys = this.selectedKeys.filter((k: string) => k !== id);
    } else {
      this.selectedKeys = this.selectedKeys.concat(id);
    }
  }

  private async runImport(): Promise<void> {
    if (!this.view || !this.hostId || this.busy || !this.selectedKeys.length) return;
    this.busy = true;
    this.failure = '';
    try {
      const res = await this.view.importSessions(this.hostId, this.selectedKeys);
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.session_import_done', res.importedCount) });
      this.onImported(res.sessionId);
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  build() {
    Column({ space: 10 }) {
      Row({ space: 8 }) {
        Text($r('app.string.session_import_title')).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).layoutWeight(1)
        IconAction({ icon: $r('sys.symbol.arrow_clockwise'), label: $r('app.string.refresh'), controlId: 'import-refresh',
          available: !this.loading && !this.busy, onTap: () => this.load() })
      }.width('100%').padding({ right: 56 })
      if (this.hostName) {
        Text(this.hostName).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
      }
      if (this.failure) {
        Text(this.failure).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%')
      }
      if (this.loading && !this.items.length) {
        LoadingProgress().width(24).height(24).margin(12)
      } else if (this.unsupported) {
        Text($r('app.string.session_import_unsupported')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
      } else if (!this.items.length) {
        Text($r('app.string.session_import_empty')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
      } else {
        List() {
          ForEach(this.items, (item: SessionImportItem) => {
            ListItem() {
              ChoiceRow({
                label: item.title,
                detail: item.subtitle,
                group: 'session-import',
                control: 'import-item-' + item.id,
                multi: true,
                selected: this.selectedKeys.includes(item.id),
                available: !this.busy,
                action: () => this.toggleKey(item.id),
              })
            }
          }, (item: SessionImportItem) => item.id)
        }.layoutWeight(1).width('100%')
        PillAction({
          label: $r('app.string.session_import_action', this.selectedKeys.length),
          prominent: true,
          available: !this.busy && this.selectedKeys.length > 0,
          onTap: () => this.runImport(),
        }).id('session-import-confirm')
      }
    }.width('100%').height('100%').padding(16)
  }
}

@Component
export struct ScheduleRunDetailSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop run: ScheduleRunInfo = { id: '', status: '', startedAt: '', finishedAt: '', sessionId: '', summary: '', error: '' };
  openSession: (sessionId: string) => void = () => {};

  build() {
    Scroll() {
      Column({ space: 12 }) {
        Text($r('app.string.schedule_run_detail')).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).width('100%')
        Row() {
          Text($r('app.string.schedule_run_status')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).layoutWeight(1)
          Text(this.run.status || '—').fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
        }.width('100%')
        if (this.run.startedAt) {
          Row() {
            Text($r('app.string.schedule_run_started')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).layoutWeight(1)
            Text(this.run.startedAt).fontSize(14 * this.uiScale).fontColor($r('app.color.ink'))
          }.width('100%')
        }
        if (this.run.finishedAt) {
          Row() {
            Text($r('app.string.schedule_run_finished')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).layoutWeight(1)
            Text(this.run.finishedAt).fontSize(14 * this.uiScale).fontColor($r('app.color.ink'))
          }.width('100%')
        }
        if (this.run.summary) {
          Text(this.run.summary).fontSize(14 * this.uiScale).fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
            .width('100%').padding(12).backgroundColor($r('app.color.chip')).borderRadius(10)
        }
        if (this.run.error) {
          Text(this.run.error).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).copyOption(CopyOptions.InApp)
            .width('100%').padding(12).backgroundColor($r('app.color.chip')).borderRadius(10)
        }
        if (this.run.sessionId) {
          PillAction({ label: $r('app.string.schedule_run_open_task'), prominent: true,
            onTap: () => this.openSession(this.run.sessionId) }).id('schedule-run-open-task')
        }
      }.width('100%').padding(16)
    }.width('100%').height('100%').align(Alignment.Top)
  }
}
