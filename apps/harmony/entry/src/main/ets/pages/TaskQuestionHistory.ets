import { LengthMetrics } from '@kit.ArkUI';
import { QuestionLink, QuestionStep } from './TaskQuestionForm';
import { canSubmitFollowUp, editFollowUp, followUpField } from '../services/taskQuestions';
import { FollowUpAnswer, QuestionHistory, QuestionHistoryItem } from '../services/workspace';

@Component
export struct TaskQuestionHistory {
  @Prop receipt: QuestionHistory;
  @Prop rowId: string = '';
  @StorageProp('uiTypeScale') private uiScale: number = 1;

  @Prop writable: boolean = false;
  submit?: (drafts: FollowUpAnswer[]) => Promise<void>;
  jump?: (clientId: string) => void;
  @State private editing: boolean = false;
  @State private submitting: boolean = false;
  @State private drafts: FollowUpAnswer[] = [];
  @State private error: string = '';

  private hasHeader(): boolean {
    return this.receipt.kind === 'partial' || !!(this.receipt.answered && this.receipt.responder) ||
      !!this.receipt.followUp || !!(this.jump && this.receipt.source);
  }

  private async send(): Promise<void> {
    if (!this.submit || !this.writable || this.submitting || !canSubmitFollowUp(this.receipt, this.drafts)) return;
    this.submitting = true;
    this.error = '';
    try {
      await this.submit(this.drafts);
      this.editing = false;
      this.drafts = [];
    } catch (e) {
      this.error = (e as Error).message || this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.operation_failed').id);
    } finally {
      this.submitting = false;
    }
  }

  @Builder
  toggle() {
    QuestionLink({ label: this.editing ? $r('app.string.question_follow_cancel') : this.receipt.followUp ?
      $r('app.string.question_follow_more') : $r('app.string.question_follow'), control: 'followup-toggle-' + this.rowId,
      enabledLink: !this.submitting, action: () => { this.editing = !this.editing; this.error = ''; } })
  }

  @Builder
  prefix(value: string, answered: boolean) {
    Text(value).width(14 * this.uiScale).fontSize(12 * this.uiScale).lineHeight(20 * this.uiScale)
      .fontColor(answered ? $r('app.color.ink') : $r('app.color.faint')).accessibilityLevel('no')
  }

  @Builder
  itemRows(item: QuestionHistoryItem, index: number) {
    Column({ space: 4 }) {
      Row({ space: 8 }) {
        this.prefix('Q', false)
        Text(item.label).layoutWeight(1).fontSize(15 * this.uiScale).lineHeight(20 * this.uiScale)
          .fontColor($r('app.color.muted')).copyOption(CopyOptions.InApp)
        if (index === 0 && !this.hasHeader() && this.writable && this.receipt.canFollowUp && !this.receipt.origin) { this.toggle() }
      }.width('100%').alignItems(VerticalAlign.Top)
      if (!this.receipt.origin) {
      Row({ space: 8 }) {
        this.prefix(item.status === 'answered' ? '✓' : '–', item.status === 'answered')
        Column({ space: 4 }) {
          if (item.status === 'answered') {
            ForEach(item.answers, (answer: string) => {
              Text(answer).fontSize(15 * this.uiScale).lineHeight(20 * this.uiScale).fontWeight(FontWeight.Medium)
                .fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
            }, (answer: string, index: number) => index.toString())
          } else {
            Text() {
              Span(item.status === 'withdrawn' ? $r('app.string.question_withdrawn') :
                item.status === 'skipped' ? $r('app.string.question_skipped') : $r('app.string.question_unanswered'))
              if (item.status === 'withdrawn' && this.receipt.reason) { Span(' · ' + this.receipt.reason) }
            }.fontSize(15 * this.uiScale).lineHeight(20 * this.uiScale)
              .fontStyle(item.status === 'skipped' ? FontStyle.Italic : FontStyle.Normal)
              .fontColor(item.status === 'skipped' ? $r('app.color.faint') : $r('app.color.muted')).copyOption(CopyOptions.InApp)
          }
        }.layoutWeight(1).alignItems(HorizontalAlign.Start)
      }.width('100%').alignItems(VerticalAlign.Top)
      }
      if (this.editing && this.writable && item.status === 'unanswered' && item.key) {
        QuestionStep({ question: followUpField(item, this.drafts), editorOnly: true, requestId: this.rowId, available: !this.submitting,
          change: (key: string, value: string | null, select: boolean) => {
            if (value !== null) this.drafts = editFollowUp(this.receipt, this.drafts, key, value, select);
          } })
      }
    }.width('100%')
  }

  build() {
    Column({ space: 8 }) {
      if (this.hasHeader()) {
        Flex({ wrap: FlexWrap.Wrap, alignItems: ItemAlign.Center, space: { main: LengthMetrics.vp(4) } }) {
          if (this.receipt.kind === 'partial') {
            Text($r('app.string.question_partial', this.receipt.answered.toString(), this.receipt.items.length.toString()))
              .fontSize(11 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.muted'))
              .backgroundColor($r('app.color.chip')).borderRadius(16).padding({ left: 8, right: 8, top: 2, bottom: 2 })
          }
          if (this.receipt.answered > 0 && this.receipt.responder) {
            Text(this.receipt.responder.kind === 'owner' ? $r('app.string.question_owner') :
              this.receipt.responder.displayName ? $r('app.string.question_member_named', this.receipt.responder.displayName) :
                $r('app.string.question_member')).fontSize(12 * this.uiScale).lineHeight(18 * this.uiScale).fontColor($r('app.color.muted'))
          }
          if (this.receipt.followUp) {
            if (this.receipt.followUp.status === 'sent' && this.jump) {
              QuestionLink({ label: $r('app.string.question_follow_sent'), control: 'followup-sent-' + this.rowId, arrow: true,
                action: () => this.jump?.(this.receipt.followUp!.clientId) })
            } else {
              Text(this.receipt.followUp.status === 'sent' ? $r('app.string.question_follow_sent') : $r('app.string.question_follow_sending'))
                .fontSize(12 * this.uiScale).fontColor($r('app.color.muted'))
            }
          }
          if (this.receipt.source && this.jump) {
            QuestionLink({ label: $r('app.string.question_source_image'), control: 'ask-source-' + this.rowId, arrow: true,
              action: () => this.jump?.(this.receipt.source!.clientId) })
          }
          if (this.writable && this.receipt.canFollowUp && !this.receipt.origin) { this.toggle() }
        }.width('100%').padding({ bottom: 8 }).borderWidth({ bottom: '1px' }).borderColor($r('app.color.line'))
      }
      ForEach(this.receipt.items, (item: QuestionHistoryItem, index: number) => {
        if (index > 0) { Divider().strokeWidth('1px').color($r('app.color.line')) }
        this.itemRows(item, index)
      }, (item: QuestionHistoryItem, index: number) => index.toString())
      if (this.editing && this.writable && this.receipt.canFollowUp) {
        Text($r('app.string.question_follow_hint')).fontSize(12 * this.uiScale).lineHeight(18 * this.uiScale).fontColor($r('app.color.muted'))
        if (this.error) { Text(this.error).fontSize(13 * this.uiScale).fontColor($r('app.color.danger')) }
        QuestionLink({ label: $r('app.string.question_follow_send'), control: 'followup-submit-' + this.rowId,
          enabledLink: !this.submitting && canSubmitFollowUp(this.receipt, this.drafts), action: () => { this.send(); } })
      }
    }.id('task-question-history-' + this.rowId).width('100%').alignItems(HorizontalAlign.Start)
      .padding({ top: 4, bottom: 4 })
  }
}
