import { LengthMetrics } from '@kit.ArkUI';
import { CompanionMessageActions, MessageActionGlyph, MessageCopyButton } from './CompanionMessageActions';
import { shareMessageImage } from './ShareMessage';
import { pasteboard } from '@kit.BasicServicesKit';
import { common } from '@kit.AbilityKit';
import systemShare from '@hms.collaboration.systemShare';
import { Row as Message, UsagePart } from '../services/workspace';

@Component
export struct MessageFooter {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @StorageProp('interfaceLocale') private interfaceLocale: string = 'zh-CN';
  @Prop row: Message = { id: '', title: '' };
  @Prop task: string = '';
  @Prop companion: boolean = false;
  @Prop managed: boolean = false;
  @Prop canRewind: boolean = false;
  @Prop canSide: boolean = false;
  manage: (action: string) => void = () => {};
  @Prop editing: boolean = false;
  link: (task: string, id: string) => string = () => '';
  addLink: (value: string) => void = () => {};
  edit: (task: string, id: string) => void = () => {};
  reply: () => void = () => {};
  fork: (task: string, id: string) => void = () => {};
  @State private now: number = Date.now();
  private timer: number = -1;

  private updateClock(visible: boolean): void {
    clearInterval(this.timer);
    if (!visible) return;
    this.now = Date.now();
    if (!this.companion && this.now - Date.parse(this.row.createdAt || '') < 86400000) {
      this.timer = setInterval(() => { this.now = Date.now(); }, 60000);
    }
  }

  aboutToDisappear(): void { clearInterval(this.timer); }

  private timeLabel(): ResourceStr {
    const date = new Date(this.row.createdAt || '');
    const time = date.getTime();
    if (!Number.isFinite(time)) return '';
    const minutes = Math.max(0, Math.floor((this.now - time) / 60000));
    if (minutes === 0) return $r('app.string.message_now');
    if (minutes < 60) return $r('app.string.message_minutes', minutes);
    if (minutes < 1440) return $r('app.string.message_hours', Math.floor(minutes / 60));
    const day = [date.getMonth() + 1, date.getDate()].map((n: number) => String(n).padStart(2, '0')).join('-');
    const clock = [date.getHours(), date.getMinutes()].map((n: number) => String(n).padStart(2, '0')).join(':');
    return (date.getFullYear() === new Date(this.now).getFullYear() ? '' : date.getFullYear() + '-') + day + ' ' + clock;
  }

  private text(): string {
    const body = this.row.messageText ?? this.row.title;
    const files = this.row.media?.map(file => file.name).filter((name: string) => !!name) || [];
    return [body, ...files].filter((part: string) => !!part).join('\n');
  }

  private usageLabel(): string {
    const resources = this.getUIContext().getHostContext()?.resourceManager;
    return (this.row.usage || []).map((part: UsagePart) => part.estimated && resources ?
      resources.getStringSync($r('app.string.message_value').id, part.value) : part.value).join(' + ');
  }

  private async copy(value: string): Promise<void> {
    if (!value) return;
    try {
      await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, value));
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.copied') });
    } catch { this.getUIContext().getPromptAction().showToast({ message: $r('app.string.copy_failed') }); }
  }

  private async share(): Promise<void> {
    try {
      const data = new systemShare.SharedData({ utd: 'general.plain-text', content: this.text() });
      await new systemShare.ShareController(data).show(this.getUIContext().getHostContext() as common.UIAbilityContext, {});
    } catch { this.getUIContext().getPromptAction().showToast({ message: $r('app.string.message_share_error') }); }
  }

  private confirmFork(): void {
    const task = this.task;
    const id = this.row.id;
    this.getUIContext().showAlertDialog({ message: $r('app.string.message_fork_prompt'),
      primaryButton: { value: $r('app.string.cancel'), action: () => {} },
      secondaryButton: { value: $r('app.string.message_fork'), action: () => this.fork(task, id) } });
  }

  @Builder
  time() {
    if (this.row.createdAt && Number.isFinite(Date.parse(this.row.createdAt))) {
      Text(this.timeLabel()).id('message-time').fontSize(12 * this.uiScale).lineHeight(24 * this.uiScale).maxLines(1).fontColor($r('app.color.faint'))
        .accessibilityDescription(new Date(this.row.createdAt).toLocaleString(this.interfaceLocale))
    }
  }

  @Builder
  icon(image: Resource, label: Resource, id: string, click: () => void) {
    Button({ type: ButtonType.Circle }) {
      MessageActionGlyph({ icon: image })
    }.id(id).width(44).height(44).padding(0).backgroundColor(Color.Transparent).accessibilityText(label).onClick(click)
  }

  @Builder
  menu() {
    Menu() {
      if (this.managed && this.canSide) {
        MenuItem({ content:$r('app.string.session_side_ask') }).id('ask-in-side').onClick(() => this.manage('side'))
      }
      if (this.companion) {
        MenuItem({ content: $r('app.string.message_copy') }).onClick(() => this.copy(this.text()))
        MenuItem({ content: $r('app.string.room_share_image') }).onClick(() => {
          shareMessageImage(this.getUIContext(), 'task-body-' + this.row.id).catch(() => this.getUIContext().getPromptAction().showToast({ message: $r('app.string.message_share_error') }));
        })
      }
      if ((this.row.editPlacement === 'menu' || (this.companion && !!this.row.editPlacement)) && !this.editing) {
        MenuItem({ content: $r('app.string.message_edit') }).id('message-edit-menu')
          .onClick(() => this.edit(this.task, this.row.id))
      }
      if (this.row.clientId && this.task) {
        MenuItem({ content: $r('app.string.message_link') }).onClick(() => this.copy(this.link(this.task, this.row.id)))
        if (!this.companion) { MenuItem({ content: $r('app.string.message_add_link') }).onClick(() => {
          const href = this.link(this.task, this.row.id);
          if (href) this.addLink(href);
        }) }
      }
      if (this.managed && this.canRewind && this.row.role === 'user') {
        MenuItem({ content:$r('app.string.session_rewind') }).id('rewind-message').onClick(() => this.manage('rewind'))
      }
      if (this.managed) {
        MenuItem({ content:$r('app.string.session_delete_message') }).id('delete-message').onClick(() => this.manage('delete'))
      }
      if (this.row.createdAt && Number.isFinite(Date.parse(this.row.createdAt))) {
        MenuItem({ content: new Date(this.row.createdAt).toLocaleString(this.interfaceLocale) }).enabled(false)
      }
    }
  }

  build() {
    if (this.companion) {
      Row() {
        CompanionMessageActions({ own: this.row.role === 'user', text: this.text(),
          showReply: !!this.task && !!this.row.clientId && !this.editing, showMore: !!((this.row.clientId && this.task) || this.row.createdAt),
          reply: this.reply }) { this.menu() }
      }.id('message-actions-' + this.row.id).width('100%').margin({ top: 4 })
        .padding({ left: this.row.role === 'assistant' ? 38 : 0 })
        .justifyContent(this.row.role === 'user' ? FlexAlign.End : FlexAlign.Start)
    } else {
      Flex({ direction: FlexDirection.Row, wrap: FlexWrap.Wrap,
        justifyContent: this.row.role === 'user' ? FlexAlign.End : FlexAlign.Start, alignItems: ItemAlign.Center,
        space: { main: LengthMetrics.vp(2), cross: LengthMetrics.vp(2) } }) {
        if (this.row.role === 'user') { this.time() }
        if (this.text()) { MessageCopyButton({ text: this.text() }) }
        this.icon($r('app.media.message_share'), $r('app.string.message_share'), 'message-share', () => this.share())
        if (this.row.forkable) {
          this.icon($r('app.media.message_fork'), $r('app.string.message_fork'), 'message-fork', () => this.confirmFork())
        }
        if (this.row.editPlacement === 'inline') {
          this.icon($r('app.media.message_edit'), $r('app.string.message_edit'), 'message-edit', () => this.edit(this.task, this.row.id))
        }
        if ((this.row.clientId && this.task) || this.row.createdAt) {
          Button({ type: ButtonType.Circle }) {
            MessageActionGlyph({ icon: $r('app.media.message_more') })
          }.id('message-more').width(44).height(44).padding(0).backgroundColor(Color.Transparent)
            .accessibilityText($r('app.string.more_actions')).bindMenu(this.menu)
        }
        if (this.row.role !== 'user') { this.time() }
        if (this.row.usage) {
          Text(this.usageLabel()).id('message-usage')
            .fontSize(12 * this.uiScale).lineHeight(24 * this.uiScale).fontColor($r('app.color.faint'))
        }
      }.id('message-actions-' + this.row.id).width('100%')
        .onVisibleAreaChange([0], (visible: boolean, ratio: number) => this.updateClock(visible && ratio > 0))
    }
  }
}
