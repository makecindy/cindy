import { Row as Item, Card, FollowUpAnswer, MediaInfo, WorkLine, CallLine, CallTranscript } from '../services/workspace';
import { MessageActionGlyph } from './CompanionMessageActions';
import { MessageAttachments } from './MessageAttachments';
import { AttachmentSizes } from '../services/messageAttachments';
import { RunMetrics } from '../services/workspace';
import { runMetricsText } from '../services/taskComposerInfo';
import { pasteboard } from '@kit.BasicServicesKit';
import { PillAction } from './Controls';

import { RoomStyledText } from './RoomStyledText';
import { AnswerBlock } from './AnswerBlock';
import { TaskTodoCard } from './TaskTodoCard';
import { TaskQuestionHistory } from './TaskQuestionHistory';
import { TaskWorkActivity } from './TaskWorkActivity';
import { AnswerImageActions, TaskAnswerCards } from '../services/richCards';
import { managementText, taskErrorTitle } from '../services/homeManagement';
import { workElapsed, messageBlocks, messageSpans, MessageBlock, MessageSpan, redactErrorDetails, userMessageCollapseInfo, UserMessageCollapseInfo } from '../services/taskModel';

@Component
export struct MessageBody {
  @StorageProp('messageTypeScale') private messageScale: number = 1;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop @Watch('refreshBlocks') value: string = '';
  @State private blocks: MessageBlock[] = [];
  @Prop fitContent: boolean = false;
  @Prop groupBody: boolean = false;
  @Prop prepared: MessageBlock[] | undefined = undefined;
  onMember: (id: string, x: number, y: number) => void = () => {};
  @Prop messageKey:string = '';
  cards?:TaskAnswerCards;
  images?:AnswerImageActions;
  @Prop linked:boolean = false;
  @Prop files: boolean = false;
  openLink: (url: string) => void = () => {};
  aboutToAppear(): void { this.refreshBlocks(); }
  private refreshBlocks(): void { this.blocks = messageBlocks(this.value, !!this.cards); }
  private async copy(value: string): Promise<void> {
    try {
      await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, value));
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.copied') });
    } catch { this.getUIContext().getPromptAction().showToast({ message: $r('app.string.copy_failed') }); }
  }

  build() {
    Column({ space: 7 }) {
      ForEach(this.prepared || this.blocks, (b: MessageBlock, index: number) => {
        if (b.kind === 'rich') {
          AnswerBlock({cards:this.cards,identity:this.messageKey + ':' + b.key,source:this.blocks[index]?.text || '',
            complete:this.blocks[index]?.complete === true,openLink:this.openLink,images:this.images,linked:this.linked})
        } else if (b.kind === 'code') {
          Column() {
          Button($r('app.string.copy_code')).height(44).alignSelf(ItemAlign.End).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
            .backgroundColor(Color.Transparent).onClick(() => this.copy(b.text))
          Text(b.text).fontFamily('monospace').fontSize(14 * this.messageScale).lineHeight(20 * this.messageScale).padding(10)
            .width('100%').borderRadius(8).backgroundColor($r('app.color.chip'))
            .fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
          }.width('100%').backgroundColor($r('app.color.chip')).borderRadius(8)
        } else if (b.kind === 'table') {
          Column() {
            Button($r('app.string.copy_table')).height(44).alignSelf(ItemAlign.End).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
              .backgroundColor(Color.Transparent).onClick(() => this.copy(b.text))
            Scroll() {
              Column() {
                ForEach(b.rows || [], (row: string[], i: number) => {
                  Row() {
                    ForEach(row, (cell: string, j: number) => {
                      if (b.cellSpans) {
                        Column() {
                          RoomStyledText({ runs: b.cellSpans[i][j], kind: 'table', header: i === 0, onMember: this.onMember, openLink: this.openLink })
                        }.width(132).padding(8).alignItems(HorizontalAlign.Start)
                      } else {
                        Text(cell).width(132).padding(8).fontSize(14 * this.messageScale).fontColor($r('app.color.ink')).fontWeight(i === 0 ? FontWeight.Bold : FontWeight.Normal)
                      }
                    }, (cell: string, j: number) => j.toString() + cell)
                  }.alignSelf(ItemAlign.Start).borderWidth({ bottom: 1 }).borderColor($r('app.color.line'))
                }, (row: string[], i: number) => i.toString() + row.join('|'))
              }
            }.scrollable(ScrollDirection.Horizontal).width('100%')
          }.width('100%').backgroundColor($r('app.color.panel')).borderRadius(8)
        } else if (b.spans) {
          Column() {
            RoomStyledText({ runs: b.spans, kind: b.kind, onMember: this.onMember, openLink: this.openLink })
          }.alignItems(HorizontalAlign.Start).padding({ left: b.kind === 'quote' ? 12 : 0 })
            .borderWidth({ left: b.kind === 'quote' ? 2 : 0 }).borderColor($r('app.color.line'))
        } else {
          Text() {
            ForEach(messageSpans(b.text, this.files), (s: MessageSpan) => {
              if (s.url) {
                Span(s.text).decoration({ type: TextDecorationType.Underline }).onClick(() => this.openLink(s.url!))
              } else {
                Span(s.text).fontWeight(s.bold || b.kind === 'heading' ? FontWeight.Bold : FontWeight.Normal)
                  .fontFamily(s.code ? 'monospace' : 'sans-serif')
              }
            })
          }.fontSize((this.groupBody ? 17 : b.kind === 'heading' ? 19 : 16) * this.messageScale).lineHeight((this.groupBody ? 26 : b.kind === 'heading' ? 28 : 24) * this.messageScale)
            .fontColor(b.kind === 'quote' ? $r('app.color.muted') : $r('app.color.ink')).copyOption(CopyOptions.InApp)
            .padding({ left: b.kind === 'quote' ? 12 : 0 }).borderWidth({ left: b.kind === 'quote' ? 2 : 0 }).borderColor($r('app.color.line'))
        }
      }, (block: MessageBlock, index: number) => index.toString() + block.kind + (block.spans || block.cellSpans ? JSON.stringify(block.spans || block.cellSpans) : block.kind === 'rich' ? this.messageKey : block.text))
    }.width(this.fitContent ? undefined : '100%').alignItems(HorizontalAlign.Start)
  }
}

@Component
struct VoiceCallHistory {
  @StorageProp('messageTypeScale') private messageScale: number = 1;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @StorageProp('interfaceLocale') private interfaceLocale: string = 'zh-CN';
  @Prop record: CallTranscript;
  @State expanded: boolean = false;

  private duration(): string | Resource {
    if (this.record.endedAt === undefined) return $r('app.string.call_saved');
    const seconds = Math.max(0, Math.floor((this.record.endedAt - this.record.startedAt) / 1000));
    const minutes = Math.floor(seconds / 60);
    return (minutes >= 60 ? Math.floor(minutes / 60) + ':' + String(minutes % 60).padStart(2, '0') : String(minutes)) +
      ':' + String(seconds % 60).padStart(2, '0');
  }

  private statusLabel(status: string): Resource {
    switch (status) {
      case 'sending': return $r('app.string.call_handoff_sending');
      case 'accepted': return $r('app.string.call_handoff_accepted');
      case 'completed': return $r('app.string.call_handoff_completed');
      case 'failed': return $r('app.string.call_handoff_failed');
      default: return $r('app.string.call_send_failed');
    }
  }

  build() {
    Column() {
      Button({ type: ButtonType.Normal }) {
        Row({ space: 8 }) {
          Text($r('app.string.call_history')).fontSize(15 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
          Text(this.duration()).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
          Blank()
          Text(new Date(this.record.startedAt).toLocaleString(this.interfaceLocale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }))
            .fontSize(12 * this.uiScale).fontColor($r('app.color.muted')).maxLines(1)
          SymbolGlyph(this.expanded ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_right'))
            .fontSize(13).fontColor([$r('app.color.muted')])
        }.width('100%').padding({ left: 12, right: 12 })
      }.id('voice-call-toggle').width('100%').constraintSize({ minHeight: 44 }).backgroundColor(Color.Transparent)
        .accessibilityDescription(this.expanded ? $r('app.string.call_collapse') : $r('app.string.call_expand'))
        .onClick(() => { this.expanded = !this.expanded; })
      if (this.expanded) {
        Column({ space: 10 }) {
          ForEach(this.record.lines, (line: CallLine) => {
            Column({ space: 3 }) {
              Text(line.role === 'user' ? $r('app.string.call_you') : $r('app.string.call_companion'))
                .fontSize(12 * this.uiScale).fontColor($r('app.color.muted'))
              if (line.text) {
                Text(line.text).fontSize(15 * this.messageScale).lineHeight(22 * this.messageScale).fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
              }
              if (line.status) { Text(this.statusLabel(line.status)).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')) }
            }.width('100%').alignItems(HorizontalAlign.Start)
          }, (_line: CallLine, index: number) => index.toString())
        }.id('voice-call-transcript').width('100%').padding({ left: 12, right: 12, bottom: 12 })
      }
    }.width('100%').borderRadius(12).borderWidth(0.5).borderColor($r('app.color.line')).backgroundColor($r('app.color.panel'))
  }
}

@Component
export struct WorkElapsed {
  @Prop metrics: RunMetrics | undefined = undefined;
  @Prop since: number = 0;
  @State now: number = Date.now();
  private timer: number = -1;
  aboutToAppear(): void { this.timer = setInterval(() => { this.now = Date.now(); }, 1000); }
  aboutToDisappear(): void { clearInterval(this.timer); }
  build() {
    Text(this.metrics ? runMetricsText(this.metrics, this.now) : workElapsed(this.now - this.since)).fontSize(12).fontColor($r('app.color.muted'))
  }
}

@Component
export struct TaskErrorCard {
  @StorageProp('colorBlindFriendly') private colorBlind: boolean = false;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @StorageProp('interfaceLocale') private interfaceLocale: string = 'zh-CN';
  @Prop cardId: string = 'task-error';
  @Prop @Watch('rawChanged') rawError: string = '';
  @Prop reason: string = '';
  @Prop waitingForComputer: boolean = false;
  @Prop resumeAt: number = 0;
  cancelWait: () => void = () => {};

  private localTime(): string {
    const date = new Date(this.resumeAt);
    return date.toLocaleString(this.interfaceLocale, {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
  }
  @Prop retryable: boolean = false;
  @Prop dismissable: boolean = false;
  @Prop busy: boolean = false;
  @Prop linked: boolean = true;
  @State private detailsOpen: boolean = false;
  onRetry: () => void = () => {};
  onDismiss: () => void = () => {};

  private rawChanged(): void {
    this.detailsOpen = false;
  }

  private retryLabel(): string {
    return managementText(
      this.interfaceLocale,
      this.reason === 'codex_reconnect_stalled' ? 'taskDetail.continueTask' : 'taskDetail.retrySend',
    );
  }

  build() {
    Column({ space: 10 }) {
      Row({ space: 8 }) {
        SymbolGlyph($r('sys.symbol.exclamationmark_circle'))
          .fontSize(16)
          .fontColor([(this.colorBlind ? $r('app.color.accessible_error') : $r('app.color.status_error'))])
          .margin({ top: 2 })
        Text(taskErrorTitle(this.interfaceLocale, this.reason, this.rawError, this.waitingForComputer))
          .id(this.cardId + '-title')
          .fontSize(14 * this.uiScale)
          .lineHeight(20 * this.uiScale)
          .fontColor($r('app.color.ink'))
          .copyOption(CopyOptions.InApp)
          .layoutWeight(1)
        if (this.dismissable) {
          Button({ type: ButtonType.Circle }) {
            SymbolGlyph($r('sys.symbol.xmark')).fontSize(14).fontColor([$r('app.color.muted')])
          }
          .id(this.cardId + '-dismiss')
          .width(44)
          .height(44)
          .margin({ top: -12, right: -12, bottom: -12 })
          .backgroundColor(Color.Transparent)
          .enabled(!this.busy && this.linked)
          .opacity(!this.busy && this.linked ? 1 : 0.5)
          .accessibilityText(managementText(this.interfaceLocale, 'taskDetail.dismissNotice'))
          .onClick(() => this.onDismiss())
        }
      }.width('100%').alignItems(VerticalAlign.Top)

      if (this.resumeAt > 0) {
        Text($r('app.string.quota_wait_until', this.localTime())).id('quota-wait')
          .width('100%').fontSize(14*this.uiScale).lineHeight(20*this.uiScale).fontColor($r('app.color.ink'))
        Button($r('app.string.quota_cancel_wait')).height(44).id('quota-cancel')
          .backgroundColor($r('app.color.chip')).fontColor($r('app.color.ink'))
          .enabled(!this.busy && this.linked).onClick(() => this.cancelWait())
      }
      if (this.retryable || this.rawError) {
        Column({ space: 8 }) {
          Flex({ wrap: FlexWrap.Wrap, alignItems: ItemAlign.Center }) {
            if (this.retryable) {
              Button({ type: ButtonType.Capsule }) {
                Text(this.retryLabel())
                  .fontSize(14 * this.uiScale)
                  .fontWeight(FontWeight.Medium)
                  .fontColor($r('app.color.ink'))
                  .maxLines(1)
              }
              .id(this.cardId + '-retry')
              .height(36)
              .padding({ left: 14, right: 14 })
              .margin({ right: 12, top: 2, bottom: 2 })
              .backgroundColor($r('app.color.chip'))
              .enabled(!this.busy && this.linked)
              .opacity(!this.busy && this.linked ? 1 : 0.5)
              .onClick(() => this.onRetry())
            }
            if (this.rawError) {
              Button({ type: ButtonType.Normal }) {
                Row({ space: 4 }) {
                  SymbolGlyph(this.detailsOpen ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_right'))
                    .fontSize(13)
                    .fontColor([$r('app.color.muted')])
                  Text(managementText(
                    this.interfaceLocale,
                    this.detailsOpen ? 'taskDetail.hideErrorDetails' : 'taskDetail.showErrorDetails',
                  ))
                    .fontSize(14 * this.uiScale)
                    .lineHeight(20 * this.uiScale)
                    .fontColor($r('app.color.muted'))
                }
              }
              .id(this.cardId + '-details-toggle')
              .height(44)
              .padding({ left: 4, right: 8 })
              .margin({ top: -4, bottom: -4 })
              .backgroundColor(Color.Transparent)
              .onClick(() => { this.detailsOpen = !this.detailsOpen; })
            }
          }.width('100%')

          if (this.detailsOpen && this.rawError) {
            Text(redactErrorDetails(this.rawError))
              .id(this.cardId + '-details-body')
              .fontSize(12 * this.uiScale)
              .lineHeight(18 * this.uiScale)
              .fontColor($r('app.color.muted'))
              .padding(10)
              .borderRadius(8)
              .backgroundColor($r('app.color.chat_code_surface'))
              .width('100%')
              .copyOption(CopyOptions.InApp)
          }
        }.width('100%').alignItems(HorizontalAlign.Start)
      }
    }
    .id(this.cardId)
    .width('100%')
    .padding(14)
    .backgroundColor($r('app.color.panel'))
    .borderWidth(0.5)
    .borderColor($r('app.color.line'))
    .borderRadius(12)
    .alignItems(HorizontalAlign.Start)
  }
}

@Component
export struct HistoryMessage {
  @StorageProp('messageTypeScale') private messageScale: number = 1;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @StorageProp('interfaceLocale') private interfaceLocale: string = 'zh-CN';
  @StorageProp('userBubbleFill') private bubbleFill: string = '';
  @StorageProp('userBubbleBorder') private bubbleBorder: string = '';

  cards?:TaskAnswerCards;
  followUp?: (drafts: FollowUpAnswer[]) => Promise<void>;
  questionJump?: (clientId: string) => void;
  @Prop questionWritable: boolean = false;
  toggleWork: () => void = () => {};
  @Prop files: boolean = false;
  locateQuote: (clientId: string) => void = () => {};
  @Prop @Watch('itemChanged') item: Item = { id: '', title: '' };
  @Prop linked: boolean = false;

  @State expanded: boolean = false;
  private lastItemId: string = '';
  openLink: (url: string) => void = () => {};
  sizes?: AttachmentSizes;
  qrOwner: () => string = () => '';
  loadOriginal?: (file: MediaInfo) => Promise<MediaInfo | undefined>;
  loadImage: (file: MediaInfo, visible: () => boolean, refresh: boolean) => Promise<string> = async () => '';
  preview: (file: MediaInfo, thumbnail: string) => void = () => {};

  aboutToAppear(): void {
    this.lastItemId = this.item.id;
  }

  private itemChanged(): void {
    if (this.item.id !== this.lastItemId) {
      this.lastItemId = this.item.id;
      this.expanded = false;
    }
  }

  private automationOriginText(): string {
    const name = this.item.automationOrigin?.scheduleName?.trim() || '';
    return name
      ? managementText(this.interfaceLocale, 'taskDetail.automationOriginNamed', { name })
      : managementText(this.interfaceLocale, 'taskDetail.automationOrigin');
  }

  private userBodyText(): string {
    return this.item.messageText ?? this.item.title;
  }

  private userCollapse(): UserMessageCollapseInfo {
    return userMessageCollapseInfo(this.userBodyText(), !!this.item.automationOrigin);
  }

  @Builder
  media() {
    if (this.item.media?.length) {
      MessageAttachments({ row: this.item, linked: this.linked, sizes: this.sizes, load: this.loadImage,
        loadOriginal: this.loadOriginal, qrOwner: this.qrOwner, open: this.preview })
    }
  }

  private agentStatus():ResourceStr {
    if (this.item.status === 'failed') return $r('app.string.operation_failed');
    if (this.item.status === 'stopped') return $r('app.string.subagent_stopped');
    if (this.item.running) return $r('app.string.working');
    return this.item.duration ? $r('app.string.task_worked',this.item.duration) : $r('app.string.goal_complete');
  }
  private activityLabel(): Resource {
    if (this.item.role === 'tool_use') return $r('app.string.tool_request');
    if (this.item.role === 'tool_result') return $r('app.string.tool_result');
    if (this.item.role === 'permission') return $r('app.string.permission');
    if (this.item.role === 'ask_user') return $r('app.string.ask');
    return $r('app.string.task_record');
  }

  build() {
    if (this.item.workStep) {
      TaskWorkActivity({ item: this.item, toggle: this.toggleWork })
    } else if (this.item.role === 'subagent') {
      Button({type:ButtonType.Normal}) {
        Row({space:8}) {
          if (this.item.running) { LoadingProgress().width(16).height(16) }
          else { SymbolGlyph($r('sys.symbol.person_2')).fontSize(16).fontColor([$r('app.color.muted')]) }
          Column({space:2}) {
            Text(this.item.agentType ? $r('app.string.subagent_typed',this.item.agentType) : $r('app.string.subagent_title'))
              .fontSize(15*this.uiScale).fontColor($r('app.color.ink')).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
            if (this.item.title) { Text(this.item.title).fontSize(13*this.uiScale).fontColor($r('app.color.muted')).maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis}) }
            Text(this.agentStatus()).fontSize(13*this.uiScale).fontColor($r('app.color.muted'))
          }.alignItems(HorizontalAlign.Start).layoutWeight(1)
          SymbolGlyph(this.item.expanded ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_right')).fontSize(13).fontColor([$r('app.color.muted')])
        }.width('100%')
      }.id('subagent-toggle-'+this.item.id).width('100%').constraintSize({minHeight:44}).backgroundColor($r('app.color.chip'))
        .accessibilityDescription($r('app.string.subagent_title')).onClick(this.toggleWork)
      if (this.item.expanded && this.item.pendingDetails) {
        Text(this.item.detailError ? $r('app.string.task_details_retry') : $r('app.string.task_details_loading')).fontColor($r('app.color.muted'))
      }
    } else if (this.item.role === 'agent-result') {
      Column({space:4}) {
        Text($r('app.string.subagent_result')).fontSize(12*this.uiScale).fontColor($r('app.color.muted'))
        Text(this.item.title).fontSize(15*this.messageScale).fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
      }.alignItems(HorizontalAlign.Start).width('100%')
    } else if (this.item.role === 'todo') {
      TaskTodoCard({ item: this.item, onToggle: this.toggleWork })
    } else if (this.item.role === 'work') {
      Button({ type: ButtonType.Normal }) {
        Row({ space: 8 }) {
          if (this.item.running) { LoadingProgress().width(15).height(15).color($r('app.color.muted')) }
          else { MessageActionGlyph({ icon: $r('app.media.task_work_layers'), glyphSize: 15 }) }
          Text(this.item.running ? $r('app.string.working') : this.item.title ? $r('app.string.task_worked', this.item.title) : $r('app.string.task_work_details'))
            .fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).layoutWeight(1)
          if (this.item.running && this.item.startedAt) { WorkElapsed({ since: this.item.startedAt }) }
          SymbolGlyph(this.item.expanded ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_right')).fontSize(13).fontColor([$r('app.color.muted')])
        }.width('100%')
      }.id('task-work-toggle').width('100%').height(44).padding(0).backgroundColor(Color.Transparent)
        .accessibilityDescription(this.item.expanded ? $r('app.string.task_work_close') : $r('app.string.task_work_open')).onClick(this.toggleWork)
      if (this.item.pendingDetails) {
        Text(this.item.detailError ? $r('app.string.task_details_retry') : $r('app.string.task_details_loading'))
          .fontSize(12 * this.uiScale).fontColor($r('app.color.muted'))
      }
      if (this.item.workLines?.length) {
        Button({ type: ButtonType.Normal }) {
          Column() {
            ForEach(this.item.workLines, (line: WorkLine) => {
              Row({ space: 6 }) {
                if (line.tool) {
                  if (line.settled) { SymbolGlyph($r('sys.symbol.checkmark')).fontSize(12).fontColor([$r('app.color.muted')]) }
                  else { LoadingProgress().width(12).height(12).color($r('app.color.muted')) }
                }
                Text(line.title).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).layoutWeight(1)
                  .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
              }.width('100%').constraintSize({ minHeight: 23 })
            }, (line: WorkLine) => line.id)
          }.padding({ left: 10 }).borderWidth({ left: 1 }).borderColor($r('app.color.line'))
        }.id('task-work-preview').width('100%').padding(0).backgroundColor(Color.Transparent)
          .accessibilityDescription($r('app.string.task_work_open')).onClick(this.toggleWork)
      }
    } else if (this.item.role === 'auto-resume') {
      Text(this.item.title).id('task-auto-resume-' + this.item.id)
        .width('100%').textAlign(TextAlign.Center).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
    } else if (this.item.questionHistory) {
      TaskQuestionHistory({ receipt: this.item.questionHistory, rowId: this.item.id, writable: this.questionWritable,
        submit: this.followUp, jump: this.questionJump })
    } else if (this.item.voiceCall) {
      VoiceCallHistory({ record: this.item.voiceCall })
    } else if (this.item.role === 'user') {
      Column({ space: 6 }) {
        if (this.item.automationOrigin) {
          Row({ space: 4 }) {
            SymbolGlyph($r('sys.symbol.timer')).fontSize(12).fontColor([$r('app.color.faint')])
            Text(this.automationOriginText())
              .id('message-automation-origin-' + this.item.id)
              .fontSize(12 * this.uiScale)
              .lineHeight(16 * this.uiScale)
              .fontColor($r('app.color.faint'))
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .flexShrink(1)
          }.width('100%').justifyContent(FlexAlign.End).padding({ left: 24 })
        }
        this.media()
        if (this.item.messageText !== '' || !this.item.media?.length || this.item.quote) {
          Column({ space: 6 }) {
            if (this.item.quote) { Text(this.item.quote.excerpt).fontSize(14 * this.messageScale).fontColor($r('app.color.muted')).padding({ left: 8 })
              .borderWidth({ left: 2 }).borderColor($r('app.color.line')).maxLines(2).onClick(() => this.locateQuote(this.item.quote?.clientId || '')) }
            if (this.item.messageText !== '' || !this.item.media?.length) {
              if (this.userCollapse().collapsible && !this.expanded) {
                Text(this.userBodyText()).fontSize(16 * this.messageScale).lineHeight(24 * this.messageScale)
                  .fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
                  .maxLines(this.userCollapse().maxLines).textOverflow({ overflow: TextOverflow.Ellipsis })
              } else {
                Text(this.userBodyText()).fontSize(16 * this.messageScale).lineHeight(24 * this.messageScale)
                  .fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
              }
              if (this.userCollapse().collapsible) {
                Button({ type: ButtonType.Normal }) {
                  Text(managementText(this.interfaceLocale, this.expanded ? 'taskDetail.collapse' : 'taskDetail.expand'))
                    .fontSize(13 * this.uiScale).lineHeight(18 * this.uiScale).fontColor($r('app.color.muted'))
                }
                .id('message-collapse-toggle-' + this.item.id)
                .backgroundColor(Color.Transparent)
                .padding({ top: 2, bottom: 2, left: 0, right: 8 })
                .margin({ top: -2, bottom: -2 })
                .constraintSize({ minHeight: 28 })
                .accessibilityText(managementText(this.interfaceLocale, this.expanded ? 'taskDetail.collapseMessage' : 'taskDetail.expandMessage'))
                .onClick(() => { this.expanded = !this.expanded; })
              }
            }
          }.id('task-user-bubble-' + this.item.id).alignItems(HorizontalAlign.Start).padding({ left: 12, right: 12, top: 8, bottom: 8 })
            .backgroundColor(this.item.ownBubble && this.bubbleFill ? this.bubbleFill : $r('app.color.panel'))
            .borderWidth(0.5).borderColor(this.item.ownBubble && this.bubbleBorder ? this.bubbleBorder : $r('app.color.line'))
            .borderRadius(12).constraintSize({ maxWidth: '86%' })
        }
      }.width('100%').alignItems(HorizontalAlign.End)
    } else if (this.item.role === 'assistant') {
      Column({ space: 4 }) {
        this.media()
        if (this.item.messageText || !this.item.media?.length) {
          MessageBody({ value: this.item.messageText ?? this.item.title, cards:this.cards,messageKey:this.item.clientId || this.item.id,
            files: this.files, openLink: this.openLink, linked:this.linked, images:{load:this.loadImage, open:this.preview,
              qrOwner:this.qrOwner, loadOriginal:this.loadOriginal} })
        }
      }.alignItems(HorizontalAlign.Start).width('100%')
    } else if (this.item.role === 'error') {
      TaskErrorCard({
        cardId: 'task-error-message-' + this.item.id,
        rawError: this.item.rawError || this.item.title,
        reason: this.item.errorReason || '',
        linked: this.linked,
      })
    } else {
      Column({ space: 4 }) {
        Button({ type: ButtonType.Normal }) {
          Row({ space: 8 }) {
            SymbolGlyph(this.expanded ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_right')).fontSize(13)
            Text(this.activityLabel()).fontSize(13 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted'))
            Text(this.item.title).maxLines(1).layoutWeight(1).textOverflow({ overflow: TextOverflow.Ellipsis })
              .fontSize(14 * this.uiScale).fontColor($r('app.color.ink'))
          }.width('100%')
        }.width('100%').height(44).backgroundColor(Color.Transparent).onClick(() => { this.expanded = !this.expanded; })
        if (this.expanded) {
          Text(this.item.detail || this.item.title).fontSize(14 * this.messageScale).lineHeight(20 * this.messageScale).fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
        }
      }.alignItems(HorizontalAlign.Start).width('100%').padding({ left: 12, top: 3, bottom: 3 })
        .borderWidth({ left: 2 }).borderColor($r('app.color.line'))
    }
  }
}

@Component
export struct InteractionPanel {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop card: Card = { id: '', revision: 0, kind: '', title: '', detail: '', questions: [] };
  @Prop available: boolean = true;
  openLink: (url: string) => void = () => {};
  @State armed: string = '';
  @State showPlan: boolean = false;
  decide: (choice: string, key?: string) => void = () => {};

  @Builder
  planReader() {
    Column({ space: 12 }) {
      Text(this.card.title).fontSize(20 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
      Scroll() { MessageBody({ value: this.card.detail, openLink: this.openLink }) }
        .layoutWeight(1).width('100%').align(Alignment.TopStart)
      Row({ space: 8 }) {
        PillAction({ label: $r('app.string.deny'), available: this.available, onTap: () => this.decide('deny') })
        PillAction({ label: $r('app.string.approve_plan'), prominent: true, available: this.available, onTap: () => this.decide('allow') })
      }
    }.width('100%').height('100%').padding(16).backgroundColor($r('app.color.canvas'))
  }

  build() {
    Column({ space: 10 }) {
      Text(this.armed && this.card.approvalKey === this.armed ? $r('app.string.review_risk') : this.card.title).fontSize(16 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
      Scroll() {
        Column({ space: 8 }) {
          if (this.armed && this.card.approvalKey === this.armed) {
            Text($r('app.string.risk_notice')).fontSize(15 * this.uiScale).fontWeight(FontWeight.Bold).fontColor($r('app.color.warning'))
          }
          if (this.card.risk) { Text(this.card.risk).fontSize(15 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.warning')) }
          if (this.card.code) { Text(this.card.code).fontFamily('monospace').fontSize(14 * this.uiScale).padding(8).backgroundColor($r('app.color.chip')).copyOption(CopyOptions.InApp) }
          if (this.card.kind === 'plan_review') {
            Text(this.card.detail).fontSize(16 * this.uiScale).maxLines(3).textOverflow({ overflow: TextOverflow.Ellipsis })
            PillAction({ label: $r('app.string.expand_plan'), onTap: () => { this.showPlan = true; } })
              .bindSheet($$this.showPlan, this.planReader, { height: SheetSize.LARGE, showClose: true, dragBar: true })
          } else if (this.card.detail) {
            Text(this.card.detail).width('100%').fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).copyOption(CopyOptions.InApp)
          }
        }.width('100%').alignItems(HorizontalAlign.Start)
      }.constraintSize({ maxHeight: this.showPlan ? '80%' : '55%' }).width('100%')
      if (this.card.kind === 'permission' || this.card.kind === 'plan_review') {
        Row({ space: 8 }) {
          PillAction({ label: $r('app.string.deny'), available: this.available, onTap: () => this.decide('deny') })
          PillAction({ label: this.card.kind === 'permission' ? (this.card.approvalKey && this.armed === this.card.approvalKey ? $r('app.string.confirm_risk') : $r('app.string.allow_once')) : $r('app.string.approve_plan'),
            prominent: true, available: this.available, onTap: () => {
              if (this.card.approvalKey && this.armed !== this.card.approvalKey) { this.armed = this.card.approvalKey; return; }
              const key = this.armed;
              this.armed = '';
              this.decide('allow', key);
            } })
        }
      }
    }.width('100%').alignItems(HorizontalAlign.Start).padding(12).borderRadius(12)
      .borderWidth(1).borderColor($r('app.color.line')).backgroundColor($r('app.color.panel'))
  }
}
