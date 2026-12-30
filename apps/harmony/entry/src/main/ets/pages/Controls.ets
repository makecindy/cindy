import { image } from '@kit.ImageKit';
import { MessageActionGlyph } from './CompanionMessageActions';
import { ModelBrandIcon } from './ModelBrandIcon';
import { PickerBrand } from '../services/modelBrand';

@Component
export struct GeneratedReplyLabel {
  @StorageProp('uiTypeScale') private uiScale: number = 1;

  build() {
    Text($r('app.string.ai_generated')).fontSize(12 * this.uiScale).fontWeight(FontWeight.Medium)
      .fontColor($r('app.color.muted'))
  }
}

@Component
export struct ConversationAiNotice {
  @StorageProp('uiTypeScale') private uiScale: number = 1;

  build() {
    Text($r('app.string.ai_generated')).id('conversation-ai-notice')
      .fontSize(11 * this.uiScale).lineHeight(15 * this.uiScale).fontColor($r('app.color.faint'))
      .width('100%').textAlign(TextAlign.Center)
  }
}

@Builder
export function generatedReplyImage(pixels: image.PixelMap, width: number, height: number) {
  Column({ space: 4 }) {
    GeneratedReplyLabel()
    Image(pixels).width(width).height(height)
  }.width(width).alignItems(HorizontalAlign.Start).backgroundColor($r('app.color.canvas'))
}

@Component
struct FilterReminderDot {
  @StorageProp('colorBlindFriendly') private colorBlind: boolean = false;
  build() {
    Circle().width(6).height(6).fill((this.colorBlind ? $r('app.color.accessible_running') : $r('app.color.running'))).accessibilityLevel('no')
  }
}

@Component
export struct PillAction {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop label: ResourceStr = '';
  @Prop prominent: boolean = false;
  @Prop available: boolean = true;
  onTap: () => void = () => {};

  build() {
    Button(this.label, { type: ButtonType.Capsule }).fontSize(15 * this.uiScale).fontWeight(FontWeight.Medium)
      .fontColor(this.prominent ? $r('app.color.on_action') : $r('app.color.ink'))
      .backgroundColor(this.prominent ? $r('app.color.action') : $r('app.color.chip'))
      .constraintSize({ minHeight: 44 }).enabled(this.available).onClick(this.onTap)
  }
}

export const JUMP_SIZE: number = 36;

@Component
export struct JumpToBottomButton {
  @Prop unread: boolean = false;
  @Prop controlId: string = 'jump-to-bottom';
  @Prop rightInset: number = 16;
  @Prop bottomInset: number = 12;
  onTap: () => void = () => {};

  build() {
    Button({ type: ButtonType.Circle }) {
      Stack({ alignContent: Alignment.TopEnd }) {
        Row() {
          MessageActionGlyph({ icon: $r('app.media.message_jump_to_bottom'), glyphSize: 20, tint: $r('app.color.muted') })
        }.width('100%').height('100%').justifyContent(FlexAlign.Center)
          .borderRadius(JUMP_SIZE / 2).borderWidth('1px').borderColor($r('app.color.history_floating_border'))
        if (this.unread) {
          Circle().id('jump-unread-dot').width(8).height(8).fill($r('app.color.action'))
            .margin({ top: 3, right: 3 }).accessibilityLevel('no')
        }
      }.width('100%').height('100%')
    }.id(this.controlId).width(JUMP_SIZE).height(JUMP_SIZE).padding(0)
      .backgroundColor($r('app.color.history_floating_surface'))
      .responseRegion({ x: -4, y: -4, width: 44, height: 44 })
      .accessibilityText(this.unread ? $r('app.string.new_messages') : $r('app.string.jump_to_bottom'))
      .margin({ right: this.rightInset, bottom: this.bottomInset }).onClick(this.onTap)
  }
}

@Component
export struct IconAction {
  @Prop image: Resource | undefined = undefined;
  @Prop icon: Resource = $r('sys.symbol.plus');
  @Prop label: Resource = $r('app.string.add_file');
  @Prop controlId: string = '';
  @Prop reminder: string = '';
  @Prop prominent: boolean = false;
  @Prop available: boolean = true;
  menuItems: MenuElement[] = [];
  onTap: () => void = () => {};

  @Builder
  glyph() {
    Stack({ alignContent: Alignment.Center }) {
      if (this.image) { MessageActionGlyph({ icon: this.image, glyphSize: 20, tint: $r('app.color.ink') }) }
      else { SymbolGlyph(this.icon).fontSize(20).fontColor([this.prominent ? $r('app.color.on_action') : $r('app.color.ink')]) }
      if (this.reminder) {
        FilterReminderDot().position({ x: 19, y: 0 })
      }
    }.width(24).height(24).accessibilityLevel('no-hide-descendants')
  }

  build() {
    if (this.menuItems.length) {
      Button({ type: ButtonType.Circle }) { this.glyph() }
        .width(44).height(44).backgroundColor(Color.Transparent).id(this.controlId)
        .accessibilityText(this.label).enabled(this.available).bindMenu(this.menuItems)
    } else {
      Button({ type: ButtonType.Circle }) { this.glyph() }
        .width(44).height(44).backgroundColor(this.prominent ? $r('app.color.action') : Color.Transparent)
        .id(this.controlId).accessibilityText(this.label).accessibilityDescription(this.reminder).enabled(this.available).onClick(this.onTap)
    }
  }
}

@Component
export struct DirectoryRow {
  @StorageProp('colorBlindFriendly') private colorBlind: boolean = false;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop title: string = '';
  @Prop subtitle: string = '';
  @Prop running: boolean = false;
  @Prop offline: boolean = false;
  @Prop computer: boolean = false;
  @Prop available: boolean = true;
  targetId: string = '';
  open: () => void = () => {};

  build() {
    Button({ type: ButtonType.Normal }) {
      Row({ space: 12 }) {
        if (this.computer) {
          SymbolGlyph($r('sys.symbol.desktop')).fontSize(21).fontColor([$r('app.color.muted')]).accessibilityLevel('no')
        }
        Column({ space: 2 }) {
          Text(this.title).fontSize(16 * this.uiScale).lineHeight(22 * this.uiScale).fontColor($r('app.color.ink')).maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
          if (this.subtitle) { Text(this.subtitle).fontSize(13 * this.uiScale).lineHeight(18 * this.uiScale).fontColor($r('app.color.muted')).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }) }
        }.alignItems(HorizontalAlign.Start).layoutWeight(1)
        if (this.running) { LoadingProgress().width(14).height(14).color((this.colorBlind ? $r('app.color.accessible_running') : $r('app.color.running'))).accessibilityText($r('app.string.working')) }
        if (this.offline) { Text($r('app.string.offline')).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')) }
        SymbolGlyph($r('sys.symbol.chevron_right')).fontSize(14).fontColor([$r('app.color.faint')]).accessibilityLevel('no')
      }.width('100%').padding({ left: 14, right: 12, top: 12, bottom: 12 })
    }.id(this.targetId).width('100%').constraintSize({ minHeight: 52 }).borderRadius(12)
      .backgroundColor($r('app.color.panel')).enabled(this.available).onClick(this.open)
  }
}

@Component
export struct OptionRow {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop label: ResourceStr = '';
  @Prop value: ResourceStr = '';
  @Prop settingsRow: boolean = false;
  @Prop selectValue: boolean = false;
  @Prop showReminder: boolean = false;
  @Prop leadingIcon?: Resource = undefined;
  @Prop leadingImage?: Resource = undefined;
  @Prop checked?: boolean = undefined;
  control: string = '';
  action: () => void = () => {};

  build() {
    Button({ type: ButtonType.Normal }) {
      Row({ space: 12 }) {
        if (this.leadingIcon) { SymbolGlyph(this.leadingIcon).fontSize(18).fontColor([$r('app.color.ink')]) }
        else if (this.leadingImage) { Image(this.leadingImage).width(18).height(18).objectFit(ImageFit.Contain).fillColor($r('app.color.ink')) }
        Text(this.label).fontSize((this.settingsRow ? 16 : 15) * this.uiScale).lineHeight(22 * this.uiScale).fontWeight(this.settingsRow ? FontWeight.Medium : FontWeight.Regular).maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1).fontColor($r('app.color.ink'))
        Text(this.value).fontSize((this.settingsRow ? 16 : 14) * this.uiScale).lineHeight(22 * this.uiScale).fontColor($r('app.color.muted')).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).constraintSize({ maxWidth: '60%' })
        if (this.showReminder) { FilterReminderDot() }
        if (this.checked === undefined) {
          SymbolGlyph(this.selectValue ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_right')).fontSize(12).fontColor([$r('app.color.faint')])
        } else if (this.checked) {
          SymbolGlyph($r('sys.symbol.checkmark')).fontSize(16).fontColor([$r('app.color.ink')])
        }
      }.width('100%').padding({ left: this.settingsRow ? 16 : 12, right: this.settingsRow ? 16 : 12 })
    }.id(this.control).constraintSize({ minHeight: this.settingsRow ? 52 : 48 }).width('100%').borderRadius(8).backgroundColor(this.settingsRow ? Color.Transparent : $r('app.color.panel')).onClick(this.action)
  }
}

@Component
export struct ChoiceRow {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop label: ResourceStr = '';
  @Prop detail: string = '';
  @Prop showReminder: boolean = false;
  @Prop swatch: ResourceColor | undefined = undefined;
  @Prop brand?: PickerBrand = undefined;
  @Prop description: string = '';
  @Prop group: string = '';
  @Prop control: string = '';
  @Prop selected: boolean = false;
  @Prop multi: boolean = false;
  @Prop available: boolean = true;
  action: () => void = () => {};

  private accessibleLabel(): string {
    return typeof this.label === 'string' ? this.label :
      this.getUIContext().getHostContext()?.resourceManager.getStringSync(this.label.id) || '';
  }

  build() {
    Row() {
      Row({ space: 8 }) {
        if (this.swatch !== undefined) { Circle().width(14).height(14).fill(this.swatch).stroke($r('app.color.line')).strokeWidth(1) }
        if (this.brand) { ModelBrandIcon({ brand: this.brand, control: this.control }) }
        Column({ space: 2 }) {
          Text(this.label).fontSize(15 * this.uiScale).fontColor($r('app.color.ink'))
          if (this.detail) { Text(this.detail).fontSize(13 * this.uiScale).fontColor($r('app.color.muted')) }
        }.alignItems(HorizontalAlign.Start).layoutWeight(1)
        if (this.showReminder) { FilterReminderDot() }
      }.layoutWeight(1).constraintSize({ minHeight: 48 }).padding({ left: 12, top: 6, bottom: 6 })
        .accessibilityLevel('no-hide-descendants').onClick(this.action)
      if (this.multi) {
        Checkbox({ name: this.accessibleLabel() }).select(this.selected).id(this.control)
          .width(20).height(20).margin({ left: 12, right: 12 }).responseRegion({ x: -12, y: -14, width: 44, height: 48 })
          .selectedColor($r('app.color.action')).accessibilityText(this.accessibleLabel()).accessibilityDescription(this.description || this.detail)
          .onClick(this.action)
      } else {
        Radio({ value: this.control, group: this.group }).checked(this.selected).id(this.control)
          .width(20).height(20).margin({ left: 12, right: 12 }).responseRegion({ x: -12, y: -14, width: 44, height: 48 })
          .accessibilityText(this.accessibleLabel()).accessibilityDescription(this.description || this.detail).onClick(this.action)
      }
    }.width('100%').borderRadius(8).backgroundColor($r('app.color.panel')).enabled(this.available)
  }
}
