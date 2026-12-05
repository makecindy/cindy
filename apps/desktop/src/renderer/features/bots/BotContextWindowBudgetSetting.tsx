/**
 * 「模型供应商 → 智能路由 → 伙伴的模型」里的「上下文上限」（2026-11-30 定案入口）。
 *
 * 一块设置两个层次（2026-12-01 用户裁决，与「默认模型」同一结构）：
 * - 「默认上下文上限」一行管所有没单独设置的伙伴（真源在 main 的
 *   `bot-context-window-default-store.ts`，新建的与从别的电脑接过来的伙伴也继承）；
 * - 单独设置过的伙伴才逐行列出，每行仍是这个组件。
 *
 * 伙伴的对话页没有上下文圆环，所以用户在这里给这个伙伴一个默认窗口；它的所有会话
 * （主任务 / 频道 / 私聊话题 / delegation）启动时都继承，单个任务的档位仍可覆盖。
 * 伙伴抽屉的「模型」页保持只读（#12593）：那里只说现状并给「去设置」，编辑器只在这里。
 * 生效优先级（唯一口径，见 main 的 `sessionContextBudgetCore.ts`）：
 * 显式带值（远程 / IM / 定时任务）> 任务级已保存档位 > 伙伴自己的值 > 本机默认 > 模型级上限 / 目录默认。
 *
 * 档位沿用任务级同一份 `buildContextWindowBudgetOptions`，边界来自该伙伴当前主模型的**路由**
 * 窗口（默认窗口 / 目录物理上限 / 模型级上限）—— 渲染进程不自己拍数字，也不把另一条路由的
 * 值当成事实：解不出唯一候选时不渲染档位（与上下文圆环同一个取舍）。
 */
import { useMemo } from 'react';

import { formatTokenCount } from '@/components/status/ContextWindowBudgetChip';
import { Select } from '@/components/ui/select';
import { SettingsRow } from '@/components/ui/settings-rows';
import { useModelContextLimit } from '@/hooks/useModelContextLimit';
import { useProviders } from '@/hooks/useProviders';
import type { BotModelRoute } from '../../../shared/botModelChain';
import {
  buildContextWindowBudgetOptions,
  contextWindowBudgetTierPercent,
  normalizeContextWindowBudget,
  resolveContextWindowBudgetBase,
} from '../../../shared/sessionContextWindowBudget';
import { resolveRouteContextWindowBounds } from '../../../shared/sessionContextWindow';
import { useBotTranslation } from './botPronounContext';

/** 「跟随模型默认」在单选组里的值；档位本身用 token 数当值。 */
const FOLLOW_DEFAULT_VALUE = 'default';

function positive(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

/**
 * 渲染进程能给出档位的引擎。'acp' 插件引擎没有目录窗口；其他电脑上跑的伙伴，目录与模型级
 * 上限都在那台电脑，渲染进程拿不到权威边界 —— 两种情况都不出档位，而不是拿本机目录冒充。
 */
function routeMakerAgent(route: BotModelRoute | null) {
  if (!route || route.harness === 'acp' || route.agentDeviceId) return null;
  return route.harness === 'claude' ? 'claude-code' : route.harness;
}

/**
 * 这个伙伴在「跟随模型默认」时实际会用的窗口；解不出唯一候选（ACP / 远程 / 无模型）返回 null。
 * 设置页用它给「刚被单独选中的伙伴」一个初始值：写成显式值，行为与跟随默认那一刻完全相同。
 */
export function botContextWindowDefaultWindow(
  catalog: Parameters<typeof resolveRouteContextWindowBounds>[0],
  route: BotModelRoute | null,
): number | null {
  const makerAgent = routeMakerAgent(route);
  if (!makerAgent || !route?.model) return null;
  const bounds = resolveRouteContextWindowBounds(catalog, makerAgent, route.providerId ?? null, route.model);
  return positive(bounds?.defaultWindow);
}

/**
 * 这一行会不会渲染，与组件内的判定同源：解得出路由的默认窗口就出档位；解不出但存过值，
 * 仍出一行当清除入口。智能路由页按它决定「上下文上限」标题的显隐：一行都不出时
 * （例如伙伴走的智能路由解不出唯一窗口）不能只留一个空标题和说明。
 */
export function botContextWindowBudgetRowVisible(
  catalog: Parameters<typeof resolveRouteContextWindowBounds>[0],
  route: BotModelRoute | null,
  value: number | null | undefined,
): boolean {
  if (normalizeContextWindowBudget(value) !== null) return true;
  return botContextWindowDefaultWindow(catalog, route) !== null;
}

export function BotContextWindowBudgetSetting({
  title,
  hint,
  route,
  value,
  followedWindow = null,
  onChange,
  searchAction = "Sets this buddy's default context window; indexed by the buddy models section entry",
  disabled = false,
}: {
  /** 这一行的名称（伙伴名，或「默认上下文上限」）；缺省用通用标题。 */
  title?: string;
  /** 说明文案；缺省用伙伴自己的那一句。 */
  hint?: string;
  /** 该伙伴当前主模型的路由；null = 还没定模型（不渲染）。默认行传「默认模型」那条路由。 */
  route: BotModelRoute | null;
  /** 已存的默认预算（`capabilities.contextWindowBudget`，或本机的全局默认值）。 */
  value: number | null | undefined;
  /**
   * 选「跟随模型默认」时实际用的窗口：伙伴行传这台电脑的全局默认值（没设过 = null）。
   * 不传则跟随当前路由的默认窗口 —— 默认行自己就是这样。
   */
  followedWindow?: number | null;
  onChange(next: number | null): void;
  /** 设置搜索里这条控件的用途（默认行与伙伴行需要分别登记）。 */
  searchAction?: string;
  disabled?: boolean;
}) {
  const { t } = useBotTranslation();
  const { providers } = useProviders();
  const makerAgent = routeMakerAgent(route);
  const providerId = route?.providerId ?? null;
  const model = route?.model ?? null;
  const bounds = useMemo(
    () =>
      makerAgent && model
        ? resolveRouteContextWindowBounds({ providers }, makerAgent, providerId, model)
        : null,
    [providers, makerAgent, providerId, model],
  );
  // 同一路由上用户设过的模型级「上下文上限」是更紧的上界（main 的 tighterBudget 一定取更紧者）。
  // 来源优先用路由解出的 providerId（与 main 的来源解析同口径），缺失时才用伙伴资料里的。
  const limitProviderId = bounds?.providerId ?? providerId;
  const modelLimitView = useModelContextLimit(
    makerAgent && model && limitProviderId
      ? { agent: makerAgent, providerId: limitProviderId, modelId: model }
      : null,
  );
  const modelLimit = positive(modelLimitView.limit);
  const defaultWindow = positive(bounds?.defaultWindow);
  const maxWindow = positive(bounds?.maxWindow);
  // 生效窗口的上界与任务级同口径：目录物理上限与模型级上限取更紧者。
  const ceiling = [maxWindow, modelLimit]
    .filter((entry): entry is number => entry !== null)
    .reduce<number | null>((min, entry) => (min === null || entry < min ? entry : min), null);
  const effective = (tokens: number): number =>
    ceiling === null ? tokens : Math.min(tokens, ceiling);

  const options = useMemo(
    () =>
      defaultWindow === null
        ? []
        : buildContextWindowBudgetOptions({ defaultWindow, maxWindow, modelLimit }),
    [defaultWindow, maxWindow, modelLimit],
  );
  const stored = normalizeContextWindowBudget(value);
  // 选「跟随模型默认」时实际落的窗口：伙伴行跟的是这台电脑的默认上限（设过时），否则才是模型默认。
  const followed = positive(followedWindow) ?? defaultWindow;
  const boundsAvailable = defaultWindow !== null && options.length > 0;
  // 解不出当前路由的上界时，只要存过值仍要给出「跟随模型默认」这一项当作清除入口：
  // 换了远程模型或 ACP 后数字还在资料里，藏起整行等于用户再也删不掉它（Greptile P2，2026-12-01）。
  if (!boundsAvailable && stored === null) return null;

  let cardOptions: { value: string; label: string }[] = [];
  let cardValue = FOLLOW_DEFAULT_VALUE;
  if (boundsAvailable) {
    // 百分比与任务级档位同一基准（`min(目录物理上限, 模型级上限)`，两者缺省时退回默认窗口），
    // 每行都按同一个分母算，才与上下文圆环里的档位读法一致。
    const tierBase = resolveContextWindowBudgetBase({ defaultWindow, maxWindow, modelLimit });
    // 已存值是**用户请求值**（未夹紧）：与 options 里同一口径比较，再按上限夹成生效值显示。
    const selectedTokens = stored ?? followed ?? defaultWindow;
    const selectOptions = options.map((option) => {
      if (option.kind === 'default') {
        // 这一档的窗口是「跟随默认」实际会用的值（伙伴行可能是本机的默认上限）。
        return {
          value: FOLLOW_DEFAULT_VALUE,
          label: `${t('bots.model.contextWindow.followDefault')} · ${formatTokenCount(effective(followed ?? option.tokens))}`,
        };
      }
      const tokens = formatTokenCount(effective(option.tokens));
      const percent = contextWindowBudgetTierPercent(option.tokens, tierBase);
      return {
        value: String(option.tokens),
        label:
          percent === null
            ? tokens
            : `${t('ccAgent.contextWindowBudget.optionPercent', { percent })} · ${tokens}`,
      };
    });
    // 只有「没存值」才显示跟随默认：存了与实际默认相同的数字，也要如实显示成那个数字，
    // 否则用户以为没设过，而后端仍在用它（Greptile P2，2026-11-30）。
    const selectedValue = stored === null ? FOLLOW_DEFAULT_VALUE : String(stored);
    // 已存值可能不在当前档位集合里（目录窗口变过、或它来自旧口径）：补一条当前档，
    // 否则单选组没有匹配项、界面会显示成空。
    if (!selectOptions.some((option) => option.value === selectedValue)) {
      selectOptions.push({
        value: selectedValue,
        label: formatTokenCount(effective(selectedTokens)),
      });
    }
    // 单选组的值必须唯一（夹紧后两条档位可能落到同一个窗口，例如模型级上限比比例档更紧）：
    // 保留先出现的那条，否则单选组会出现两条选中同一值的项。
    const uniqueOptions = selectOptions.filter(
      (option, index) => selectOptions.findIndex((entry) => entry.value === option.value) === index,
    );
    cardOptions = uniqueOptions;
    cardValue = selectedValue;
  } else if (stored !== null) {
    cardValue = String(stored);
    cardOptions = [
      { value: FOLLOW_DEFAULT_VALUE, label: t('bots.model.contextWindow.followDefault') },
      { value: String(stored), label: formatTokenCount(stored) },
    ];
  }

  return (
    <SettingsRow
      title={title ?? t('bots.model.contextWindow.title')}
      hint={hint ?? t('bots.model.contextWindow.hint')}
      wrap
      trailing={
        <Select
          data-settings-search-action={searchAction}
          label={t('bots.model.contextWindow.title')}
          value={cardValue}
          options={cardOptions}
          disabled={disabled}
          width="sm"
          onValueChange={(next) => {
            // 选中「跟随模型默认」上报 null（= 不落任何数字），与任务级档位同一语义。
            onChange(
              next === FOLLOW_DEFAULT_VALUE ? null : normalizeContextWindowBudget(Number(next)),
            );
          }}
        />
      }
    />
  );
}
