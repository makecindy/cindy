import { resolveLoginStage } from '../services/protocol.generated';

interface StageBox { x: number; y: number; w: number; h: number }
interface Stage { cindy: StageBox; word: StageBox; slogan: StageBox; scale: number; loginY: number }

@Component
export struct LoginBrand {
  @Prop stageWidth: number = 375;
  @Prop stageHeight: number = 740;

  private stage(): Stage { return resolveLoginStage(this.stageWidth, this.stageHeight); }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      Image($r('app.media.login_hero')).objectFit(ImageFit.Contain)
        .width(this.stage().cindy.w * this.stage().scale).height(this.stage().cindy.h * this.stage().scale)
        .position({ x: this.stage().cindy.x * this.stage().scale, y: this.stage().cindy.y * this.stage().scale }).accessibilityLevel('no')
      Image($r('app.media.login_wordmark')).objectFit(ImageFit.Contain)
        .width(this.stage().word.w * this.stage().scale).height(this.stage().word.h * this.stage().scale)
        .position({ x: this.stage().word.x * this.stage().scale, y: this.stage().word.y * this.stage().scale }).accessibilityLevel('no')
      Image($r('app.media.login_slogan')).objectFit(ImageFit.Contain)
        .width(this.stage().slogan.w * this.stage().scale).height(this.stage().slogan.h * this.stage().scale)
        .position({ x: this.stage().slogan.x * this.stage().scale, y: this.stage().slogan.y * this.stage().scale }).accessibilityLevel('no')
    }.width(this.stageWidth).height(Math.max(this.stage().loginY, this.stage().word.y + this.stage().word.h + 20) * this.stage().scale).clip(true)
      .accessibilityGroup(true).accessibilityText('Cindy')
  }
}
