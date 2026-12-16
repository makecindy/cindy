import { IconAction, OptionRow, PillAction } from './Controls';
import { MessageBody } from './TaskContent';
import { ManagedField, ManagementView, PluginDetailInfo, ResourceAction } from '../services/homeManagement';
import { TaskActions, TaskPluginItem } from '../services/taskActions';
import { Row as OptionItem } from '../services/workspace';

@Component
export struct PluginDetailSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  view?: ManagementView;
  @Prop rowId: string = '';
  @Prop initialTitle: string = '';
  onLifecycle: (action: string) => void = () => {};
  openUrl: (url: string) => void = () => {};
  @State private loading: boolean = true;
  @State private busy: boolean = false;
  @State private info?: PluginDetailInfo = undefined;
  @State private subpage: string = 'detail';
  @State private readme: string = '';
  @State private activeAction?: ResourceAction = undefined;
  @State private values: Record<string, string> = {};
  @State private failure: string = '';

  aboutToAppear(): void {
    this.load();
  }

  private async load(): Promise<void> {
    if (!this.view || !this.rowId) return;
    this.loading = true;
    this.failure = '';
    try {
      this.info = await this.view.pluginDetail(this.rowId);
      if (this.info.readmeText) this.readme = this.info.readmeText;
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.loading = false;
    }
  }

  private async openReadme(): Promise<void> {
    if (!this.view || !this.info) return;
    this.subpage = 'readme';
    if (this.readme) return;
    this.busy = true;
    this.failure = '';
    try {
      this.readme = await this.view.pluginReadme(this.info.pluginId);
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  private updateField(id: string, val: string): void {
    const next: Record<string, string> = {};
    for (const k of Object.keys(this.values)) next[k] = this.values[k];
    next[id] = val;
    this.values = next;
  }

  private async submitAction(): Promise<void> {
    if (!this.view || !this.info || !this.activeAction || this.busy) return;
    this.busy = true;
    this.failure = '';
    try {
      const effects = await this.view.runPluginAction(this.info.pluginId, this.activeAction.id, this.values);
      for (const eff of effects) {
        if (eff.kind === 'toast' && eff.value) {
          this.getUIContext().getPromptAction().showToast({ message: eff.value });
        } else if (eff.kind === 'open-url' && eff.value) {
          this.openUrl(eff.value);
        }
      }
      this.subpage = 'detail';
      this.activeAction = undefined;
      await this.load();
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.busy = false;
    }
  }

  build() {
    Column({ space: 10 }) {
      Row({ space: 8 }) {
        if (this.subpage !== 'detail') {
          IconAction({ icon: $r('sys.symbol.chevron_left'), label: $r('app.string.back'), controlId: 'plugin-sub-back',
            onTap: () => { this.subpage = 'detail'; this.failure = ''; } })
        }
        Text(
          this.subpage === 'readme' ? $r('app.string.plugin_readme') :
          this.subpage === 'action' ? (this.activeAction?.title || $r('app.string.plugin_settings')) :
          (this.info?.name || this.initialTitle || $r('app.string.manage_plugins'))
        ).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).layoutWeight(1)
      }.width('100%').constraintSize({ minHeight: 44 }).padding({ right: 56 })

      if (this.failure) {
        Text(this.failure).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%')
      }

      if (this.loading && !this.info) {
        LoadingProgress().width(24).height(24).margin(12)
      } else if (this.subpage === 'readme') {
        Scroll() {
          Column({ space: 8 }) {
            if (this.busy && !this.readme) {
              LoadingProgress().width(24).height(24)
            } else if (this.readme) {
              MessageBody({ value: this.readme, messageKey: 'plugin-readme-' + (this.info?.pluginId || ''), linked: false })
            } else {
              Text($r('app.string.plugin_readme_empty')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted'))
            }
          }.width('100%')
        }.layoutWeight(1).width('100%').align(Alignment.Top)
      } else if (this.subpage === 'action' && this.activeAction) {
        Scroll() {
          Column({ space: 10 }) {
            ForEach(this.activeAction.fields, (f: ManagedField) => {
              Column({ space: 4 }) {
                Text(f.title).fontSize(14 * this.uiScale).fontColor($r('app.color.ink')).width('100%')
                if (f.kind === 'toggle') {
                  Toggle({ type: ToggleType.Switch, isOn: this.values[f.id] === 'true' }).selectedColor($r('app.color.action'))
                    .onChange((on: boolean) => this.updateField(f.id, String(on)))
                } else if (f.kind === 'select') {
                  Select(f.options.map((o: OptionItem): SelectOption => ({ value: o.title })))
                    .onSelect((idx: number) => { if (f.options[idx]) this.updateField(f.id, f.options[idx].id); })
                } else if (f.kind === 'multiline') {
                  TextArea({ text: this.values[f.id] || '' }).width('100%').onChange((v: string) => this.updateField(f.id, v))
                } else {
                  TextInput({ text: this.values[f.id] || '' }).width('100%').onChange((v: string) => this.updateField(f.id, v))
                }
              }.alignItems(HorizontalAlign.Start).width('100%')
            }, (f: ManagedField) => f.id)
            PillAction({ label: this.activeAction.title, prominent: true, available: !this.busy, onTap: () => this.submitAction() })
              .id('plugin-action-submit')
          }.width('100%')
        }.layoutWeight(1).width('100%').align(Alignment.Top)
      } else if (this.info) {
        Scroll() {
          Column({ space: 12 }) {
            Row({ space: 8 }) {
              if (this.info.version) {
                Text('v' + this.info.version).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
              }
              if (this.info.author) {
                Text('· ' + this.info.author).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
              }
              Blank()
              if (this.info.installed) {
                Text(this.info.enabled ? $r('app.string.mode_active') : $r('app.string.manage_disable'))
                  .fontSize(12 * this.uiScale).fontColor(this.info.enabled ? $r('app.color.action') : $r('app.color.muted'))
              }
            }.width('100%')
            if (this.info.description) {
              Text(this.info.description).fontSize(14 * this.uiScale).lineHeight(20 * this.uiScale).fontColor($r('app.color.ink')).width('100%')
            }
            Row({ space: 8 }) {
              if (this.info.installed) {
                PillAction({
                  label: this.info.enabled ? $r('app.string.manage_disable') : $r('app.string.manage_enable'),
                  prominent: !this.info.enabled,
                  available: !this.busy,
                  onTap: () => this.onLifecycle(this.info!.enabled ? 'disable' : 'enable'),
                })
                if (!this.info.builtin) {
                  PillAction({ label: $r('app.string.manage_uninstall'), available: !this.busy,
                    onTap: () => this.onLifecycle('uninstall') })
                }
              } else {
                PillAction({ label: $r('app.string.manage_install'), prominent: true, available: !this.busy,
                  onTap: () => this.onLifecycle('install') })
              }
            }.width('100%')

            if (this.info.hasReadme) {
              OptionRow({ label: $r('app.string.plugin_readme'), value: '', leadingIcon: $r('sys.symbol.doc_text'),
                control: 'plugin-open-readme', action: () => { this.openReadme(); } })
            }
            if (this.info.actions.length) {
              Divider().strokeWidth('1px').color($r('app.color.line'))
              Text($r('app.string.plugin_settings')).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted')).width('100%')
              ForEach(this.info.actions, (act: ResourceAction) => {
                OptionRow({ label: act.title, value: '', control: 'plugin-act-' + act.id, action: () => {
                  this.activeAction = act;
                  this.values = {};
                  if (act.fields.length) this.subpage = 'action';
                  else this.submitAction();
                } })
              }, (act: ResourceAction) => act.id)
            }
            if (this.info.permissions.length) {
              Divider().strokeWidth('1px').color($r('app.color.line'))
              Text($r('app.string.plugin_permissions')).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted')).width('100%')
              ForEach(this.info.permissions, (perm: string) => {
                Text('• ' + perm).fontSize(13 * this.uiScale).fontColor($r('app.color.ink')).width('100%')
              }, (perm: string) => perm)
            }
            if (this.info.tools.length) {
              Divider().strokeWidth('1px').color($r('app.color.line'))
              Text($r('app.string.plugin_tools', this.info.tools.length)).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted')).width('100%')
              ForEach(this.info.tools, (tool: string) => {
                Text(tool).fontSize(13 * this.uiScale).fontFamily('monospace').fontColor($r('app.color.muted')).width('100%')
              }, (tool: string) => tool)
            }
          }.width('100%')
        }.layoutWeight(1).width('100%').align(Alignment.Top)
      }
    }.width('100%').height('100%').padding(16)
  }
}

@Component
export struct TaskPluginsSheet {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  session?: TaskActions;
  openPluginManager: () => void = () => {};
  @State private loading: boolean = true;
  @State private items: TaskPluginItem[] = [];
  @State private failure: string = '';

  aboutToAppear(): void {
    this.load();
  }

  private async load(): Promise<void> {
    if (!this.session) return;
    this.loading = true;
    this.failure = '';
    try {
      this.items = await this.session.taskPlugins();
    } catch (e) {
      this.failure = (e as Error).message || '';
    } finally {
      this.loading = false;
    }
  }

  build() {
    Column({ space: 10 }) {
      if (this.failure) {
        Text(this.failure).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')).width('100%')
      }
      if (this.loading && !this.items.length) {
        LoadingProgress().width(24).height(24).margin(12)
      } else if (!this.items.length) {
        Text($r('app.string.task_plugins_empty')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).padding(12)
      } else {
        List() {
          ForEach(this.items, (item: TaskPluginItem) => {
            ListItem() {
              Row({ space: 10 }) {
                Column({ space: 2 }) {
                  Text(item.name).fontSize(15 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
                  if (item.description) {
                    Text(item.description).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
                  }
                }.layoutWeight(1).alignItems(HorizontalAlign.Start)
                Text(item.enabled ? $r('app.string.mode_active') : $r('app.string.manage_disable'))
                  .fontSize(12 * this.uiScale).fontColor(item.enabled ? $r('app.color.action') : $r('app.color.muted'))
              }.width('100%').padding({ top: 8, bottom: 8 })
            }
          }, (item: TaskPluginItem) => item.id)
        }.layoutWeight(1).width('100%')
      }
      PillAction({ label: $r('app.string.task_plugins_manage'), onTap: this.openPluginManager }).id('task-plugins-manage')
    }.width('100%').height('100%').padding({ left: 16, right: 16, bottom: 16 })
  }
}
