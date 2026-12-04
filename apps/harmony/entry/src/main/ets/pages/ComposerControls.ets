import { MessageActionGlyph } from './CompanionMessageActions';
import { ModelBrandIcon } from './ModelBrandIcon';
import { PreferenceOption } from '../services/workspace';

export const COMPOSER_BUTTON_SIZE: number = 34;
// Measured from the outside of the composer, including its border.
export const COMPOSER_TRAILING_INSET: number = 12;
export const COMPOSER_BORDER_WIDTH: number = 1;

export function permissionIcon(mode: string): Resource {
  switch (mode) {
    case 'ask': case 'default': return $r('app.media.composer_default');
    case 'acceptEdits': return $r('app.media.composer_edit');
    case 'plan': return $r('app.media.composer_plan');
    case 'auto': return $r('app.media.composer_auto');
    case 'bypassPermissions': return $r('app.media.composer_unlock');
    default: return $r('app.media.composer_shield');
  }
}

export function permissionLabel(mode: string, fallback: string = ''): ResourceStr {
  switch (mode) {
    case 'ask': case 'default': return $r('app.string.composer_perm_default');
    case 'acceptEdits': return $r('app.string.composer_perm_acceptedits');
    case 'plan': return $r('app.string.composer_perm_plan');
    case 'auto': return $r('app.string.composer_perm_auto');
    case 'bypassPermissions': return $r('app.string.composer_perm_bypass');
    default: return fallback || mode || $r('app.string.permission_mode');
  }
}

@Component
export struct ComposerButton {
  @Prop icon?: Resource = undefined;
  @Prop glyphSize: number = 14;
  @Prop prominent: boolean = false;
  @Prop label: ResourceStr = '';
  @Prop available: boolean = true;
  controlId: string = '';
  onTap: () => void = () => {};

  build() {
    Button({ type: ButtonType.Circle }) {
      if (this.icon) {
        MessageActionGlyph({ icon: this.icon, glyphSize: this.glyphSize,
          tint: this.prominent ? $r('app.color.on_action') : $r('app.color.muted') })
      } else {
        Rect().width(8).height(8).radius(1).fill($r('app.color.on_action')).accessibilityLevel('no')
      }
    }.id(this.controlId).width(COMPOSER_BUTTON_SIZE).height(COMPOSER_BUTTON_SIZE).padding(0)
      .responseRegion({ x: -5, y: -5, width: 44, height: 44 })
      .backgroundColor(this.prominent ? $r('app.color.action') : $r('app.color.chip'))
      .accessibilityText(typeof this.label === 'string' ? this.label : this.getUIContext().getHostContext()!.resourceManager.getStringSync(this.label.id)).enabled(this.available).onClick(this.onTap)
  }
}

@Component
export struct ComposerModelButton {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop model: string = '';
  @Prop option?: PreferenceOption = undefined;
  @Prop effort: string = '';
  @Prop fast: boolean = false;
  @Prop available: boolean = true;
  open: () => void = () => {};

  private summary(): string {
    if (!this.model) return this.getUIContext().getHostContext()!.resourceManager.getStringSync($r('app.string.picker_select_model').id);
    const model = this.option?.title && this.option.title !== this.model ? this.option.title :
      this.model.slice(this.model.lastIndexOf('/') + 1) || this.model;
    if (!this.effort) return model;
    const manager = this.getUIContext().getHostContext()?.resourceManager;
    let level: string = this.option?.effortNames?.[this.effort] || this.effort;
    if (['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(this.effort) && manager) {
      level = manager.getStringByNameSync('composer_effort_' + this.effort);
    }
    return model + ' · ' + level;
  }

  build() {
    Button({ type: ButtonType.Capsule }) {
      Row({ space: 4 }) {
        if (this.option?.brand) { ModelBrandIcon({ brand: this.option.brand, control: 'composer-model', glyphSize: 14 }) }
        Text(this.summary()).fontSize(12 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
          .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
        if (this.fast) { MessageActionGlyph({ icon: $r('app.media.composer_fast'), glyphSize: 13 }) }
        SymbolGlyph($r('sys.symbol.chevron_down')).fontSize(10).fontColor([$r('app.color.muted')])
      }.width('100%')
    }.id('choose-model').height(34).width('100%').constraintSize({ maxWidth: 236 }).padding({ left: 10, right: 10 })
      .responseRegion({ x: 0, y: -5, width: '100%', height: 44 })
      .backgroundColor($r('app.color.chip')).accessibilityText(this.summary()).enabled(this.available).onClick(this.open)
  }
}
