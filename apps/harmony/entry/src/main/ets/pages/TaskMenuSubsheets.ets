import { OptionRow, PillAction, IconAction } from './Controls';
import { PiTreeNode, PiTreeSnapshot, RewindImpact, SessionUsage, SnoozeChoice, SnoozePresets, TaskActions, UsageLine, CostLine, ResetOffer, snoozePresets } from '../services/taskActions';
import { pasteboard } from '@kit.BasicServicesKit';

interface FlattenedTreeNode {
  node: PiTreeNode;
  depth: number;
  active: boolean;
  current: boolean;
}

function flattenPiTree(snapshot: PiTreeSnapshot): FlattenedTreeNode[] {
  const out: FlattenedTreeNode[] = [];
  const activeSet = new Set<string>(snapshot.activePathIds || []);
  const walk = (node: PiTreeNode, depth: number, justBranched: boolean): void => {
    out.push({ node, depth, active: activeSet.has(node.id), current: snapshot.leafId === node.id });
    const branching = node.children.length > 1;
    const nextDepth = branching ? depth + 1 : (justBranched && depth > 0 ? depth + 1 : depth);
    for (const child of node.children) walk(child, nextDepth, branching);
  };
  for (const root of snapshot.roots) walk(root, 0, false);
  return out;
}

@Component
export struct TaskSnoozeSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop locale: string = 'zh-CN';
  @Prop snoozed: boolean = false;
  @Prop busy: boolean = false;
  choose: (until: string | null) => void = () => {};
  @State private custom: boolean = false;
  @State private picked: Date = new Date(Date.now() + 3600000);
  @State private invalid: boolean = false;
  private presets: SnoozePresets = { indefiniteUntil: '9999-12-31T23:59:59.999Z', options: [] };

  aboutToAppear(): void {
    this.presets = snoozePresets(this.locale);
    this.picked = new Date(Date.now() + 3600000);
    this.custom = false;
    this.invalid = false;
  }

  private presetLabel(opt: SnoozeChoice): Resource {
    switch (opt.id) {
      case 'oneHour': return $r('app.string.snooze_one_hour');
      case 'threeHours': return $r('app.string.snooze_three_hours');
      case 'thisEvening': return $r('app.string.snooze_this_evening');
      case 'tomorrow': return $r('app.string.snooze_tomorrow');
      default: return $r('app.string.snooze_next_week');
    }
  }

  private confirmCustom(): void {
    const ms = this.picked.getTime();
    const now = Date.now();
    if (!Number.isFinite(ms) || ms <= now || ms > now + 366 * 86400000) {
      this.invalid = true;
      return;
    }
    this.invalid = false;
    this.choose(new Date(ms).toISOString());
  }

  build() {
    Scroll() {
      Column({ space: 8 }) {
        if (this.snoozed) {
          OptionRow({ label: $r('app.string.snooze_clear'), value: '', control: 'snooze-clear',
            action: () => { if (!this.busy) this.choose(null); } })
        }
        if (!this.custom) {
          ForEach(this.presets.options, (opt: SnoozeChoice) => {
            OptionRow({ label: this.presetLabel(opt), value: opt.time, control: 'snooze-' + opt.id,
              action: () => { if (!this.busy) this.choose(opt.until); } })
          }, (opt: SnoozeChoice) => opt.id)
          OptionRow({ label: $r('app.string.snooze_indefinite'), value: '', control: 'snooze-indefinite',
            action: () => { if (!this.busy) this.choose(this.presets.indefiniteUntil); } })
          OptionRow({ label: $r('app.string.snooze_custom'), value: '', control: 'snooze-custom',
            action: () => { this.custom = true; this.invalid = false; } })
        } else {
          DatePicker({ start: new Date(), end: new Date(Date.now() + 365 * 86400000), selected: this.picked })
            .id('snooze-date-picker').onDateChange((d: Date) => {
              const next = new Date(this.picked.getTime());
              next.setFullYear(d.getFullYear(), d.getMonth(), d.getDate());
              this.picked = next;
              this.invalid = false;
            })
          TimePicker({ selected: this.picked }).useMilitaryTime(true).id('snooze-time-picker')
            .onChange((v: TimePickerResult) => {
              const next = new Date(this.picked.getTime());
              next.setHours(v.hour, v.minute, 0, 0);
              this.picked = next;
              this.invalid = false;
            })
          if (this.invalid) {
            Text($r('app.string.snooze_invalid_time')).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%')
          }
          Row({ space: 8 }) {
            PillAction({ label: $r('app.string.cancel'), available: !this.busy, onTap: () => { this.custom = false; } })
            PillAction({ label: $r('app.string.save'), prominent: true, available: !this.busy, onTap: () => this.confirmCustom() })
              .id('snooze-custom-confirm')
          }.width('100%')
        }
      }.width('100%').padding({ left: 16, right: 16, bottom: 16 })
    }.layoutWeight(1).width('100%').align(Alignment.Top)
  }
}

@Component
export struct PiSessionTreePanel {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  session?: TaskActions;
  @Prop disabled: boolean = false;
  onNavigated: () => void = () => {};
  @State private loading: boolean = false;
  @State private switching: string = '';
  @State private failure: string = '';
  @State private items: FlattenedTreeNode[] = [];
  private generation: number = 0;

  aboutToAppear(): void { this.load(); }

  private async load(): Promise<void> {
    if (!this.session) return;
    const gen = ++this.generation;
    this.loading = true; this.failure = '';
    try {
      const snap = await this.session.sessionTree();
      if (gen === this.generation) this.items = flattenPiTree(snap);
    } catch (e) {
      if (gen === this.generation) { this.items = []; this.failure = (e as Error).message || ''; }
    } finally {
      if (gen === this.generation) this.loading = false;
    }
  }

  private async selectNode(entry: FlattenedTreeNode): Promise<void> {
    if (!this.session || this.disabled || this.switching || entry.current) return;
    const gen = this.generation;
    this.switching = entry.node.id; this.failure = '';
    try {
      const snap = await this.session.navigateTree(entry.node.id);
      if (gen !== this.generation) return;
      if (snap) this.items = flattenPiTree(snap);
      this.onNavigated();
    } catch (e) {
      if (gen === this.generation) this.failure = (e as Error).message || '';
    } finally {
      if (gen === this.generation) this.switching = '';
    }
  }

  build() {
    Column({ space: 8 }) {
      if (this.failure) {
        Text(this.failure).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%').padding({ left: 16, right: 16 })
        PillAction({ label: $r('app.string.retry'), onTap: () => this.load() })
      }
      if (this.loading) {
        LoadingProgress().width(24).height(24).margin(16)
      } else if (!this.items.length && !this.failure) {
        Text($r('app.string.session_empty')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).padding(16)
      } else {
        List({ space: 4 }) {
          ForEach(this.items, (entry: FlattenedTreeNode) => {
            ListItem() {
              Button({ type: ButtonType.Normal }) {
                Row({ space: 8 }) {
                  SymbolGlyph(entry.current ? $r('sys.symbol.checkmark') : $r('sys.symbol.list_bullet'))
                    .fontSize(15).fontColor([entry.active ? $r('app.color.action') : $r('app.color.muted')])
                  Column({ space: 2 }) {
                    Text(entry.node.label || entry.node.preview || $r('app.string.branch_empty'))
                      .fontSize(15 * this.uiScale).fontColor($r('app.color.ink'))
                      .fontWeight(entry.current ? FontWeight.Medium : FontWeight.Normal)
                      .maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
                    if (entry.node.role) {
                      Text(entry.node.role).fontSize(12 * this.uiScale).fontColor($r('app.color.muted'))
                    }
                  }.layoutWeight(1).alignItems(HorizontalAlign.Start)
                  if (this.switching === entry.node.id) { LoadingProgress().width(16).height(16) }
                }.width('100%').padding({ left: 12 + Math.min(entry.depth, 5) * 16, right: 12, top: 10, bottom: 10 })
              }.id('pi-branch-' + entry.node.id).width('100%').borderRadius(10)
                .backgroundColor(entry.active ? $r('app.color.chip') : Color.Transparent)
                .enabled(!this.disabled && !this.switching && !entry.current)
                .onClick(() => this.selectNode(entry))
            }
          }, (entry: FlattenedTreeNode) => entry.node.id + ':' + (entry.current ? '1' : '0') + ':' + (entry.active ? '1' : '0'))
        }.layoutWeight(1).width('100%').padding({ left: 12, right: 12, bottom: 12 })
      }
    }.width('100%').layoutWeight(1)
  }
}

@Component
export struct TaskInfoPanel {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  session?: TaskActions;
  @Prop computer: string = '';
  @Prop workspaceLabel: ResourceStr = '';
  @Prop workspacePath: string = '';
  @Prop engine: string = '';
  @Prop model: string = '';
  @Prop permission: ResourceStr = '';
  @Prop canOpenFiles: boolean = false;
  @Prop extraDirs: string[] = [];
  @Prop canEditExtraDirs: boolean = false;
  openFiles: () => void = () => {};
  @State private usage?: SessionUsage = undefined;
  @State private offer?: ResetOffer = undefined;
  @State private loading: boolean = false;
  @State private busy: boolean = false;
  @State private newDir: string = '';
  @State private dirs: string[] = [];
  @State private failure: string = '';
  private generation: number = 0;

  aboutToAppear(): void {
    this.dirs = this.extraDirs.slice();
    this.loadUsage(false);
  }

  private async loadUsage(refresh: boolean): Promise<void> {
    if (!this.session) return;
    const gen = ++this.generation;
    this.loading = true; this.failure = '';
    try {
      this.dirs = this.session.extraDirs();
      const u = await this.session.usage(refresh);
      const o = await this.session.resetOffer().catch(() => undefined);
      if (gen === this.generation) { this.usage = u; this.offer = o; }
    } catch (e) {
      if (gen === this.generation) this.failure = (e as Error).message || '';
    } finally {
      if (gen === this.generation) this.loading = false;
    }
  }

  private async copyPath(): Promise<void> {
    if (!this.workspacePath) return;
    await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, this.workspacePath));
    this.getUIContext().getPromptAction().showToast({ message: $r('app.string.copied') });
  }

  private async saveExtraDirs(next: string[]): Promise<void> {
    if (!this.session || this.busy) return;
    this.busy = true; this.failure = '';
    try {
      this.dirs = await this.session.setExtraDirs(next);
      this.newDir = '';
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  private async triggerReset(): Promise<void> {
    if (!this.session || !this.offer || this.busy) return;
    const key = this.offer.key;
    this.busy = true; this.failure = '';
    try {
      const outcome = await this.session.resetQuota(key);
      this.getUIContext().getPromptAction().showToast({ message: outcome });
      await this.loadUsage(true);
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  @Builder
  private pairRow(label: ResourceStr, value: ResourceStr) {
    Row({ space: 8 }) {
      Text(label).fontSize(14 * this.uiScale).fontColor($r('app.color.muted'))
      Text(value).fontSize(14 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
        .textAlign(TextAlign.End).copyOption(CopyOptions.InApp)
    }.width('100%').padding({ top: 6, bottom: 6 })
  }

  build() {
    Scroll() {
      Column({ space: 12 }) {
        if (this.failure) {
          Text(this.failure).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%')
        }
        Row() {
          Text($r('app.string.session_usage')).fontSize(15 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).layoutWeight(1)
          IconAction({ icon: $r('sys.symbol.arrow_clockwise'), label: $r('app.string.refresh'), controlId: 'task-info-refresh',
            available: !this.loading && !this.busy, onTap: () => this.loadUsage(true) })
        }.width('100%')
        if (this.loading && !this.usage) {
          LoadingProgress().width(20).height(20)
        } else if (this.usage) {
          if (this.usage.context) { this.pairRow($r('app.string.session_context'), this.usage.context) }
          if (this.usage.cost) { this.pairRow($r('app.string.usage_cost'), this.usage.cost) }
          ForEach(this.usage.contextRows, (line: UsageLine) => { this.pairRow(line.label, line.value) }, (line: UsageLine) => line.label)
          if (this.usage.limits.length) {
            Divider().strokeWidth('1px').color($r('app.color.line'))
            Text($r('app.string.usage_limits')).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted')).width('100%')
            ForEach(this.usage.limits, (line: UsageLine) => { this.pairRow(line.label, line.value) }, (line: UsageLine) => line.label)
          }
          if (this.offer) {
            PillAction({ label: $r('app.string.usage_reset_action', this.offer.count), available: !this.busy,
              onTap: () => this.triggerReset() }).id('task-info-reset-quota')
          }
          if (this.usage.breakdown.length) {
            Divider().strokeWidth('1px').color($r('app.color.line'))
            ForEach(this.usage.breakdown, (item: CostLine) => {
              this.pairRow(item.model + (item.channel ? ' · ' + item.channel : ''), item.cost)
            }, (item: CostLine, i: number) => item.model + ':' + i)
          }
        }
        Divider().strokeWidth('1px').color($r('app.color.line'))
        this.pairRow($r('app.string.computer'), this.computer)
        this.pairRow($r('app.string.workspace_label'), this.workspacePath || this.workspaceLabel)
        if (this.workspacePath) {
          Row({ space: 8 }) {
            if (this.canOpenFiles) {
              PillAction({ label: $r('app.string.task_files'), onTap: this.openFiles }).id('task-info-open-files')
            }
            PillAction({ label: $r('app.string.copy_path'), onTap: () => this.copyPath() }).id('task-info-copy-path')
          }.width('100%')
        }
        if (this.engine) { this.pairRow($r('app.string.engine'), this.engine) }
        if (this.model) { this.pairRow($r('app.string.model'), this.model) }
        if (this.permission) { this.pairRow($r('app.string.permission_mode'), this.permission) }
        if (this.canEditExtraDirs || this.dirs.length) {
          Divider().strokeWidth('1px').color($r('app.color.line'))
          Text($r('app.string.session_extra_dirs')).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted')).width('100%')
          ForEach(this.dirs, (dir: string) => {
            Row({ space: 8 }) {
              Text(dir).fontSize(13 * this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1).copyOption(CopyOptions.InApp)
              if (this.canEditExtraDirs) {
                IconAction({ icon: $r('sys.symbol.xmark'), label: $r('app.string.remove_file', dir), available: !this.busy,
                  controlId: 'extra-dir-remove-' + dir,
                  onTap: () => this.saveExtraDirs(this.dirs.filter((d: string) => d !== dir)) })
              }
            }.width('100%')
          }, (dir: string) => dir)
          if (this.canEditExtraDirs) {
            Row({ space: 8 }) {
              TextInput({ text: this.newDir, placeholder: $r('app.string.workspace_path') }).id('extra-dir-input')
                .layoutWeight(1).fontSize(14 * this.uiScale).onChange((v: string) => { this.newDir = v; })
              IconAction({ icon: $r('sys.symbol.plus'), label: $r('app.string.session_add_dir'), controlId: 'extra-dir-add',
                available: !this.busy && !!this.newDir.trim(),
                onTap: () => {
                  const trimmed = this.newDir.trim();
                  if (this.dirs.includes(trimmed)) {
                    this.getUIContext().getPromptAction().showToast({ message: $r('app.string.extra_dir_exists') });
                    return;
                  }
                  this.saveExtraDirs([...this.dirs, trimmed]);
                } })
            }.width('100%')
          }
        }
      }.width('100%').padding({ left: 16, right: 16, bottom: 20 })
    }.layoutWeight(1).width('100%').align(Alignment.Top)
  }
}

@Component
export struct RewindPreviewPanel {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop impact: RewindImpact = { files: [], insertions: 0, deletions: 0, conversationOnly: true };
  @Prop busy: boolean = false;
  cancel: () => void = () => {};
  confirm: () => void = () => {};

  build() {
    Column({ space: 12 }) {
      Text($r('app.string.session_rewind_confirm')).fontSize(15 * this.uiScale).fontColor($r('app.color.ink')).width('100%')
      if (this.impact.conversationOnly) {
        Text($r('app.string.rewind_chat_only')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).width('100%')
      } else {
        Text($r('app.string.rewind_summary', String(this.impact.files.length), String(this.impact.insertions), String(this.impact.deletions)))
          .fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).width('100%')
        Scroll() {
          Column({ space: 4 }) {
            ForEach(this.impact.files, (file: string) => {
              Text(file).fontSize(13 * this.uiScale).fontFamily('monospace').fontColor($r('app.color.muted'))
                .width('100%').copyOption(CopyOptions.InApp)
            }, (file: string) => file)
          }.width('100%')
        }.constraintSize({ maxHeight: 240 }).width('100%')
      }
      Row({ space: 8 }) {
        PillAction({ label: $r('app.string.cancel'), available: !this.busy, onTap: this.cancel }).id('rewind-cancel')
        PillAction({ label: $r('app.string.session_rewind'), prominent: true, available: !this.busy, onTap: this.confirm }).id('rewind-confirm')
      }.width('100%')
    }.width('100%').padding({ left: 16, right: 16, bottom: 20 })
  }
}
