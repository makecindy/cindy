import { SessionUsage, UsageLine } from '../services/taskActions';
import { PickerBrand } from '../services/modelBrand';
import { ModelBrandIcon } from './ModelBrandIcon';

export function usageLabel(key: string): ResourceStr {
  if (key === 'balance') return $r('app.string.account_balance');
  if (key === 'cycle') return $r('app.string.account_cycle');
  if (key === 'today') return $r('app.string.account_today');
  if (key === 'credits') return $r('app.string.account_credits');
  return key;
}

@Component
export struct TaskUsageCard {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop title: string = '';
  @Prop brand?: PickerBrand = undefined;
  @Prop usage?: SessionUsage = undefined;
  onOpen: () => void = () => {};

  private context(): string {
    const full = this.usage?.context || '';
    return full.split(' · ').find((part: string) => part.endsWith('%')) || full;
  }

  private quotaValue(line: UsageLine): ResourceStr {
    const value = line.value.split(' · ')[0];
    return value.endsWith('%') ? $r('app.string.task_quota_remaining', value) : value;
  }

  @Builder
  metric(label: Resource, value: string) {
    Column({ space: 2 }) {
      Text(label).fontColor($r('app.color.muted')).fontSize(12 * this.uiScale)
      Text(value).fontColor($r('app.color.ink')).fontWeight(FontWeight.Medium).fontSize(15 * this.uiScale).maxLines(2)
    }.alignItems(HorizontalAlign.Start).layoutWeight(1)
  }

  build() {
    Button({ type: ButtonType.Normal }) {
      Column({ space: 8 }) {
        Row({ space: 6 }) {
          if (this.brand) { ModelBrandIcon({ brand: this.brand, glyphSize: 18, control: 'session-usage' }) }
          Text(this.title || $r('app.string.session_usage')).layoutWeight(1).fontSize(16 * this.uiScale)
            .fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
          SymbolGlyph($r('sys.symbol.chevron_right')).fontSize(14).fontColor([$r('app.color.muted')])
        }.width('100%')
        if (this.usage?.provider || this.usage?.plan) {
          Text([this.usage?.provider || '', this.usage?.plan || ''].filter((v: string) => !!v).join(' · '))
            .fontColor($r('app.color.muted')).fontSize(13 * this.uiScale).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
        }
        if (this.usage) {
          ForEach(this.usage.limits, (line: UsageLine) => {
            Row({ space: 8 }) {
              Text(usageLabel(line.label)).fontColor($r('app.color.muted')).layoutWeight(1).fontSize(13 * this.uiScale)
              Text(this.quotaValue(line)).fontColor($r('app.color.ink')).fontSize(13 * this.uiScale)
            }.width('100%')
          }, (line: UsageLine) => line.label + line.value)
          if (this.usage.cost || this.usage.context) {
            Divider().color($r('app.color.line'))
            Row({ space: 12 }) {
              if (this.usage.cost) { this.metric($r('app.string.session_cost'), this.usage.cost) }
              if (this.usage.context) { this.metric($r('app.string.session_context'), this.context()) }
            }.width('100%')
          }
        }
      }.alignItems(HorizontalAlign.Start).width('100%').padding(12)
    }.id('task-usage').width('100%').height('auto').padding(0).borderRadius(12)
      .backgroundColor($r('app.color.chip')).onClick(this.onOpen)
  }
}
