import { LengthMetrics } from '@kit.ArkUI';
import { image } from '@kit.ImageKit';
import { AppWallpaper } from './AppWallpaper';
import { CompanionMessageActions } from './CompanionMessageActions';
import { CompanionAvatar, companionPortraitKey } from './CompanionAvatar';
import { JumpToBottomButton, IconAction, PillAction, GeneratedReplyLabel, ConversationAiNotice, generatedReplyImage } from './Controls';
import { AfterEditorLayout } from './AfterEditorLayout';
import { RoomMentionIdentity, roomMentionIdentity, roomMessageBlocks, isGeneratedRoomReply } from '../services/roomMessageText';
import { RoomMentionPicker, RoomMentionOption } from '../services/roomMentions';
import { MemberListSource } from './MemberListSource';
import { HistorySource } from './HistorySource';
import { MessageScrollPosition } from './MessageScroll';
import { MessageAttachments } from './MessageAttachments';
import { AttachmentSizes } from '../services/messageAttachments';
import { MessageBody } from './TaskContent';
import { shareMessageImage } from './ShareMessage';
import { Workspace, Companion, Row as Item, GroupProfile, GroupMember, Attachment, MediaInfo, RoomPending, RoomReaction, TrackedMention, TopicReply } from '../services/workspace';

@Component
export struct RoomConversation {
  @Prop keyboardShown: boolean = false;
  @StorageProp('messageTypeScale') private messageScale: number = 1;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @StorageProp('userBubbleFill') private bubbleFill: string = '';
  @StorageProp('userBubbleBorder') private bubbleBorder: string = '';

  @StorageProp('interfaceLocale') @Watch('membersChanged') private interfaceLocale: string = 'zh-CN';
  workspace?: Workspace;
  @Prop @Watch('roomChanged') buddy: Companion;
  @Prop @Watch('rowsChanged') rows: Item[] = [];
  @Prop @Watch('membersChanged') profile: GroupProfile | undefined = undefined;
  @Prop root: Item | undefined = undefined;
  @Prop @Watch('restorePending') pending: RoomPending | undefined = undefined;
  @Prop more: boolean = false;
  @Prop loading: boolean = false;
  @Prop failed: boolean = false;
  @Prop move: string = '';
  @Prop target: string = '';
  @Prop homeName: string = '';
  @Prop connected: boolean = true;
  sizes?: AttachmentSizes;
  preview: (row: Item, file: MediaInfo, thumbnail: string) => void = () => {};
  openLink: (url: string) => void = () => {};
  @State private text: string = '';
  @State private tracked: TrackedMention[] = [];
  @State private files: Attachment[] = [];
  @State private quote: string = '';
  @State private mentionHeight: number = 0;
  @State private mentionsOpen: boolean = false;
  @State private targets: Item[] = [];
  @State private pickingHost: boolean = false;
  @State private busy: boolean = false;
  @State private error: string = '';
  private active: boolean = true;
  private scroll: Scroller = new Scroller();
  private history: HistorySource = new HistorySource();
  private mentionMembers = new MemberListSource<RoomMentionOption>();
  private picker?: RoomMentionPicker;
  private pickerQuery?: string;
  private displayedOptions?: RoomMentionOption[];
  private input = new TextAreaController();
  @State private shownMember: RoomMentionIdentity | undefined = undefined;
  @State private memberX: number = 0;
  @State private memberY: number = 0;
  private identityRoom: string = '';
  private historyX: number = 0;
  private historyY: number = 0;
  private historyWidth: number = 0;
  private historyHeight: number = 0;
  private inputFocused: boolean = false;
  private selectionStart: number = 0;
  private selectionEnd: number = 0;
  private restoringSend: boolean = false;
  private lastMessage: Item | undefined = undefined;
  @State private historyPosition: MessageScrollPosition = new MessageScrollPosition();
  private rowsChanged(): void {
    this.history.replace(this.rows);
    const focus = this.workspace?.takeRoomFocus(this.buddy.key, this.root?.id || '');
    if (focus) {
      this.historyPosition.following = false;
      setTimeout(() => { if (this.active) this.locate(focus); }, 16);
    }
    const last = this.rows[this.rows.length - 1];
    if (last?.id !== this.lastMessage?.id) {
      this.historyPosition.observeTail(this.lastMessage, this.rows, true);
      if (last && this.historyPosition.following) {
        setTimeout(() => { if (this.active && this.historyPosition.following) this.scroll.scrollEdge(Edge.Bottom); }, 16);
      }
    }
    this.lastMessage = last;
  }
  private remember(): void {
    this.workspace?.saveRoomDraft(this.buddy.key, this.root?.id || '', { text: this.text, tracked: this.tracked, mentionIds: [], files: this.files, quoteId: this.quote });
  }
  private focusInput(): void { this.getUIContext().getFocusController().requestFocus('room-input'); }
  private restorePending(): void {
    if (!this.pending && this.restoringSend) { this.text = ''; this.tracked = []; this.files = []; this.quote = ''; }
    this.restoringSend = !!this.pending?.signature;
    if (this.pending) {
      this.text = this.pending.text; this.tracked = this.pending.tracked || []; this.files = this.pending.files; this.quote = this.pending.quoteId;
    }
    this.refreshMentions();
  }
  private roomChanged(): void {
    if (this.identityRoom !== this.buddy.key) this.shownMember = undefined;
  }
  private showMember(id: string, x: number, y: number): void {
    const identity = roomMentionIdentity(this.profile?.members.find((m: GroupMember) => m.id === id), this.interfaceLocale);
    if (!this.active || !identity) return;
    this.memberX = Math.max(1, Math.min(this.historyWidth - 1, x - this.historyX));
    this.memberY = Math.max(1, Math.min(this.historyHeight - 1, y - this.historyY));
    this.identityRoom = this.buddy.key;
    this.shownMember = identity;
  }
  private membersChanged(): void {
    if (this.shownMember) {
      this.shownMember = roomMentionIdentity(this.profile?.members.find((m: GroupMember) => m.key === this.shownMember?.member.key), this.interfaceLocale);
    }
    this.picker = undefined;
    this.pickerQuery = undefined;
    this.refreshMentions();
  }
  private refreshMentions(): void {
    if (!this.inputFocused || this.pending?.signature || !/[@＠]/.test(this.text)) {
      this.mentionsOpen = false; this.pickerQuery = undefined;
      return;
    }
    if (!this.picker) this.picker = new RoomMentionPicker(this.profile, this.interfaceLocale);
    const query = this.picker.query(this.text, this.selectionEnd)?.query;
    if (query === undefined) { this.mentionsOpen = false; this.pickerQuery = undefined; return; }
    if (query === this.pickerQuery) return;
    this.pickerQuery = query;
    const options = this.picker.options(query);
    this.mentionsOpen = options.length > 0;
    if (!this.mentionsOpen || this.displayedOptions === options) return;
    this.displayedOptions = options;
    this.mentionMembers.replace(options);
    const divider = options.length < 5 && options.some((row: RoomMentionOption) => row.divider);
    this.mentionHeight = Math.min(220, options.length * 44 + (divider ? 17 : 0));
  }
  private inputChanged(value: string): void {
    if (value === this.text) return;
    this.tracked = this.workspace!.roomEditedMentions(this.text, value, this.tracked, this.selectionStart, this.selectionEnd);
    this.selectionEnd = Math.max(0, Math.min(value.length, this.selectionEnd + value.length - this.text.length));
    this.selectionStart = this.selectionEnd;
    this.text = value;
    this.refreshMentions();
    this.remember();
  }
  aboutToAppear(): void { this.active = true; this.membersChanged(); this.restorePending(); this.rowsChanged(); }
  aboutToDisappear(): void { this.active = false; this.shownMember = undefined; }
  private async run(action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true; this.error = '';
    try { await action(); } catch (e) { if (this.active) this.error = (e as Error).message; }
    finally { if (this.active) this.busy = false; }
  }
  private taskState(state: string): ResourceStr {
    switch (state) {
      case 'started': return $r('app.string.room_task_started');
      case 'waiting': return $r('app.string.room_task_waiting');
      case 'completed': return $r('app.string.room_task_completed');
      case 'failed': return $r('app.string.room_task_failed');
      case 'cancelled': return $r('app.string.room_task_cancelled');
      case 'timed-out': return $r('app.string.room_task_timeout');
      default: return state;
    }
  }
  private bubblePadding(row: Item): Padding | number {
    if (row.role !== 'user') return 0;
    if (!this.buddy.group) return 10;
    const compact = !row.quote && row.title.length <= 140 && !row.title.includes('\n');
    return { left: 12, right: 12, top: compact ? 8 : 12, bottom: compact ? 8 : 12 };
  }
  private replyFaces(reply: TopicReply): GroupMember[] {
    const member = this.profile?.members.find((m: GroupMember) => m.id === reply.authorId);
    return member ? [member] : [];
  }
  private member(row: Item): Companion {
    return this.buddy.group ? this.profile?.members.find((m: GroupMember) => m.id === row.authorId) ||
      { key: row.authorId || row.id, id: row.authorId || '', host: this.buddy.host, title: row.author || '', avatar: row.author?.slice(0, 1) || '·' } : this.buddy;
  }
  private locate(id: string): void {
    const index = this.rows.findIndex((r: Item) => r.id === id);
    if (index >= 0) {
      this.historyPosition.following = false;
      this.scroll.scrollToIndex(index + 1, true, ScrollAlign.CENTER);
    }
    else this.getUIContext().getPromptAction().showToast({ message: $r('app.string.room_quote_outside') });
  }
  private async pick(kind: string): Promise<void> {
    await this.workspace!.pickRoomFiles(kind, this.files, (file: Attachment) => {
      if (this.active) { this.files = [...this.files, file]; this.remember(); }
    });
  }
  private mention(row: RoomMentionOption): void {
    const next = this.picker?.pick(this.text, this.selectionEnd, row, this.tracked);
    if (!next) return;
    this.text = next.text; this.tracked = next.tracked;
    this.selectionStart = next.caret; this.selectionEnd = next.caret;
    this.refreshMentions();
    this.remember(); this.focusInput();
    this.getUIContext().postFrameCallback(new AfterEditorLayout(() => {
      if (this.active && this.inputFocused && this.text === next.text) this.input.caretPosition(next.caret);
    }));
  }
  private async send(): Promise<void> {
    const mentions = this.pending?.signature ? this.pending.mentionIds : this.workspace!.roomMentionIds(this.text, this.tracked);
    await this.workspace!.sendRoom(this.text, mentions, this.files, this.quote);
    if (this.active) { this.text = ''; this.tracked = []; this.files = []; this.quote = ''; this.refreshMentions(); this.remember(); this.historyPosition.pin(); this.scroll.scrollEdge(Edge.Bottom); }
  }
  private async chooseTarget(): Promise<void> {
    const devices = await this.workspace!.roomTargets();
    if (this.active) { this.targets = devices; this.pickingHost = true; }
  }
  private confirmMove(host: Item): void {
    this.pickingHost = false;
    this.getUIContext().showAlertDialog({ message: $r('app.string.room_move_confirm', host.title),
      primaryButton: { value: $r('app.string.cancel'), action: () => {} },
      secondaryButton: { value: $r('app.string.room_move'), action: () => this.run(() => this.workspace!.moveRoom(host.id, false)) } });
  }
  @Builder
  hostSheet() {
    Column() {
      Text($r('app.string.room_move')).fontSize(18 * this.uiScale).fontColor($r('app.color.ink')).padding(12)
      if (!this.targets.length) { Text($r('app.string.room_no_hosts')).fontSize(16 * this.uiScale).fontColor($r('app.color.muted')).padding(12) }
      List() {
        ForEach(this.targets, (host: Item) => {
          ListItem() { Button(host.title).fontSize(16 * this.uiScale).width('100%').fontColor($r('app.color.ink')).backgroundColor(Color.Transparent).onClick(() => this.confirmMove(host)) }
        }, (host: Item) => host.id)
      }.layoutWeight(1)
    }.width('100%').height('100%').padding(16)
  }
  @Builder
  rowMenu(row: Item) {
    Menu() {
      if (this.profile?.writable && !this.buddy.host) {
        ForEach(['👍','❤️','🎉','👀'], (emoji: string) => {
          MenuItem({ content: emoji }).onClick(() => this.run(() => this.workspace!.reactToRoomMessage(row.id,emoji,!row.reactions?.some((r:RoomReaction) => r.emoji === emoji && r.me))))
        })
      }
      if (row.createdAt && Number.isFinite(Date.parse(row.createdAt))) {
        MenuItem({ content: new Date(row.createdAt).toLocaleString(this.interfaceLocale) }).id('room-message-time').enabled(false)
      }
      if (!this.root && !this.buddy.host) {
        MenuItem({ content: row.replyCount ? $r('app.string.room_topic_open') : $r('app.string.room_topic_create') }).id('room-topic').onClick(() => this.run(() => this.workspace!.openRoomThread(row.id)))
      }
      if (!this.buddy.host) {
        MenuItem({ content: $r('app.string.room_share_image') }).id('room-share-image')
          .onClick(() => this.run(() => this.shareImage(row)))
      }
    }
  }
  @Builder
  identityCard() {
    if (this.shownMember) {
      Row({ space: 12 }) {
        CompanionAvatar({ row: this.shownMember.member, portraitSize: 40, load: (m: Companion, visible: () => boolean) => this.workspace!.companionAvatar(m, visible) })
        Column({ space: 4 }) {
          Row({ space: 6 }) {
            Text(this.shownMember.name).fontSize(16 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).flexShrink(1)
            if (this.shownMember.external) {
              Text(this.shownMember.external).fontSize(12 * this.uiScale).fontColor($r('app.color.muted')).padding({ left: 4, right: 4 }).backgroundColor($r('app.color.chip')).borderRadius(4)
            }
          }
          if (this.shownMember.displayName) { Text(this.shownMember.displayName).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')) }
          if (this.shownMember.orgDetail) { Text(this.shownMember.orgDetail).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')) }
          if (this.shownMember.caption) { Text(this.shownMember.caption).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')) }
        }.alignItems(HorizontalAlign.Start).layoutWeight(1)
      }.id('room-mention-identity').width(Math.min(280, this.historyWidth - 32)).padding(16)
    }
  }
  @Builder
  quoted(row: Item) {
      if (row.quote) {
        Text([row.quote.authorName, row.quote.excerpt].filter((s: string) => !!s).join(' · ')).maxLines(2)
          .fontSize(14 * this.messageScale).padding({ left: 8 }).borderWidth({ left: 2 }).borderColor($r('app.color.line')).fontColor($r('app.color.muted'))
          .onClick(() => this.locate(row.quote?.messageId || ''))
      }
  }
  private shareImage(row: Item): Promise<void> {
    const generated = isGeneratedRoomReply(row, !!this.buddy.group);
    if (this.buddy.group && generated) {
      return shareMessageImage(this.getUIContext(), 'room-content-' + row.id, this.sharedRoomImage.bind(this, row));
    }
    return shareMessageImage(this.getUIContext(), 'room-body-' + row.id,
      generated ? generatedReplyImage.bind(this) : this.sharedRoomImage.bind(this, undefined));
  }
  @Builder
  groupAuthor(row: Item, sharing: boolean) {
    Flex({ alignItems: ItemAlign.Center, space: { main: LengthMetrics.vp(5) } }) {
      Text(row.author || $r('app.string.call_companion')).fontSize(15 * this.messageScale).lineHeight(20 * this.messageScale).flexShrink(1)
        .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).fontColor($r('app.color.muted'))
      if (sharing) {
        GeneratedReplyLabel().flexShrink(0)
      } else if (isGeneratedRoomReply(row, true)) {
        Text($r('app.string.group_ai_badge')).id('room-ai-badge-' + row.id)
          .fontSize(11 * this.uiScale).lineHeight(15 * this.uiScale).fontWeight(FontWeight.Bold)
          .fontColor($r('app.color.group_ai_badge')).backgroundColor($r('app.color.group_ai_badge_surface'))
          .padding({ left: 4, right: 4 }).borderRadius(4).flexShrink(0)
          .accessibilityText($r('app.string.ai_generated'))
      }
    }.constraintSize({ minHeight: 28 })
  }
  @Builder
  sharedRoomImage(groupReply: Item | undefined, pixels: image.PixelMap, width: number, height: number) {
    Column({ space: 6 }) {
      if (groupReply) { this.groupAuthor(groupReply, true) }
      Image(pixels).width(width).height(height)
    }.width(width).alignItems(HorizontalAlign.Start).backgroundColor($r('app.color.canvas'))
  }
  @Builder
  body(row: Item) {
    Column({ space: 6 }) {
      if (this.buddy.group && !row.continued && row.role !== 'user' && (row.author || isGeneratedRoomReply(row, true))) {
        this.groupAuthor(row, false)
      }
      this.messageContent(row)
    }.margin({ bottom: this.buddy.group && row.interactive ? 4 : 0 })
      .id('room-body-' + row.id).width('100%').alignItems(row.role === 'user' ? HorizontalAlign.End : HorizontalAlign.Start)
  }
  @Builder
  messageContent(row: Item) {
    Column({ space: 6 }) {
      if (row.role !== 'user') { this.quoted(row) }
      if (row.media?.length) {
        MessageAttachments({ row: row, room: true, sizes: this.sizes, linked: this.connected,
          identify: !this.buddy.host, load: (f: MediaInfo, visible: () => boolean, refresh: boolean) => this.workspace!.roomThumbnail(row.id, f.id || f.path || '', visible, refresh),
          open: (f: MediaInfo, thumbnail: string) => this.preview(row, f, thumbnail) })
      }
      if (row.title?.trim() || row.taskCard || (row.role === 'user' && row.quote)) {
        Column({ space: 5 }) {
          if (row.role === 'user') { this.quoted(row) }
          if (row.title) {
            MessageBody({ value: row.title, fitContent: row.role === 'user', groupBody: !!this.buddy.group,
              prepared: this.buddy.group ? roomMessageBlocks(row, this.profile?.members, !this.buddy.host) : undefined,
              onMember: (id: string, x: number, y: number) => this.showMember(id, x, y), openLink: this.openLink })
          }
          if (row.taskCard) {
            Column({ space: 4 }) {
              Text(row.taskCard.title).fontSize(16 * this.messageScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
              Text(this.taskState(row.taskCard.state)).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
              if (row.taskCard.summary) { Text(row.taskCard.summary).fontSize(14 * this.messageScale).fontColor($r('app.color.ink')) }
            }.alignItems(HorizontalAlign.Start).padding(12).backgroundColor($r('app.color.chip')).borderRadius(12)
          }
        }.alignItems(HorizontalAlign.Start).padding(this.bubblePadding(row))
          .backgroundColor(row.role === 'user' ? (this.bubbleFill || $r('app.color.panel')) : Color.Transparent)
          .borderWidth(row.role === 'user' ? (this.buddy.group ? '1px' : this.bubbleBorder ? 0.5 : 0) : 0).borderColor(this.bubbleBorder || $r('app.color.line')).borderRadius(12)
      }
    }.id('room-content-' + row.id).width('100%').alignItems(row.role === 'user' ? HorizontalAlign.End : HorizontalAlign.Start)
  }
  @Builder
  message(row: Item) {
    Column() {
      if (row.stamp) { Text(row.stamp).id('room-time-group').fontSize(12 * this.uiScale).fontColor($r('app.color.muted')).padding(8) }
      Row({ space: 10 }) {
        if (row.role !== 'user') {
          if (row.continued) { Blank().width(28) }
          else {
            ForEach([this.member(row)], (m: Companion) => {
              CompanionAvatar({ row: m, portraitSize: 28, load: (c: Companion, v: () => boolean) => this.workspace!.companionAvatar(c, v) })
                .margin({ top: this.buddy.group ? 2 : 0 })
            }, (m: Companion) => companionPortraitKey(m))
          }
        }
        Column() {
          this.body(row)
          if (this.buddy.group && row.interactive) {
            if (row.reactions?.length) {
              Flex({wrap:FlexWrap.Wrap}) {
                ForEach(row.reactions, (reaction: RoomReaction) => {
                  Button(reaction.emoji+' '+reaction.count).enabled(!!this.profile?.writable && !this.buddy.host)
                    .backgroundColor(reaction.me ? $r('app.color.action') : $r('app.color.chip'))
                    .fontColor(reaction.me ? $r('app.color.on_action') : $r('app.color.ink'))
                    .onClick(() => this.run(() => this.workspace!.reactToRoomMessage(row.id,reaction.emoji,!reaction.me)))
                }, (reaction: RoomReaction) => reaction.emoji)
              }
            }
            if (row.replyCount && !this.root && !this.buddy.host) {
              if (row.topicReplies) {
                Column({ space: 6 }) {
                  Text($r('app.string.room_replies', row.replyCount)).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted'))
                  ForEach(row.topicReplies, (reply: TopicReply) => {
                    Row({ space: 6 }) {
                      ForEach(this.replyFaces(reply), (m: GroupMember) => {
                        CompanionAvatar({ row: m, portraitSize: 18, load: (c: Companion, v: () => boolean) => this.workspace!.companionAvatar(c, v, true) })
                      }, (m: GroupMember) => companionPortraitKey(m))
                      if (reply.author) {
                        Text(reply.author).fontSize(14 * this.messageScale).fontWeight(FontWeight.Bold).fontColor($r('app.color.ink'))
                          .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).constraintSize({ maxWidth: '40%' })
                      }
                      Text(reply.text).fontSize(14 * this.messageScale).fontColor($r('app.color.ink'))
                        .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
                      if (reply.time) {
                        Text(reply.time).fontSize(12 * this.uiScale).fontColor($r('app.color.faint')).maxLines(1).flexShrink(0)
                          .constraintSize({ maxWidth: '30%' }).textOverflow({ overflow: TextOverflow.Ellipsis })
                      }
                    }.width('100%')
                  }, (reply: TopicReply) => [reply.id, reply.authorId, reply.author, reply.text, reply.time].join(':'))
                }.id('room-topic-' + row.id).width('100%').alignItems(HorizontalAlign.Start).padding(10)
                  .backgroundColor($r('app.color.chip')).borderRadius(12).accessibilityGroup(true)
                  .onClick(() => this.run(() => this.workspace!.openRoomThread(row.id)))
              } else {
                Button($r('app.string.room_replies', row.replyCount)).fontSize(16 * this.uiScale).height(44).fontColor($r('app.color.muted')).backgroundColor(Color.Transparent)
                  .onClick(() => this.run(() => this.workspace!.openRoomThread(row.id)))
              }
            }
            CompanionMessageActions({ group: true, own: row.role === 'user', text: row.title, messageId: row.id,
              showReply: !this.buddy.host && !this.root, replyEnabled: !!this.profile?.writable && !this.pending?.signature,
              showMore: !this.buddy.host || !!row.createdAt, reply: () => { this.quote = row.id; this.remember(); this.focusInput(); } }) {
              this.rowMenu(row)
            }
          }
        }.layoutWeight(row.role === 'user' ? 0 : 1).width(row.role === 'user' ? '86%' : undefined).alignItems(row.role === 'user' ? HorizontalAlign.End : HorizontalAlign.Start)
      }.width('100%').justifyContent(row.role === 'user' ? FlexAlign.End : FlexAlign.Start).alignItems(VerticalAlign.Top)
    }.width('100%').padding({ left: 16, right: 16 })
  }
  @Builder
  attachments() {
    Menu() {
      MenuItem({ content: $r('app.string.session_camera') }).onClick(() => this.run(() => this.pick('camera')))
      MenuItem({ content: $r('app.string.album') }).onClick(() => this.run(() => this.pick('image')))
      MenuItem({ content: $r('app.string.file') }).onClick(() => this.run(() => this.pick('file')))
    }
  }
  @Builder
  mentionOption(option: RoomMentionOption) {
    Column() {
      if (option.divider) {
        Divider().strokeWidth(0.5).color($r('app.color.line')).margin({ left: 12, right: 12, top: 8, bottom: 8 })
      }
      Button({ type: ButtonType.Normal }) {
        Row({ space: 8 }) {
          if (option.member) {
            CompanionAvatar({ row: option.member, portraitSize: 24,
              load: (m: Companion, visible: () => boolean) => this.workspace!.companionAvatar(m, visible) })
          } else {
            Stack() { SymbolGlyph($r('sys.symbol.person_2')).fontSize(16).fontColor([$r('app.color.muted')]) }
              .width(24).height(24).borderRadius(12).backgroundColor($r('app.color.chip'))
          }
          Text(option.label).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
            .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
          if (option.hint) {
            Text(option.hint).fontSize(12 * this.uiScale).fontColor($r('app.color.muted')).maxLines(1)
          }
        }.width('100%').padding({ left: 12, right: 12 })
      }.width('100%').height(44).padding(0).borderRadius(0).backgroundColor(Color.Transparent)
        .id('room-mention-opt-' + option.id).accessibilityText(option.hint ? option.label + ', ' + option.hint : option.label)
        .focusOnTouch(false).onClick(() => this.mention(option))
    }.width('100%')
  }
  @Builder
  mentionMenu() {
    Column() {
      List() {
        LazyForEach(this.mentionMembers, (option: RoomMentionOption) => {
          ListItem() { this.mentionOption(option) }
        }, (option: RoomMentionOption) => JSON.stringify([option.id, option.label, option.hint, option.divider,
          option.member ? companionPortraitKey(option.member) : '']))
      }.width('100%').height(this.mentionHeight).scrollBar(BarState.Auto)
    }.id('room-mention-menu').width('100%').padding({ top: 4, bottom: 4 })
      .backgroundColor($r('app.color.panel')).border({ width: 0.5, color: $r('app.color.line'), radius: 16 }).clip(true)
      .visibility(this.mentionsOpen ? Visibility.Visible : Visibility.None)
  }
  @Builder
  composer() {
    Column({ space: 4 }) {
      if (this.pending?.signature) { Text($r('app.string.room_send_uncertain')).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')) }
      if (this.mentionHeight > 0) { this.mentionMenu() }
      if (this.quote) {
        Button('↩  ' + (this.rows.find((r: Item) => r.id === this.quote)?.title || '') + '  ×').fontSize(16 * this.messageScale).enabled(!this.pending?.signature).width('100%').height(40)
          .fontColor($r('app.color.ink')).backgroundColor($r('app.color.chip')).onClick(() => { this.quote = ''; this.remember(); })
      }
      ForEach(this.files, (f: Attachment) => {
        Button(f.name + '  ×').fontSize(16 * this.uiScale).enabled(!this.pending?.signature).height(36).onClick(() => { this.files = this.files.filter((v: Attachment) => v.id !== f.id); this.remember(); })
      }, (f: Attachment) => f.id)
      Row({ space: 3 }) {
        if (this.profile?.attachments && this.files.length < 20) {
          Button('+').enabled(!this.pending?.signature).id('room-picker').width(44).height(44).fontColor($r('app.color.ink')).backgroundColor(Color.Transparent)
            .accessibilityText($r('app.string.add_file')).bindMenu(this.attachments)
        }
        TextArea({ text: this.text, placeholder: $r('app.string.message'), controller: this.input })
          .fontSize(16 * this.messageScale).enabled(!this.pending?.signature).id('room-input').layoutWeight(1).maxLines(5)
          .fontColor($r('app.color.ink')).backgroundColor(Color.Transparent)
          .onFocus(() => { this.inputFocused = true; this.refreshMentions(); })
          .onBlur(() => { this.inputFocused = false; this.refreshMentions(); })
          .onTextSelectionChange((start: number, end: number) => {
            this.selectionStart = start; this.selectionEnd = end; this.refreshMentions();
          })
          .onChange((value: string) => this.inputChanged(value))
        IconAction({ icon: $r('sys.symbol.arrow_up'), label: $r('app.string.send'), controlId: 'room-send',
          available: this.connected && (!!this.text.trim() || this.files.length > 0), onTap: () => this.run(() => this.send()) })
      }.width('100%').backgroundColor($r('app.color.panel')).borderRadius(22)
    }.enabled(!this.busy).padding({ left: 12, right: 12, bottom: 8 }).width('100%')
  }
  @State private moving: boolean = false;

  build() {
    Stack() {
      AppWallpaper({ moving: this.moving })
      this.conversation()
    }.width('100%').height('100%')
  }

  @Builder
  conversation() {
    Column({ space: 4 }) {
      if (!this.buddy.group) {
        Row({ space: 6 }) {
          Text(this.move === 'waiting' ? $r('app.string.room_wait') : this.move === 'timeout' ? $r('app.string.room_timeout') : this.homeName ? $r('app.string.room_offline', this.homeName) : $r('app.string.room_home_offline'))
            .fontColor($r('app.color.muted')).fontSize(14 * this.uiScale).layoutWeight(1)
          if (this.move !== 'waiting') {
            PillAction({ label: this.move === 'timeout' ? $r('app.string.room_retry') : $r('app.string.room_move'), available: !this.busy,
              onTap: () => this.run(() => this.move === 'timeout' ? this.workspace!.moveRoom(this.target, true) : this.chooseTarget()) })
          }
        }.padding({ left: 16, right: 12 }).width('100%')
      }
      Stack({ alignContent: Alignment.BottomEnd }) {
        List({ space: 10, scroller: this.scroll, initialIndex: this.rows.length }) {
          ListItem() {
            Column() {
              if (this.root) { this.body(this.root) }
              if (this.more) { PillAction({ label: $r('app.string.older'), available: !this.loading, onTap: () => this.run(() => this.workspace!.cloudHistory(true)) }) }
            }
          }
          LazyForEach(this.history, (r: Item) => { ListItem() { this.message(r) }
            .onVisibleAreaChange([0.5], (visible:boolean, ratio:number) => {
              if (this.active && visible && ratio >= 0.5) this.workspace?.seenCompanionMessage(r.id, this.buddy.key, this.root?.id || '');
            }) }, (r: Item) => this.history.key(r))
        }.id('companion-history').width('100%').height('100%').maintainVisibleContentPosition(true)
          .onAreaChange((_old: Area, area: Area) => {
            this.historyPosition.resize(this.scroll, this.rows.length, Number(area.height), true);
          })
          .onWillScroll((_offset: number, _state: ScrollState, source: ScrollSource) => { this.historyPosition.beforeScroll(source); })
          .onScrollStart(() => { this.moving = true; }).onScrollStop(() => { this.moving = false; })
          .onDidScroll((delta: number) => { this.historyPosition.measure(this.scroll, this.rows.length, delta, true); })
          .onReachEnd(() => { this.historyPosition.pin(); })
        if (this.buddy.group) {
          Blank().width(1).height(1).position({ x: this.memberX, y: this.memberY }).hitTestBehavior(HitTestMode.None)
            .bindPopup(!!this.shownMember, { builder: this.identityCard(), enableArrow: false, autoCancel: true, popupColor: $r('app.color.panel'),
              onStateChange: (state: PopupStateChangeParam) => { if (!state.isVisible) this.shownMember = undefined; } })
        }
        if (this.historyPosition.away || this.historyPosition.unread) {
          JumpToBottomButton({ unread: this.historyPosition.unread, controlId: 'room-jump-to-bottom',
            onTap: () => { this.historyPosition.jump(this.scroll, this.rows.length); } })
        }
      }.width('100%').layoutWeight(1)
        .onAreaChange((_old: Area, area: Area) => {
          if (this.shownMember && (this.historyWidth !== Number(area.width) || this.historyHeight !== Number(area.height))) this.shownMember = undefined;
          this.historyX = Number(area.globalPosition.x); this.historyY = Number(area.globalPosition.y);
          this.historyWidth = Number(area.width); this.historyHeight = Number(area.height);
        })
      if (this.loading) { LoadingProgress().width(24).height(24) }
      else if (!this.failed && !this.rows.length) { Text($r('app.string.companion_empty')).fontSize(16 * this.uiScale).fontColor($r('app.color.muted')) }
      if (this.failed) { PillAction({ label: $r('app.string.companion_history_retry'), onTap: () => this.run(() => this.workspace!.cloudHistory(false)) }) }
      if (this.error) { Text(this.error).fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).padding(8) }
      if (!this.buddy.group && !this.keyboardShown) { ConversationAiNotice() }
      if (this.buddy.group && this.profile?.writable) { this.composer() }
      else { Text(this.buddy.group ? $r('app.string.group_readonly') : $r('app.string.companion_readonly')).id('companion-readonly').fontSize(13 * this.uiScale).fontColor($r('app.color.muted')).padding(12) }
    }.width('100%').height('100%')
      .bindSheet(this.pickingHost, this.hostSheet(), { height: SheetSize.MEDIUM, showClose: true, onDisappear: () => { this.pickingHost = false; } })
  }
}
