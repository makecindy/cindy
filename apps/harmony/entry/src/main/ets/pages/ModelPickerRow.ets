import { PreferenceOption, ModelSettings, ModelParameterChange, ModelSpeed } from '../services/workspace';
import { managementText } from '../services/homeManagement';
import { agentDisplayLabel, agentShortBadge, codexEffortDescription, effortDisplayLabel, formatContextWindow, speedDisplayLabel } from '../services/unifiedModelPicker';
import { ModelBrandIcon } from './ModelBrandIcon';

@Component
export struct ModelPickerRow {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop option: PreferenceOption;
  @Prop selected: boolean = false;
  @Prop available: boolean = true;
  @Prop locale: string = 'zh-CN';
  choose: () => void = () => {};
  configure: () => void = () => {};
  quickChange: (patch: ModelParameterChange) => void = () => {};

  private hasQuickMenu(): boolean {
    return (this.option.efforts?.length || 0) > 0 || !!this.option.supportsFast;
  }

  private subtitleText(): string {
    if (this.option.disabledReason) return this.option.disabledReason;
    const parts: string[] = [];
    if (this.option.kind === 'group') {
      const count = this.option.sourceCount || 0;
      if (count > 0) {
        const key = count === 1 ? 'models.modelGroups.sourceCount_one' : 'models.modelGroups.sourceCount_other';
        parts.push(managementText(this.locale, key, { count }) || `${count}`);
      }
      if (this.option.strategyLabel) parts.push(this.option.strategyLabel);
      return parts.join(' · ');
    }
    if (this.option.remoteDeviceName) parts.push(this.option.remoteDeviceName);
    if (this.option.agent && (this.option.agents?.length || 0) > 1) {
      const badge = agentShortBadge(this.option.agent);
      if (badge) parts.push(badge);
    }
    if (this.option.contextLabel) parts.push(this.option.contextLabel);
    if (this.option.quotaLabel) parts.push(this.option.quotaLabel);
    if (!parts.length && !this.option.provider && this.option.summary) parts.push(this.option.summary);
    return parts.join(' · ');
  }

  private quickChipLabel(): string {
    const parts: string[] = [];
    if (this.option.effort) {
      parts.push(effortDisplayLabel(this.option.effort, this.locale, this.option.effortNames));
    }
    if (this.option.fastMode) {
      parts.push(speedDisplayLabel(this.option.fastMode, this.locale));
    }
    return parts.join(' · ') || managementText(this.locale, 'models.unified.configure') || '设置';
  }

  @Builder
  quickMenu() {
    Menu() {
      if (this.option.efforts && this.option.efforts.length > 0) {
        MenuItemGroup({
          header: managementText(this.locale, 'models.options.reasoningEffort') || '推理强度',
          footer: codexEffortDescription(this.option.agent, this.option.efforts, this.option.effort, this.locale) || undefined,
        }) {
          ForEach(this.option.efforts, (level: string) => {
            MenuItem({ content: effortDisplayLabel(level, this.locale, this.option.effortNames) })
              .selected(this.option.effort === level)
              .selectIcon(true)
              .onClick(() => {
                if (level !== this.option.effort) this.quickChange({ effort: level });
              })
          }, (level: string) => level)
        }
      }
      if (this.option.supportsFast) {
        MenuItemGroup({ header: managementText(this.locale, 'models.options.speed.label') || '速度' }) {
          MenuItem({ content: speedDisplayLabel(false, this.locale) })
            .selected(!this.option.fastMode)
            .selectIcon(true)
            .onClick(() => {
              if (this.option.fastMode) this.quickChange({ fastMode: false });
            })
          MenuItem({ content: speedDisplayLabel(true, this.locale) })
            .selected(this.option.fastMode === true)
            .selectIcon(true)
            .onClick(() => {
              if (this.option.fastMode !== true) this.quickChange({ fastMode: true });
            })
          if (this.option.supportsUltrafast) {
            MenuItem({ content: speedDisplayLabel('ultrafast', this.locale) })
              .selected(this.option.fastMode === 'ultrafast')
              .selectIcon(true)
              .onClick(() => {
                if (this.option.fastMode !== 'ultrafast') this.quickChange({ fastMode: 'ultrafast' });
              })
          }
        }
      }
      MenuItemGroup() {
        MenuItem({ content: managementText(this.locale, 'models.unified.moreSettings') || '更多设置…' })
          .onClick(() => this.configure())
      }
    }
  }

  build() {
    Row({ space: 4 }) {
      Button({ type: ButtonType.Normal }) {
        Row({ space: 10 }) {
          if (this.option.kind === 'group') {
            Stack() {
              SymbolGlyph($r('sys.symbol.wand_and_stars')).fontSize(16).fontColor([$r('app.color.ink')])
            }.width(20).height(20).accessibilityLevel('no')
          } else if (this.option.brand) {
            ModelBrandIcon({ brand: this.option.brand, control: 'pref-' + this.option.id })
          }
          Column({ space: 2 }) {
            Row({ space: 6 }) {
              Text(this.option.title).fontSize(15 * this.uiScale).fontColor(this.option.disabled ? $r('app.color.muted') : $r('app.color.ink'))
                .fontWeight(FontWeight.Medium).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).constraintSize({ maxWidth: '80%' })
              if (this.option.costMarks) {
                Text(this.option.costMarks).fontSize(12 * this.uiScale).fontColor($r('app.color.faint')).maxLines(1)
              }
              if (this.option.favorite) {
                SymbolGlyph($r('sys.symbol.star_fill')).fontSize(12).fontColor([$r('app.color.warning')]).accessibilityLevel('no')
              }
            }.width('100%').alignItems(VerticalAlign.Center)
            if (this.subtitleText()) {
              Text(this.subtitleText())
                .fontSize(12 * this.uiScale)
                .fontColor(this.option.disabledReason ? $r('app.color.danger') : $r('app.color.muted'))
                .maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
            }
          }.alignItems(HorizontalAlign.Start).layoutWeight(1)
          if (this.selected) {
            SymbolGlyph($r('sys.symbol.checkmark')).fontSize(16).fontColor([$r('app.color.ink')]).accessibilityLevel('no')
          }
        }.width('100%').padding({ left: 12, right: 6, top: 8, bottom: 8 })
      }.id('pref-' + this.option.id).layoutWeight(1).constraintSize({ minHeight: 54 }).padding(0)
        .backgroundColor(Color.Transparent).accessibilityText(this.option.title).accessibilityDescription(this.subtitleText() || this.option.summary || '')
        .accessibilitySelected(this.selected).enabled(this.available && !this.option.disabled).onClick(this.choose)
      if (this.hasQuickMenu()) {
        Button({ type: ButtonType.Normal }) {
          Row({ space: 3 }) {
            Text(this.quickChipLabel()).fontSize(12 * this.uiScale).fontColor($r('app.color.muted'))
              .fontWeight(FontWeight.Medium).maxLines(1)
            SymbolGlyph($r('sys.symbol.chevron_down')).fontSize(10).fontColor([$r('app.color.faint')])
          }.padding({ left: 8, right: 8, top: 6, bottom: 6 }).borderRadius(8).backgroundColor($r('app.color.chip'))
        }.id('model-settings-' + this.option.id).constraintSize({ minWidth: 44, minHeight: 44 }).padding({ left: 2, right: 6 })
          .backgroundColor(Color.Transparent)
          .accessibilityText($r('app.string.picker_configure_model', this.option.title))
          .enabled(this.available).bindMenu(this.quickMenu())
      } else {
        Button({ type: ButtonType.Normal }) {
          Stack() {
            SymbolGlyph($r('sys.symbol.slider_horizontal_2')).fontSize(18).fontColor([$r('app.color.ink')])
          }.width(32).height(32).borderRadius(8).backgroundColor($r('app.color.chip'))
        }.id('model-settings-' + this.option.id).width(44).height(48).padding(0).backgroundColor(Color.Transparent)
          .accessibilityText($r('app.string.picker_configure_model', this.option.title)).accessibilityDescription(this.option.summary || '')
          .enabled(this.available).onClick(this.configure)
      }
    }.width('100%').opacity(this.option.disabled ? 0.55 : 1)
  }
}

@Component
export struct ModelSettingsPanel {
  @StorageProp('colorBlindFriendly') private colorBlind: boolean = false;
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  @Prop option: PreferenceOption;
  @Prop settings: ModelSettings;
  @Prop agent: string = '';
  @Prop locale: string = 'zh-CN';
  @Prop available: boolean = true;
  change: (patch: ModelParameterChange) => void = () => {};
  toggleFavorite: () => void = () => {};
  restoreRecommended: () => void = () => {};

  private effortName(id: string): string {
    return effortDisplayLabel(id, this.locale, this.option.effortNames);
  }

  private speedValue(index: number): ModelSpeed { return index === 2 ? 'ultrafast' : index === 1; }
  private speedName(value: ModelSpeed): string { return speedDisplayLabel(value, this.locale); }

  private harnessTitle(agent: string): string {
    const label = agentDisplayLabel(agent);
    if (agent === this.settings.recommendedAgent) {
      const rec = managementText(this.locale, 'models.unified.recommended') || '推荐';
      return `${label} (${rec})`;
    }
    return label;
  }

  private sourceDisplay(): string {
    const base = this.settings.providerTitle || this.option.summary || this.option.provider || '';
    return this.settings.remoteDeviceName ? `${base} · ${this.settings.remoteDeviceName}` : base;
  }

  private contextDisplay(): string {
    const size = this.settings.contextLabel || formatContextWindow(this.option.contextWindow);
    if (!size) return '';
    return managementText(this.locale, 'models.picker.contextSuffix', { size }) || size;
  }

  @Builder
  label(value: ResourceStr) {
    Text(value).layoutWeight(1).fontSize(15 * this.uiScale).fontColor($r('app.color.ink'))
  }

  @Builder
  info(label: ResourceStr, value: string, tint?: ResourceColor) {
    Row({ space: 12 }) {
      this.label(label)
      Text(value).fontSize(14 * this.uiScale).fontColor(tint || $r('app.color.muted'))
        .constraintSize({ maxWidth: '64%' }).textAlign(TextAlign.End)
    }.width('100%').constraintSize({ minHeight: 44 }).accessibilityGroup(true)
  }

  build() {
    Scroll() {
      Column({ space: 4 }) {
        if (this.sourceDisplay()) { this.info($r('app.string.picker_source'), this.sourceDisplay()) }
        if (this.contextDisplay()) { this.info($r('app.string.picker_context_window'), this.contextDisplay()) }
        if (this.settings.priceLine) {
          this.info(managementText(this.locale, 'models.picker.priceTitle') || '每百万 token', this.settings.priceLine)
        }
        if (this.settings.discountLabel) {
          this.info('', this.settings.discountLabel, (this.colorBlind ? $r('app.color.accessible_done') : $r('app.color.status_done')))
        }
        if (this.settings.quotaLabel) {
          this.info(managementText(this.locale, 'models.unified.quotaUpdating') ? '配额' : 'Quota', this.settings.quotaLabel)
        }
        if ((this.settings.agents?.length || 0) > 1) {
          Row({ space: 12 }) {
            this.label(managementText(this.locale, 'models.unified.harness') || 'Harness')
            Select((this.settings.agents || []).map((a: string): SelectOption => ({ value: this.harnessTitle(a) })))
              .id('model-harness').accessibilityText(managementText(this.locale, 'models.unified.harness') || 'Harness')
              .enabled(this.available)
              .selected(Math.max(0, (this.settings.agents || []).indexOf(this.settings.agent || this.agent)))
              .value(this.harnessTitle(this.settings.agent || this.agent))
              .onSelect((index: number) => {
                const next = this.settings.agents?.[index];
                if (next && next !== (this.settings.agent || this.agent)) this.change({ agent: next });
              })
          }.width('100%').constraintSize({ minHeight: 52 })
        } else if (this.settings.agent || this.agent) {
          this.info(managementText(this.locale, 'models.unified.harness') || $r('app.string.engine'), agentDisplayLabel(this.settings.agent || this.agent))
        }
        if (this.option.efforts?.length) {
          Row({ space: 12 }) {
            this.label($r('app.string.picker_effort'))
            Select(this.option.efforts.map((id: string): SelectOption => ({ value: this.effortName(id) })))
              .id('model-effort').accessibilityText($r('app.string.picker_effort')).enabled(this.available)
              .selected(Math.max(0, this.option.efforts.indexOf(this.settings.effort))).value(this.effortName(this.settings.effort))
              .onSelect((index: number) => {
                const id = this.option.efforts?.[index];
                if (id && id !== this.settings.effort) this.change({ effort: id });
              })
          }.width('100%').constraintSize({ minHeight: 52 })
          if (codexEffortDescription(this.settings.agent || this.agent, this.option.efforts, this.settings.effort, this.locale)) {
            Text(codexEffortDescription(this.settings.agent || this.agent, this.option.efforts, this.settings.effort, this.locale))
              .id('model-effort-description')
              .fontSize(12 * this.uiScale)
              .fontColor($r('app.color.muted'))
              .width('100%')
              .margin({ bottom: 6 })
          }
        }
        if (this.settings.supportsFast) {
          Row({ space: 12 }) {
            this.label(this.settings.supportsUltrafast ? $r('app.string.picker_speed') : $r('app.string.picker_fast_mode'))
            if (this.settings.supportsUltrafast) {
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
        Row({ space: 10 }) {
          Button({ type: ButtonType.Normal }) {
            Row({ space: 6 }) {
              SymbolGlyph(this.settings.favorite ? $r('sys.symbol.star_fill') : $r('sys.symbol.star'))
                .fontSize(15).fontColor([this.settings.favorite ? $r('app.color.warning') : $r('app.color.ink')])
              Text(managementText(this.locale, this.settings.favorite ? 'models.unified.savedConfiguration' : 'models.unified.favoriteConfiguration') || (this.settings.favorite ? '已收藏' : '收藏此配置'))
                .fontSize(14 * this.uiScale).fontColor($r('app.color.ink')).fontWeight(FontWeight.Medium).maxLines(1)
            }.padding({ left: 14, right: 14, top: 10, bottom: 10 }).justifyContent(FlexAlign.Center)
          }.id('model-toggle-favorite').layoutWeight(1).constraintSize({ minHeight: 44 })
            .borderRadius(10).backgroundColor($r('app.color.chip')).enabled(this.available).onClick(this.toggleFavorite)
          Button({ type: ButtonType.Normal }) {
            Text(managementText(this.locale, 'models.unified.restoreRecommended') || '恢复推荐')
              .fontSize(14 * this.uiScale).fontColor($r('app.color.muted')).fontWeight(FontWeight.Medium).maxLines(1)
              .padding({ left: 14, right: 14, top: 10, bottom: 10 })
          }.id('model-restore-recommended').constraintSize({ minHeight: 44 })
            .borderRadius(10).backgroundColor($r('app.color.chip')).enabled(this.available).onClick(this.restoreRecommended)
        }.width('100%').margin({ top: 14 })
      }.width('100%').padding({ left: 24, right: 24, bottom: 16 })
    }.align(Alignment.Top).width('100%').layoutWeight(1)
  }
}
