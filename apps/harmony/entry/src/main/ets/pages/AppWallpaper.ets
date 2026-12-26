import { WallpaperChoice, WallpaperMotion } from '../services/interfacePreferences';

@Component
export struct AppWallpaper {
  @StorageProp('appWallpaper') private choice: WallpaperChoice = 'none';
  @StorageProp('wallpaperMotion') private motion: WallpaperMotion = 'subtle';
  @Prop moving: boolean = false;

  private first(): Resource {
    if (this.choice === 'mist') return $r('app.color.tag_blue');
    if (this.choice === 'aurora') return $r('app.color.tag_teal');
    if (this.choice === 'dusk') return $r('app.color.tag_indigo');
    return $r('app.color.tag_yellow');
  }

  private last(): Resource {
    if (this.choice === 'mist') return $r('app.color.tag_teal');
    if (this.choice === 'aurora') return $r('app.color.tag_purple');
    if (this.choice === 'dusk') return $r('app.color.tag_coral');
    return $r('app.color.tag_orange');
  }

  build() {
    Stack() {
      if (this.choice !== 'none') {
        Stack() {
          Column().width('100%').height('100%')
            .linearGradient({ angle: this.choice === 'dusk' ? 174 : 136,
              colors: [[this.first(), 0], [$r('app.color.canvas'), 0.54], [this.last(), 1]] })
          if (this.choice === 'paper') {
            Column() {
              ForEach(new Array<number>(36).fill(0), (_n: number, index: number) => {
                Divider().strokeWidth('1px').color($r('app.color.muted'))
              }, (_n: number, index: number) => index.toString())
            }.justifyContent(FlexAlign.SpaceEvenly).width('100%').height('100%')
          } else {
            Column().width('100%').height('100%').radialGradient({
              center: [this.choice === 'aurora' ? '88%' : '14%', '42%'], radius: '62%',
              colors: [[this.choice === 'dusk' ? $r('app.color.tag_pink') : this.first(), 0], [Color.Transparent, 1]]
            })
          }
        }.width('100%').height('100%').opacity(this.choice === 'paper' ? 0.11 : 0.2)
          .scale({ x: 1.08, y: 1.08 })
          .translate({ y: this.motion === 'subtle' && this.moving ? '-3%' : '0%' })
          .animation({ duration: this.motion === 'subtle' ? 650 : 0, curve: Curve.EaseOut })
      }
    }.width('100%').height('100%').clip(true).backgroundColor($r('app.color.canvas'))
      .accessibilityLevel('no-hide-descendants').hitTestBehavior(HitTestMode.None)
  }
}
