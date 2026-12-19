# 模型元数据优先级：能力以目录为准，手动声明只作兜底

- **图片输入按目录判定**：模型是否接受图片输入，先看供应商目录与实时发现（`supportsImageInput`、`modalities.input`），目录缺报时再看内置模型族知识（`resolveModelImageInputSupport`：Claude / GPT / Gemini / Grok / Qwen-VL 判为支持，DeepSeek 文本系列与 GLM 5.2 判为不支持），仍无法判定才视为「目录未声明」。设置抽屉「跟随供应商」显示的就是这一条结果，用户不需要为已知模型再声明一遍。
- **目录判定生效**：Pi 会话的 `models.json` 按同一结果写 `input`；切换模型时按 active catalog 对齐，目录判不支持的模型在客户端直接拒发图片并提示下一步，不再把图片发到上游换 400。
- **手动声明是例外**：只有目录与模型族都无法判定的模型，才在「设置 → 模型供应商 → 模型高级设置」里手动选「支持 / 不支持」。内置供应商保持只读，组织托管配置不可改。
- **显式声明不被覆盖**：用户或目录写下的 `true` / `false` 原样保留并优先于知识推断；`false` 不会在投影时被丢弃成「未声明」。保存后对已打开的任务在下一轮生效，需要重载子进程时会明确提示。

## 判定顺序

1. 供应商实时目录的显式声明（`supportsImageInput`，其次 `modalities.input`）。
2. 内置模型注册表与代际默认（`modelMetadataLayers` / `modelGeneration`）。
3. 模型族知识（`classifyVisionCapability`）。
4. 客户端缺省：目录完全未声明时按支持放行（#4854），不把「未声明」当成明确拒绝。

## 相关行为

- 思考档位（`efforts` / `defaultEffort`）沿用同一优先级：目录声明优先，目录缺报时用注册表与代际默认，仍缺报才在抽屉手动声明；声明只写本机 `model-catalog-overrides.json`，不改连接配置，也不回写网关或组织托管配置。
- 声明与目录不一致时以目录为准重新对账；重载未确认即终止本次任务（fail-closed），不静默照发。
