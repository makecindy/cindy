import { Row as HistoryRow, TodoStep } from '../services/workspace';
import { MessageActionGlyph } from './CompanionMessageActions';

@Component
export struct TaskTodoCard {
  @Prop item: HistoryRow;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @StorageProp('messageTypeScale') private messageScale: number = 1;
  onToggle: () => void = () => {};

  private statusLabel(status: string): Resource {
    if (status === 'completed') return $r('app.string.goal_complete');
    if (status === 'in_progress') return $r('app.string.goal_active');
    return $r('app.string.room_task_waiting');
  }

  @Builder
  statusIcon(status: string) {
    Stack() {
      if (status === 'in_progress' && this.item.running) {
        LoadingProgress().width(18).height(18).color($r('app.color.ink'))
      } else {
        Stack() {
          if (status === 'completed') {
            SymbolGlyph($r('sys.symbol.checkmark')).fontSize(11).fontColor([$r('app.color.ink')])
          }
        }.width(18).height(18).borderRadius(9)
          .border({ width: 1.4, color: status === 'pending' ? $r('app.color.faint') : $r('app.color.ink'),
            style: status === 'in_progress' ? BorderStyle.Dashed : BorderStyle.Solid })
      }
    }.width(20).height(20).accessibilityLevel('no')
  }

  build() {
    Column() {
      Button({ type: ButtonType.Normal }) {
        Row({ space: 8 }) {
          SymbolGlyph(this.item.expanded ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_right'))
            .fontSize(14).fontColor([$r('app.color.muted')])
          MessageActionGlyph({ icon: $r('app.media.task_list_todo'), glyphSize: 16, tint: $r('app.color.ink') })
          Text(this.item.title).fontSize(13 * this.uiScale).fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.muted')).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
        }.width('100%')
      }.id('task-todo-toggle-' + this.item.id).width('100%').constraintSize({ minHeight: 44 })
        .padding({ left: 12, right: 12, top: 8, bottom: 8 }).backgroundColor(Color.Transparent)
        .accessibilityText(this.item.title)
        .accessibilityDescription(this.item.expanded ? $r('app.string.collapse_plan') : $r('app.string.expand_plan'))
        .onClick(this.onToggle)
      if (this.item.expanded) {
        Column({ space: 6 }) {
          ForEach(this.item.todos || [], (step: TodoStep, index: number) => {
            Row({ space: 6 }) {
              this.statusIcon(step.status)
              Text(step.content).layoutWeight(1).fontSize(14 * this.messageScale).lineHeight(20 * this.messageScale)
                .fontWeight(step.status === 'completed' ? FontWeight.Medium : FontWeight.Normal)
                .fontColor(step.status === 'pending' ? $r('app.color.faint') : $r('app.color.ink'))
                .maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
            }.id('task-todo-' + this.item.id + '-' + index + '-' + step.status).width('100%')
              .constraintSize({ minHeight: 40 }).accessibilityGroup(true)
              .accessibilityText(step.content).accessibilityDescription(this.statusLabel(step.status))
          }, (step: TodoStep, index: number) => JSON.stringify([index, step.status, step.content]))
        }.width('100%').padding({ left: 12, right: 12, bottom: 12 })
      }
    }.width('100%').backgroundColor($r('app.color.chat_code_surface')).borderRadius(12)
      .borderWidth('1px').borderColor($r('app.color.line')).clip(true)
  }
}
