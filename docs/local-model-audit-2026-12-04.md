# 本地模型复核：2026-12-04

## 本轮结论

2026-12-04 阿里 Qwen 团队在 Apache 2.0 下开源 **Qwen4-35B-A3B**（35B 总参数 / 3B 激活 + 20.5B Per-Layer N-gram Embedding + 2B MTP，原生多模态与原生 1M 上下文）。

本轮按三维取舍（能力、速度、运行内存）同步更新服务端正本与客户端离线副本：

- **新增推荐型号 `qwen4-35b-a3b`（`Qwen4 35B A3B`）**：加入共用 `featuredIds`，推荐顺序更新为 `["qwen38-flash-next", "qwen4-35b-a3b", "qwen38-27b"]`。
  - 192 GB 及以上：主推 `Qwen3.8 Flash-Next`，轻快备选升级为 `Qwen4 35B A3B`。
  - 48 GB – 128 GB：主推升级为 `Qwen4 35B A3B`，致密备选保留 `Qwen3.8 27B`。
  - 32 GB：保持 `Qwen3.8 27B` 为主推（Ollama 官方 `qwen4:35b-a3b-nvfp4` / `q4_K_M` 体积 35.89–36.98 GB，门槛保守记 48 GB；llama.cpp 在默认 `--lazy-mode auto` 下驻留内存约 21.9 GB，32 GB Mac 也可在候选目录中手动下载试用）。
  - 16 GB 及以下 / 内存未知：继续保持空推荐，不自动晋升低内存候选。
- **淘汰旧候选**：移出 `qwen36-35b`（直系前代）和 `nemotron35-30b`（同为 48 GB 档 MoE，AA v5.0.2 仅 6 分）。目录由 8 款收敛为 7 款；目录淘汰不卸载用户已装模型，也不影响手动标签下载。
- **全量核验既有包装**：逐一复核所有 Ollama manifest 与 Hugging Face GGUF 大小，更新 5 个 Ollama 标签与 1 个 GGUF 文件的最新 `sizeBytes` 与 `verifiedAt`（`2026-12-04`）。
- **运行时配置优化**：
  - `llama.cpp` 为 `ggml-org/Qwen4-35B-A3B-GGUF` 与 `unsloth/Qwen4-35B-A3B-GGUF` 提供默认 262,144、最高 1,000,000 的**原生**上下文配置（不注入 YaRN 缩放参数）、官方思考采样参数、多档思考能力声明、按本机内存自动选档（Apple Silicon 64 GB+ 选 `Q8_0`、48 GB 选 `Q6_K`、32 GB 及跨平台选 `Q4_K_M`）、自动配套下载校验 `mmproj` 视觉编码器与 `mtp` 投机解码头（并在 `models.ini` 启用 `spec-type = draft-mtp`），同时补齐托管运行环境一键升级入口（支持旧版用户就地升到 `v1.1.1+`）。
  - Ollama 托管模型接入 `qwen4` 原生配置（多模态图片输入、4 档思考 `off/low/high/xhigh` 与推荐采样），对所有非特例模型自动读取 `/api/show` 的 `vision` / `thinking` 能力，补齐托管 sidecar 一键升级与低于 `0.40.21` 时的版本更新提示。
  - 修复 `recommendReason` 仅识别 `qwen38-27b` 与 `qwen38-flash-next` 导致新主推型号误回落到 `compact` 文案的问题。

## 能力证据：Artificial Analysis v5.0.2 同版本复核

访问日期均为 `2026-12-04`。v5.0 体系已重构评测集，分值不得与 2026-09-24 的 v4.3.2 混算。以下均为上游页面值，不代表本地量化实测成绩：

| 模型 | AA v5.0.2 指数 | 证据状态与本轮决定 |
| --- | ---: | --- |
| [Qwen3.8 Flash-Next](https://artificialanalysis.ai/models/qwen3-8-flash-next) | 28 | 保留 192 GB+ 能力主推；本机速度与峰值内存仍待实测 |
| [Qwen4 35B A3B](https://artificialanalysis.ai/models/qwen4-35b-a3b) | 25 | **新增并进入 `featuredIds` 第二位**（48–128 GB 主推、192 GB+ 轻快备选） |
| [Qwen3.8 27B](https://artificialanalysis.ai/models/qwen3-8-27b) | 20 | 保留 32 GB 主推及 48–128 GB 致密备选 |
| [Nemotron 3.5 Lightning 30B](https://artificialanalysis.ai/models/nemotron-3-5-lightning) | 6 | **移出目录**：同为 48 GB MoE 档，能力明显落后 |
| [Qwen3.6 35B A3B](https://artificialanalysis.ai/models/qwen3-6-35b-a3b) | — | **移出目录**：已被直系继任 Qwen4 35B A3B 替代 |
| [Gemma 4 31B](https://artificialanalysis.ai/models/gemma-4-31b) / [26B A4B](https://artificialanalysis.ai/models/gemma-4-26b-a4b) | 各 4 | 不加入：相对现有档位无优势 |
| [Laguna S 2.1 118B A8B](https://huggingface.co/poolside/Laguna-S-2.1) | 未收录 | 保留 128 GB Mac 编程候选，待同机工具调用与速度比较 |
| [Qwen3.5 4B](https://artificialanalysis.ai/models/qwen3-5-4b) / [9B](https://artificialanalysis.ai/models/qwen3-5-9b) / [Gemma 4 12B](https://artificialanalysis.ai/models/gemma-4-12b) | estimated | 保留 8–16 GB 低内存候选，不自动推荐 |

## 运行环境与未验证项

- **Ollama 最低版本**：`qwen4:35b-a3b-nvfp4` / `qwen4:35b-a3b-q4_K_M` manifest 均声明 `requires: "0.40.21"`。
- **llama.cpp 最低版本**：`ggml-org/Qwen4-35B-A3B-GGUF` 需 `llama.cpp >= v1.1.1`（发布日 2026-12-04）。
- **未验证项**：Qwen4-35B-A3B 在本机 Apple Silicon / PC 上的 Ollama 与 llama.cpp TTFT、预填充/生成速度、1M 上下文峰值内存、swap 与多轮工具调用稳定性待实机补测。
- **同步基线**：服务端完整 Registry revision 为 `2026-12-04T10:30:01.000Z`，客户端离线副本 revision 为 `2026-12-04T10:30:00.000Z`（保留客户端 PR #13093 既有的 `xd/deepseek-deepseek-v4-flash` 图片输入覆盖，服务端部署后仍以更高 revision 覆盖离线副本；均不代表生产已部署）。
