import { PreferenceOption, ModelSettings, ModelParameterChange, ModelSpeed } from '../services/workspace';
import { ModelBrandIcon } from './ModelBrandIcon';

@Component
export struct ModelPickerRow {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop option: PreferenceOption;
  @Prop selected: boolean = false;
  @Prop available: boolean = true;
  choose: () => void = () => {};
  configure: () => void = () => {};

  build() {
    Row() {
      Button({ type: ButtonType.Normal }) {
        Row({ space: 10 }) {
          if (this.option.brand) { ModelBrandIcon({ brand: this.option.brand, control: 'pref-' + this.option.id }) }
          Column({ space: 2 }) {
            Text(this.option.title).fontSize(16 * this.uiScale).fontColor($r('app.color.ink')).fontWeight(FontWeight.Medium)
              .maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
            if (!this.option.provider && this.option.summary) {
              Text(this.option.summary).fontSize(13 * this.uiScale).fontColor($r('app.color.muted'))
                .maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
            }
          }.alignItems(HorizontalAlign.Start).layoutWeight(1)
          if (this.selected) {
            SymbolGlyph($r('sys.symbol.checkmark')).fontSize(18).fontColor([$r('app.color.ink')]).accessibilityLevel('no')
          }
        }.width('100%').padding({ left: 12, right: 6, top: 6, bottom: 6 })
      }.id('pref-' + this.option.id).layoutWeight(1).constraintSize({ minHeight: 56 }).padding(0)
        .backgroundColor(Color.Transparent).accessibilityText(this.option.title).accessibilityDescription(this.option.summary || '')
        .accessibilitySelected(this.selected).enabled(this.available).onClick(this.choose)
      Button({ type: ButtonType.Normal }) {
        Stack() {
          SymbolGlyph($r('sys.symbol.slider_horizontal_2')).fontSize(18).fontColor([$r('app.color.ink')])
        }.width(32).height(32).borderRadius(8).backgroundColor($r('app.color.chip'))
      }.id('model-settings-' + this.option.id).width(44).height(48).padding(0).backgroundColor(Color.Transparent)
        .accessibilityText($r('app.string.picker_configure_model', this.option.title)).accessibilityDescription(this.option.summary || '')
        .enabled(this.available).onClick(this.configure)
    }.width('100%')
  }
}

@Component
export struct ModelSettingsPanel {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop option: PreferenceOption;
  @Prop settings: ModelSettings;
  @Prop agent: string = '';
  @Prop available: boolean = true;
  change: (patch: ModelParameterChange) => void = () => {};

  private effortName(id: string): string {
    const manager = this.getUIContext().getHostContext()!.resourceManager;
    return this.option.effortNames?.[id] ||
      (['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(id) ?
        manager.getStringByNameSync('composer_effort_' + id) : id);
  }

  private speedValue(index: number): ModelSpeed { return index === 2 ? 'ultrafast' : index === 1; }
  private speedName(value: ModelSpeed): Resource {
    return value === 'ultrafast' ? $r('app.string.picker_ultrafast') :
      value ? $r('app.string.picker_fast') : $r('app.string.picker_standard');
  }

  @Builder
  label(value: ResourceStr) {
    Text(value).layoutWeight(1).fontSize(16 * this.uiScale).fontColor($r('app.color.ink'))
  }

  @Builder
  info(label: Resource, value: string) {
    Row({ space: 12 }) {
      this.label(label)
      Text(value).fontSize(14 * this.uiScale).fontColor($r('app.color.muted'))
        .constraintSize({ maxWidth: '64%' }).textAlign(TextAlign.End)
    }.width('100%').constraintSize({ minHeight: 46 }).accessibilityGroup(true)
  }

  build() {
    Scroll() {
      Column() {
        if (this.option.provider) { this.info($r('app.string.picker_source'), this.option.summary || this.option.provider) }
        if (this.agent) { this.info($r('app.string.engine'), this.agent) }
        if (this.option.contextWindow && this.option.contextWindow > 0) {
          this.info($r('app.string.picker_context_window'), String(this.option.contextWindow))
        }
        if (this.option.efforts?.length) {
          Row({ space: 12 }) {
            this.label($r('app.string.picker_effort'))
            Select(this.option.efforts.map((id: string): SelectOption => ({ value: this.effortName(id) })))
              .id('model-effort').accessibilityText($r('app.string.picker_effort')).enabled(this.available)
              .selected(this.option.efforts.indexOf(this.settings.effort)).value(this.effortName(this.settings.effort))
              .onSelect((index: number) => {
                const id = this.option.efforts?.[index];
                if (id && id !== this.settings.effort) this.change({ effort: id });
              })
          }.width('100%').constraintSize({ minHeight: 52 })
        }
        if (this.settings.supportsFast) {
          Row({ space: 12 }) {
            this.label(this.option.supportsUltrafast ? $r('app.string.picker_speed') : $r('app.string.picker_fast_mode'))
            if (this.option.supportsUltrafast) {
              Select([{ value: this.speedName(false) }, { value: this.speedName(true) }, { value: this.speedName('ultrafast') }])
                .id('model-speed').accessibilityText($r('app.string.picker_speed')).enabled(this.available)
                .selected(this.settings.fastMode === 'ultrafast' ? 2 : this.settings.fastMode ? 1 : 0).value(this.speedName(this.settings.fastMode))
                .onSelect((index: number) => { if (this.speedValue(index) !== this.settings.fastMode) this.change({ fastMode: this.speedValue(index) }); })
            } else {
              Toggle({ type: ToggleType.Switch, isOn: !!this.settings.fastMode }).id('model-fast')
                .selectedColor($r('app.color.action'))
                .switchPointColor(this.settings.fastMode ? $r('app.color.on_action') : $r('app.color.ink'))
                .accessibilityText($r('app.string.picker_fast_mode')).enabled(this.available)
                .onChange((value: boolean) => { if (value !== !!this.settings.fastMode) this.change({ fastMode: value }); })
            }
          }.width('100%').constraintSize({ minHeight: 52 })
        }
      }.width('100%').padding({ left: 24, right: 24, bottom: 12 })
    }.align(Alignment.Top).width('100%').layoutWeight(1)
  }
}
