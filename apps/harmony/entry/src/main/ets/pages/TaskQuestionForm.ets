import { Card, Choice, Question, QuestionTarget } from '../services/workspace';
import { PillAction } from './Controls';
import { LengthMetrics } from '@kit.ArkUI';

@Component
struct QuestionOption {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop option: Choice;
  @Prop selected: boolean;
  @Prop multi: boolean;
  @Prop available: boolean;
  group: string = '';
  control: string = '';
  choose: () => void = () => {};

  build() {
    Row() {
      if (this.multi) {
        Checkbox({ name: this.option.label }).select(this.selected).shape(CheckBoxShape.ROUNDED_SQUARE)
          .selectedColor($r('app.color.action')).unselectedColor($r('app.color.border_strong'))
          .mark({ strokeColor: $r('app.color.on_action'), size: 14, strokeWidth: 2 })
          .id(this.control).width(24).height(24).margin({ left: 12, right: 8 })
          .responseRegion({ x: -12, y: -14, width: 44, height: 52 })
          .accessibilityText(this.option.label).accessibilityDescription(this.option.detail || '').onClick(this.choose)
      } else {
        Radio({ value: this.control, group: this.group, indicatorType: RadioIndicatorType.TICK }).checked(this.selected)
          .radioStyle({ checkedBackgroundColor: $r('app.color.action'), uncheckedBorderColor: $r('app.color.border_strong'),
            indicatorColor: $r('app.color.on_action') })
          .id(this.control).width(24).height(24).margin({ left: 12, right: 8 })
          .responseRegion({ x: -12, y: -14, width: 44, height: 52 })
          .accessibilityText(this.option.label).accessibilityDescription(this.option.detail || '').onClick(this.choose)
      }
      Column({ space: 4 }) {
        Text(this.option.label).fontSize(16 * this.uiScale).lineHeight(22 * this.uiScale).fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.ink'))
        if (this.option.detail) {
          Text(this.option.detail).fontSize(13 * this.uiScale).lineHeight(18 * this.uiScale).fontColor($r('app.color.muted'))
        }
      }.layoutWeight(1).constraintSize({ minHeight: 52 }).justifyContent(FlexAlign.Center).alignItems(HorizontalAlign.Start)
        .padding({ right: 12, top: 8, bottom: 8 }).accessibilityLevel('no-hide-descendants').onClick(this.choose)
    }.width('100%').backgroundColor(this.selected ? $r('app.color.chip') : Color.Transparent).enabled(this.available)
  }
}

@Component
export struct QuestionLink {
  @Prop label: Resource;
  @Prop arrow: boolean = false;
  @Prop enabledLink: boolean = true;
  control: string = '';
  action: () => void = () => {};
  @StorageProp('uiTypeScale') private uiScale: number = 1;

  build() {
    Button({ type: ButtonType.Capsule }) {
      Row({ space: 4 }) {
        Text(this.label).fontSize(12 * this.uiScale).fontColor($r('app.color.muted')).fontWeight(FontWeight.Medium)
        if (this.arrow) { SymbolGlyph($r('sys.symbol.arrow_up_right')).fontSize(12).fontColor([$r('app.color.muted')]).accessibilityLevel('no') }
      }
    }.id(this.control).accessibilityText(this.label).constraintSize({ minHeight: 32 }).padding({ left: 9, right: 9 })
      .backgroundColor($r('app.color.chip')).enabled(this.enabledLink).onClick(this.action)
  }
}

@Component
export struct QuestionStep {
  @Prop editorOnly: boolean = false;
  @Prop source?: QuestionTarget;
  jump: (clientId: string) => void = () => {};
  @Prop question: Question;
  @Prop available: boolean;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @State private custom: boolean = false;
  requestId: string = '';
  change: (key: string, value: string | null, selected: boolean) => void = () => {};

  private caption(q: Question): Resource {
    const manager = this.getUIContext().getHostContext()!.resourceManager;
    const count = q.options.length ? manager.getStringSync($r('app.string.question_options').id, q.options.length.toString()) :
      manager.getStringSync($r('app.string.question_free').id);
    const mode = manager.getStringSync(q.multi ? $r('app.string.question_multi').id : $r('app.string.question_single').id);
    return q.free ? $r('app.string.question_meta', count, mode) : $r('app.string.question_meta_limited', count, mode);
  }

  build() {
    Column({ space: 8 }) {
      if (!this.editorOnly) {
        Text(this.question.label).fontSize(17 * this.uiScale).lineHeight(24 * this.uiScale).fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
        if (this.source) {
          QuestionLink({ label: this.source.kind === 'image' ? $r('app.string.question_source_image') : $r('app.string.question_source_context'),
            control: 'ask-source', arrow: true, action: () => this.jump(this.source!.clientId) })
        }
        Text(this.caption(this.question)).fontSize(12 * this.uiScale).lineHeight(18 * this.uiScale).fontColor($r('app.color.faint'))
      }
      if (this.question.options.length) {
        Column() {
          ForEach(this.question.options, (option: Choice, index: number) => {
            if (index > 0) { Divider().strokeWidth('1px').color($r('app.color.line')) }
            QuestionOption({ option: option, selected: !!this.question.options[index]?.selected,
              multi: this.question.multi, group: JSON.stringify([this.requestId, this.question.key]), available: this.available,
              control: JSON.stringify([this.requestId, this.question.key, option.label]), choose: () => {
                if (!this.question.multi) this.custom = false;
                this.change(this.question.key, option.label, true);
              } })
            if (option.preview) {
              Scroll() {
                Text(option.preview).width('100%').fontFamily('monospace').fontSize(13 * this.uiScale).lineHeight(18 * this.uiScale)
                  .fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp).padding(8)
              }.width('100%').constraintSize({ maxHeight: 192 }).align(Alignment.TopStart).backgroundColor($r('app.color.chat_code_surface'))
            }
          }, (option: Choice, index: number) => JSON.stringify([this.question.key, index, option.label]))
          if (this.question.free && !this.editorOnly && !this.custom && !this.question.value) {
            Divider().strokeWidth('1px').color($r('app.color.line'))
            Button({ type: ButtonType.Normal }) {
              Text($r('app.string.question_custom')).width('100%').fontSize(16 * this.uiScale).fontColor($r('app.color.muted'))
            }.id('ask-custom').width('100%').constraintSize({ minHeight: 48 }).padding({ left: 12, right: 12 })
              .backgroundColor(Color.Transparent).enabled(this.available).onClick(() => {
                this.custom = true;
                if (!this.question.multi) this.change(this.question.key, '', false);
              })
          }
        }.width('100%').borderRadius(12).borderWidth('1px').borderColor($r('app.color.line')).clip(true)
      }
      if (this.question.free && (this.editorOnly || !this.question.options.length || this.custom || this.question.value)) {
        TextInput({ text: this.question.value, placeholder: $r('app.string.question_input') }).id(this.editorOnly ? 'followup-input-' + this.question.key : 'ask-input')
          .width('100%').fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).accessibilityText(this.question.label)
          .enabled(this.available).onChange((value: string, preview?: PreviewText) => {
            if (!preview?.value) this.change(this.question.key, value, false);
          })
      }
    }.width('100%').alignItems(HorizontalAlign.Start)
  }

}

@Component
export struct TaskQuestionForm {
  @Prop @Watch('reopen') reveal: number = 0;
  jump: (clientId: string) => void = () => {};
  private reopen(): void { this.collapsed = false; }
  @Prop card: Card;
  @Prop available: boolean = true;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @State private step: number = 0;
  @State private confirmed: string[] = [];
  @State private collapsed: boolean = false;
  edit: (key: string, value: string | null, selected: boolean) => void = () => {};
  submit: () => void = () => {};
  close: () => void = () => {};

  private nextStep(): number {
    const total = this.card.questions.length;
    for (let offset = 1; offset < total; offset++) {
      const candidate = (this.step + offset) % total;
      const q = this.card.questions[candidate];
      if (!q.skipped && !this.confirmed.includes(q.key)) return candidate;
    }
    return -1;
  }

  private advance(skip: boolean): void {
    const next = this.nextStep();
    const key = this.card.questions[this.step].key;
    if (skip) this.change(key, null, false);
    else if (!this.confirmed.includes(key)) this.confirmed = [...this.confirmed, key];
    if (next >= 0) this.step = next;
    else this.submit();
  }

  private change(key: string, value: string | null, selected: boolean): void {
    if (this.confirmed.includes(key)) this.confirmed = this.confirmed.filter((item: string) => item !== key);
    this.edit(key, value, selected);
  }

  @Builder
  formBody() {
    Column({ space: 8 }) {
      Text($r('app.string.question_awaiting')).fontSize(12 * this.uiScale).lineHeight(18 * this.uiScale)
        .fontColor($r('app.color.faint')).fontWeight(FontWeight.Medium)
      if (this.card.questions.length > 1) {
        Scroll() {
          Row({ space: 4 }) {
            ForEach(this.card.questions, (q: Question, index: number) => {
              Button((this.card.questions[index].skipped ? '–' : this.confirmed.includes(q.key) ? '✓' : (index + 1).toString()) +
                (q.header ? ' ' + q.header : '')).fontSize(13 * this.uiScale).height(32)
                .fontColor(this.step === index ? $r('app.color.ink') : $r('app.color.muted')).backgroundColor($r('app.color.chip'))
                .borderWidth(this.step === index ? 1 : 0).borderColor($r('app.color.border_strong'))
                .accessibilityText((index + 1).toString() + '. ' + q.label)
                .accessibilityDescription(this.step === index ? $r('app.string.choice_selected') : $r('app.string.choice_unselected'))
                .enabled(this.available).onClick(() => { this.step = index; })
            }, (q: Question) => q.key)
          }
        }.scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Off).width('100%').align(Alignment.Start)
      }
      if (this.card.questions[this.step]) {
        ForEach(this.card.questions.slice(this.step, this.step + 1), (question: Question) => {
          Scroll() {
            QuestionStep({ question: this.card.questions[this.step], source: this.card.source, jump: this.jump, requestId: this.card.id, available: this.available,
              change: (key: string, value: string | null, selected: boolean) => this.change(key, value, selected) })
          }.constraintSize({ maxHeight: '55%' }).width('100%')
        }, (question: Question) => question.key)
        Flex({ wrap: FlexWrap.Wrap, justifyContent: FlexAlign.End, space: { main: LengthMetrics.vp(8), cross: LengthMetrics.vp(4) } }) {
          if (this.card.closable) {
            PillAction({ label: $r('app.string.close'), available: this.available, onTap: this.close })
          }
          if (this.step > 0) {
            PillAction({ label: $r('app.string.previous'), available: this.available, onTap: () => { this.step--; } })
          }
          PillAction({ label: $r('app.string.question_skip'), available: this.available && this.card.questions[this.step].skippable,
            onTap: () => this.advance(true) })
          PillAction({ label: this.nextStep() >= 0 ? $r('app.string.question_next') : $r('app.string.question_submit'),
            prominent: true, available: this.available && !!this.card.questions[this.step].valid, onTap: () => this.advance(false) })
        }.width('100%')
      } else if (this.card.closable) {
        PillAction({ label: $r('app.string.question_continue'), prominent: true, available: this.available, onTap: this.close })
      }
    }.id('task-question-form').width('100%').alignItems(HorizontalAlign.Start).padding(12).borderRadius(12)
      .borderWidth('1px').borderColor($r('app.color.line')).backgroundColor($r('app.color.panel'))
  }

  build() {
    Column({ space: 6 }) {
      Button({ type: ButtonType.Normal }) {
        Row({ space: 6 }) {
          Text($r('app.string.question_pending')).fontSize(12 * this.uiScale).fontColor($r('app.color.faint'))
          Text(this.collapsed ? this.card.questions[this.step]?.label || '' : $r('app.string.question_request_title'))
            .layoutWeight(1).fontSize(14 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
            .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
          Text(this.collapsed ? $r('app.string.question_expand') : $r('app.string.question_collapse'))
            .fontSize(12 * this.uiScale).fontColor($r('app.color.muted'))
          SymbolGlyph(this.collapsed ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_up'))
            .fontSize(12).fontColor([$r('app.color.muted')]).accessibilityLevel('no')
        }.width('100%')
      }.id('task-question-toggle').backgroundColor(Color.Transparent).width('100%').constraintSize({ minHeight: 40 })
        .padding({ left: 8, right: 8 }).onClick(() => { this.collapsed = !this.collapsed; })
      if (!this.collapsed) { this.formBody() }
    }.width('100%')
  }
}
