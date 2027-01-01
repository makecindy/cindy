import { common, ConfigurationConstant } from '@kit.AbilityKit';
import { changeBubble } from '../services/interfacePreferences';
import { USER_BUBBLE_PRESETS, bubbleHueColor, bubblePalette } from '../services/userBubble';

export function bubbleLabel(value: string): ResourceStr {
  switch (value) {
    case 'default': return $r('app.string.bubble_default');
    case 'peach': return $r('app.string.bubble_peach');
    case 'yellow': return $r('app.string.bubble_yellow');
    case 'sage': return $r('app.string.bubble_sage');
    case 'blue': return $r('app.string.bubble_blue');
    case 'lavender': return $r('app.string.bubble_lavender');
    case 'red': return $r('app.string.bubble_red');
    default: return value;
  }
}

@Component
export struct BubblePicker {
  @StorageProp('messageTypeScale') private messageScale: number = 1;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @StorageProp('userBubble') private preference: string = 'default';
  @StorageProp('userBubbleFill') private fill: string = '';
  @StorageProp('userBubbleBorder') private edge: string = '';
  @State private dark: boolean = false;
  @State private custom: boolean = false;
  @State private hex: string = '';
  @State private saving: boolean = false;

  aboutToAppear(): void {
    this.custom = this.preference.startsWith('#');
    this.hex = this.custom ? this.preference : '';
    this.readMode();
  }
  onWillApplyTheme(): void { this.readMode(); }
  private readMode(): void {
    this.dark = (this.getUIContext().getHostContext() as common.UIAbilityContext)?.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
  }
  private async choose(value: string): Promise<void> {
    if (this.saving) return;
    this.saving = true;
    try {
      await changeBubble(this.getUIContext().getHostContext() as common.UIAbilityContext, value);
      if (value.startsWith('#')) this.hex = value;
    } catch {
      this.getUIContext().getPromptAction().showToast({ message: $r('app.string.settings_save_failed') });
    } finally { this.saving = false; }
  }

  build() {
    Scroll() {
      Column({ space: 12 }) {
        Text($r('app.string.settings_bubble')).fontSize(18 * this.uiScale).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink'))
        Text($r('app.string.bubble_sample_user')).id('bubble-preview').alignSelf(ItemAlign.End)
          .fontSize(16 * this.messageScale).fontColor($r('app.color.ink')).padding(10).borderRadius(12)
          .backgroundColor(this.fill || $r('app.color.panel')).borderWidth(0.5).borderColor(this.edge || $r('app.color.line'))
        Text($r('app.string.bubble_sample_assistant')).alignSelf(ItemAlign.Start).fontSize(16 * this.messageScale).fontColor($r('app.color.ink'))
        Flex({ wrap: FlexWrap.Wrap }) {
          ForEach(USER_BUBBLE_PRESETS, (key: string) => {
            Button({ type: ButtonType.Normal }) {
              Column({ space: 4 }) {
                Stack() {
                  if (this.preference === key) { SymbolGlyph($r('sys.symbol.checkmark')).fontSize(16).fontColor([$r('app.color.ink')]) }
                }.width(32).height(32).borderRadius(16).borderWidth(this.preference === key ? 2 : 1)
                  .borderColor(this.preference === key ? $r('app.color.ink') : $r('app.color.line'))
                  .backgroundColor(bubblePalette(key, this.dark, [])?.background || $r('app.color.panel'))
                Text(bubbleLabel(key)).fontSize(13 * this.uiScale).fontColor($r('app.color.ink'))
              }
            }.width('25%').height(68).backgroundColor(Color.Transparent).id('bubble-' + key)
              .accessibilityText(this.getUIContext().getHostContext()!.resourceManager.getStringSync((bubbleLabel(key) as Resource).id))
              .accessibilityDescription(this.preference === key ? $r('app.string.choice_selected') : $r('app.string.choice_unselected'))
              .enabled(!this.saving)
              .onClick(() => { this.choose(key); })
          }, (key: string) => key)
        }
        Button($r('app.string.bubble_custom')).fontSize(16 * this.uiScale).id('bubble-custom').onClick(() => { this.custom = !this.custom; })
        if (this.custom) {
          Flex({ wrap: FlexWrap.Wrap }) {
            ForEach([0,30,60,90,120,150,180,210,240,270,300,330], (hue: number) => {
              Button({ type: ButtonType.Normal }) {
                Stack() {}.width(18).height(18).borderRadius(9).backgroundColor(bubbleHueColor(hue))
              }.width('16.6%').height(44).backgroundColor(Color.Transparent).id('bubble-hue-' + hue)
                .accessibilityText(bubbleHueColor(hue)).enabled(!this.saving).onClick(() => { this.choose(bubbleHueColor(hue)); })
            })
          }.width('100%')
          Row({ space: 8 }) {
            TextInput({ text: this.hex, placeholder: '#RRGGBB' }).fontSize(16 * this.uiScale).id('bubble-hex').maxLength(7).layoutWeight(1)
              .accessibilityText($r('app.string.bubble_hex')).onChange((value: string) => { this.hex = value; })
            Button($r('app.string.bubble_apply')).fontSize(16 * this.uiScale).id('bubble-apply').enabled(!this.saving && /^#[a-f\d]{6}$/i.test(this.hex))
              .onClick(() => { this.choose(this.hex.toLowerCase()); })
          }.width('100%')
        }
      }.width('100%').padding({ left: 16, right: 16, top: 12, bottom: 24 })
    }.width('100%')
  }
}
