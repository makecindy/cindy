import { PillAction } from './Controls';

@Component
export struct WelcomePages {
  finish: () => void = () => {};
  private controller: SwiperController = new SwiperController();
  @State private index: number = 0;

  @Builder
  poster(image: Resource, title: Resource, description: Resource) {
    Column({ space: 16 }) {
      Image(image).width('100%').layoutWeight(1).objectFit(ImageFit.Contain).accessibilityLevel('no')
      Text(title).fontSize(25).fontWeight(FontWeight.Bold).fontColor($r('app.color.ink')).textAlign(TextAlign.Center)
      Text(description).fontSize(16).lineHeight(24).fontColor($r('app.color.muted')).textAlign(TextAlign.Center)
    }.padding({ left: 20, right: 20, bottom: 56 }).width('100%').height('100%')
  }

  build() {
    Column({ space: 18 }) {
      Row() {
        Blank()
        Button($r('app.string.welcome_skip')).height(44).fontColor($r('app.color.muted'))
          .backgroundColor(Color.Transparent).onClick(this.finish)
      }.width('100%')
      Swiper(this.controller) {
        this.poster($r('app.media.welcome_poster_1'), $r('app.string.welcome_welcome_title'), $r('app.string.welcome_welcome_description'))
        this.poster($r('app.media.welcome_poster_2'), $r('app.string.welcome_team_title'), $r('app.string.welcome_team_description'))
        this.poster($r('app.media.welcome_poster_3'), $r('app.string.welcome_remote_title'), $r('app.string.welcome_remote_description'))
        this.poster($r('app.media.welcome_poster_4'), $r('app.string.welcome_game_title'), $r('app.string.welcome_game_description'))
      }.loop(false).layoutWeight(1).width('100%').onChange((i: number) => { this.index = i; })
      PillAction({ prominent: true, label: this.index === 3 ? $r('app.string.welcome_start') : $r('app.string.welcome_next'),
        onTap: () => { if (this.index === 3) this.finish(); else this.controller.showNext(); } })
    }.padding({ left: 16, right: 16, bottom: 24 }).width('100%').height('100%').backgroundColor($r('app.color.canvas'))
  }
}
