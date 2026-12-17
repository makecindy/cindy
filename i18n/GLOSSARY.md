<!-- 本文件由 scripts/generate-glossary-doc.mjs 自动生成，请勿手改。 -->
<!-- 修改术语请编辑 i18n/glossary.json，然后运行 pnpm i18n:glossary-doc。 -->

# Cindy 术语表

产品术语的唯一事实源。**新增或修改任何 UI 文案前先查这里**——同一个概念在不同界面译法不一致，是用户能直接看见的质量问题。

> **这是一份参考，不是替换表。**
>
> 表里的「译法」是默认情况下的选择，不是「见到 A 就换成 B」的映射。同一个中文词往往
> 对应多个英文概念——「额度」同时是 Balance / Quota / Credits 的正确译法，「代理」同时是
> Agent / Subagent / Proxy 的译法——具体这一条文案该怎么译，取决于它的英文源和这个 key
> 的实际用途。
>
> 所以：**禁止拿本表做脚本批量替换**。门禁只报告「这里用了禁用译法」并给出英文源，
> 不给替换目标；改哪一条、改成什么，逐条读语境决定。

- 数据正本：`i18n/glossary.json`（本文件由它生成）
- 自动门禁：`pnpm check:i18n-glossary`（随 CI 阻断）
- 存量豁免：`i18n/glossary-baseline.json`（只减不增）

## 已裁决术语

这些术语的译法已定，**违反会阻断 CI**。

| 英文 | zh-CN | zh-TW | ja | ko | fr | es | de | pt-PT | pt-BR | zh-Hant-x-lzh | zh-Hans-x-lzh | id | it | 禁用译法 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Active** | 活跃 | 活躍 | アクティブ | 활성 | actif | Activo | Aktiv | Ativo | Ativo | 活躍 | 活跃 | Aktif | Attivo | zh-CN: 活动（仅当英文含 Active）；zh-TW: 活動（仅当英文含 Active） |
| **Agent** | `Agent`（保留英文） | `Agent`（保留英文） | `Agent`（保留英文） | `Agent`（保留英文） | `Agent`（保留英文） | `Agent`（保留英文） | `Agent`（保留英文） | `Agent`（保留英文） | `Agent`（保留英文） | `Agent`（保留英文） | `Agent`（保留英文） | `Agent`（保留英文） | `Agent`（保留英文） | zh-CN: 智能体；zh-CN: 代理（仅当英文含 Agent）；zh-TW: 智能體；zh-TW: 代理（仅当英文含 Agent）；zh-Hant-x-lzh: 智能體；zh-Hant-x-lzh: 代理（仅当英文含 Agent）；zh-Hans-x-lzh: 智能体；zh-Hans-x-lzh: 代理（仅当英文含 Agent） |
| **Agent-Net** | `Agent-Net`（保留英文） | `Agent-Net`（保留英文） | `Agent-Net`（保留英文） | `Agent-Net`（保留英文） | `Agent-Net`（保留英文） | `Agent-Net`（保留英文） | `Agent-Net`（保留英文） | `Agent-Net`（保留英文） | `Agent-Net`（保留英文） | `Agent-Net`（保留英文） | `Agent-Net`（保留英文） | `Agent-Net`（保留英文） | `Agent-Net`（保留英文） | — |
| **Agent Notch** | 任务胶囊 | 任務膠囊 | `Agent Notch`（保留英文） | `Agent Notch`（保留英文） | `Agent Notch`（保留英文） | `Agent Notch`（保留英文） | `Agent Notch`（保留英文） | `Agent Notch`（保留英文） | `Agent Notch`（保留英文） | 任務膠囊 | 任务胶囊 | `Agent Notch`（保留英文） | Notch Agent | — |
| **Agent session** | Agent 会话 | Agent 會話 | Agent セッション | Agent 세션 | session Agent | Sesión de Agent | Agent-Sitzung | Sessão do Agent | Sessão do Agent | Agent 會話 | Agent 会话 | Sesi Agent | Sessione Agent | zh-CN: 任务（仅当英文含 agent session）；zh-TW: 任務（仅当英文含 agent session）；zh-Hant-x-lzh: 差事（仅当英文含 agent session）；zh-Hans-x-lzh: 差事（仅当英文含 agent session）；ja: タスク（仅当英文含 agent session）；ko: 작업（仅当英文含 agent session）；es: Tarea（仅当英文含 agent session）；es: tarea（仅当英文含 agent session）；fr: Tâche（仅当英文含 agent session）；fr: tâche（仅当英文含 agent session）；de: Aufgabe（仅当英文含 agent session）；pt-PT: Tarefa（仅当英文含 agent session）；pt-PT: tarefa（仅当英文含 agent session）；pt-BR: Tarefa（仅当英文含 agent session）；pt-BR: tarefa（仅当英文含 agent session）；id: Tugas（仅当英文含 agent session）；id: tugas（仅当英文含 agent session） |
| **Anthropic Messages** | `Anthropic Messages`（保留英文） | `Anthropic Messages`（保留英文） | `Anthropic Messages`（保留英文） | `Anthropic Messages`（保留英文） | `Anthropic Messages`（保留英文） | `Anthropic Messages`（保留英文） | `Anthropic Messages`（保留英文） | `Anthropic Messages`（保留英文） | `Anthropic Messages`（保留英文） | `Anthropic Messages`（保留英文） | `Anthropic Messages`（保留英文） | `Anthropic Messages`（保留英文） | Messaggi Anthropic | — |
| **Archive** | 归档 | 歸檔 | アーカイブ | 보관 | Archiver | Archivar | Archivieren | Arquivar | Arquivar | 封存 | 封存 | Arsipkan | Archivia | zh-TW: 封存 |
| **Author** | 作者 | 作者 | 作成者 | 작성자 | auteur | Autor | Autor | Autor | Autor | 作者 | 作者 | Penulis | Autore | zh-CN: 提交者（仅当英文含 Author）；zh-CN: 提出者（仅当英文含 Author）；zh-TW: 提交者（仅当英文含 Author）；zh-TW: 提出者（仅当英文含 Author） |
| **Auto-added** | 自动添加 | 自動新增 | 自動追加 | 자동 추가 | Ajouté automatiquement | Añadido automáticamente | Automatisch hinzugefügt | Adicionado automaticamente | Adicionado automaticamente | 自動新增 | 自动添加 | Ditambahkan otomatis | Aggiunto automaticamente | — |
| **Auto-connect** | 自动连接 | 自動連線 | 自動接続 | 자동 연결 | Connexion automatique | Conexión automática | Automatisch verbinden | Ligação automática | Conexão automática | 自動連線 | 自动连接 | Sambungkan otomatis | Connessione automatica | — |
| **Auto-learning** | 自动学习 | 自動學習 | 自動学習 | 자동 학습 | Apprentissage automatique | Aprendizaje automático | Automatisches Lernen | Aprendizagem automática | Aprendizado automático | 自動學習 | 自动学习 | Pembelajaran otomatis | Apprendimento automatico | — |
| **Automation** | 自动化 | 自動化 | 自動化 | 자동화 | automatisation | Automatización | Automatisierung | Automatização | Automação | 自運 | 自运 | Otomasi | automazione | ja: オートメーション；ko: 오토메이션 |
| **Balance** | 余额 | 餘額 | 残高 | 잔액 | solde | Saldo | Guthaben | Saldo | Saldo | 餘資 | 余资 | Saldo | Saldo | zh-CN: 额度（仅当英文含 Balance）；zh-TW: 額度（仅当英文含 Balance） |
| **Discover Buddies** | 发现伙伴 | 發現夥伴 | 仲間を探す | 동반자 찾기 | Découvrir des amis | Descubrir amigos | Freunde entdecken | Descobrir amigos | Descobrir amigos | 訪同伴 | 访同伴 | Temukan Rekan | Scopri amici | — |
| **Chat** | 对话 | 對話 | チャット | 채팅 | conversation | Conversación | `Chat`（保留英文） | Conversa | Conversa | 言談 | 言谈 | Obrolan | `Chat`（保留英文） | zh-CN: 聊天；zh-TW: 聊天；zh-Hant-x-lzh: 聊天；zh-Hans-x-lzh: 聊天 |
| **Cindy Codex home** | `Cindy Codex home`（保留英文） | `Cindy Codex home`（保留英文） | `Cindy Codex home`（保留英文） | `Cindy Codex home`（保留英文） | `Cindy Codex home`（保留英文） | `Cindy Codex home`（保留英文） | `Cindy Codex home`（保留英文） | `Cindy Codex home`（保留英文） | `Cindy Codex home`（保留英文） | `Cindy Codex home`（保留英文） | `Cindy Codex home`（保留英文） | `Cindy Codex home`（保留英文） | Pagina iniziale di Cindy Codex | — |
| **Cindy Friend** | `Cindy Friend`（保留英文） | `Cindy Friend`（保留英文） | `Cindy Friend`（保留英文） | `Cindy Friend`（保留英文） | `Cindy Friend`（保留英文） | `Cindy Friend`（保留英文） | `Cindy Friend`（保留英文） | `Cindy Friend`（保留英文） | `Cindy Friend`（保留英文） | `Cindy Friend`（保留英文） | `Cindy Friend`（保留英文） | `Cindy Friend`（保留英文） | `Cindy Friend`（保留英文） | — |
| **Cindy Make** | `Cindy Make`（保留英文） | `Cindy Make`（保留英文） | `Cindy Make`（保留英文） | `Cindy Make`（保留英文） | `Cindy Make`（保留英文） | `Cindy Make`（保留英文） | `Cindy Make`（保留英文） | `Cindy Make`（保留英文） | `Cindy Make`（保留英文） | `Cindy Make`（保留英文） | `Cindy Make`（保留英文） | `Cindy Make`（保留英文） | `Cindy Make`（保留英文） | — |
| **Collaboration** | 协同 | 協同 | 協同 | 협업 | collaboration | Colaboración | Zusammenarbeit | Colaboração | Colaboração | 協同 | 协同 | Kolaborasi | Collaborazione | zh-CN: 协作（仅当英文含 Collaboration）；zh-TW: 協作（仅当英文含 Collaboration） |
| **Collapse** | 收起 | 收起 | 折りたたむ | 접기 | Réduire | Contraer | Einklappen | Recolher | Recolher | 收 | 收 | Ciutkan | Comprimi | zh-CN: 折叠（仅当英文含 Collapse）；zh-TW: 折疊（仅当英文含 Collapse） |
| **Credits** | 点数 | 點數 | クレジット | 크레딧 | crédits | Créditos | `Credits`（保留英文） | Créditos | Créditos | 籌 | 筹 | Kredit | Crediti | zh-CN: 额度（仅当英文含 Credit）；zh-TW: 額度（仅当英文含 Credit） |
| **Device Link** | `Device Link`（保留英文） | `Device Link`（保留英文） | `Device Link`（保留英文） | `Device Link`（保留英文） | `Device Link`（保留英文） | `Device Link`（保留英文） | `Device Link`（保留英文） | `Device Link`（保留英文） | `Device Link`（保留英文） | `Device Link`（保留英文） | `Device Link`（保留英文） | `Device Link`（保留英文） | Collegamento del dispositivo | — |
| **Directory** | 目录 | 目錄 | ディレクトリ | 디렉터리 | répertoire | Directorio | Verzeichnis | Diretório | Diretório | 目錄 | 目录 | Direktori | Cartella | — |
| **Dismiss** | 关闭 | 關閉 | 閉じる | 닫기 | Fermer | Cerrar | Schließen | Fechar | Fechar | 闔 | 阖 | Tutup | Chiudi | zh-CN: 忽略（仅当英文含 Dismiss）；zh-CN: 知道了（仅当英文含 Dismiss）；zh-TW: 忽略（仅当英文含 Dismiss）；zh-TW: 知道了（仅当英文含 Dismiss） |
| **Effort** | 推理强度 | 推理強度 | 推論強度 | 추론 강도 | effort de raisonnement | Intensidad de razonamiento | Denkintensität | Esforço de raciocínio | Esforço de raciocínio | 思之深淺 | 思之深浅 | Tingkat penalaran | Impegno | zh-CN: 思考强度；zh-CN: 思考深度；zh-CN: 推理深度；zh-CN: 努力程度；zh-CN: 推理力度；zh-CN: effort（仅当英文含 effort）；zh-CN: Effort（仅当英文含 Effort）；zh-TW: 思考強度；zh-TW: 思考深度；zh-TW: 推理深度；zh-TW: 努力程度；zh-TW: 推理力度；ja: 推論レベル；ja: 推論の強度 |
| **Organization app** | 组织自建应用 | 組織自建應用程式 | 組織のカスタムアプリ | 조직 자체 앱 | Application de l’organisation | Aplicación de la organización | Organisations-App | Aplicação da organização | Aplicativo da organização | 組織自建應用 | 组织自建应用 | Aplikasi organisasi | App dell'organizzazione | — |
| **Store app** | 商店应用 | 商店應用程式 | ストアアプリ | 스토어 앱 | Application de la boutique | Aplicación de la tienda | Store-App | Aplicação da loja | Aplicativo da loja | 商店應用 | 商店应用 | Aplikasi toko | App dello store | — |
| **MR** | `MR`（保留英文） | `MR`（保留英文） | `MR`（保留英文） | `MR`（保留英文） | `MR`（保留英文） | `MR`（保留英文） | `MR`（保留英文） | `MR`（保留英文） | `MR`（保留英文） | `MR`（保留英文） | `MR`（保留英文） | `MR`（保留英文） | `MR`（保留英文） | — |
| **Interactive view** | 交互视图 | 互動視圖 | インタラクティブビュー | 대화형 보기 | Vue interactive | Vista interactiva | Interaktive Ansicht | Vista interativa | Visualização interativa | 互動視圖 | 交互视图 | Tampilan interaktif | Vista interattiva | — |
| **Subtle reminders** | 轻提醒 | 輕提醒 | 控えめな通知 | 은은한 알림 | Alertes discrètes | Avisos discretos | Dezente Hinweise | Avisos discretos | Avisos discretos | 輕提醒 | 轻提醒 | Pengingat halus | Promemoria discreti | — |
| **Issue** | `Issue`（保留英文） | `Issue`（保留英文） | `Issue`（保留英文） | 이슈 | issue | Incidencia | `Issue`（保留英文） | `Issue`（保留英文） | `Issue`（保留英文） | `Issue`（保留英文） | `Issue`（保留英文） | `Issue`（保留英文） | issue | zh-CN: 工单；zh-CN: 议题；zh-TW: 工單；zh-TW: 議題；zh-Hant-x-lzh: 工單；zh-Hant-x-lzh: 議題；zh-Hans-x-lzh: 工单；zh-Hans-x-lzh: 议题；ja: 課題（仅当英文含 Issue） |
| **Lark** | `Lark`（保留英文） | `Lark`（保留英文） | `Lark`（保留英文） | `Lark`（保留英文） | `Lark`（保留英文） | `Lark`（保留英文） | `Lark`（保留英文） | `Lark`（保留英文） | `Lark`（保留英文） | `Lark`（保留英文） | `Lark`（保留英文） | `Lark`（保留英文） | `Lark`（保留英文） | — |
| **Erika** | `Erika`（保留英文） | `Erika`（保留英文） | `Erika`（保留英文） | `Erika`（保留英文） | `Erika`（保留英文） | `Erika`（保留英文） | `Erika`（保留英文） | `Erika`（保留英文） | `Erika`（保留英文） | `Erika`（保留英文） | `Erika`（保留英文） | `Erika`（保留英文） | `Erika`（保留英文） | — |
| **Message** | 消息 | 訊息 | メッセージ | 메시지 | message | Mensaje | Nachricht | Mensagem | Mensagem | 訊 | 讯 | Pesan | Messaggio | zh-CN: 条对话（仅当英文含 Message）；zh-TW: 條對話（仅当英文含 Message） |
| **Rerank** | 重排 | 重排 | リランキング | 재순위화 | Reclassement | Reordenación | Neusortierung | Reordenação | Reordenação | 重排 | 重排 | `Rerank`（保留英文） | Riordinamento | — |
| **Working computer** | 工作电脑 | 工作電腦 | 作業用パソコン | 작업 컴퓨터 | Ordinateur de travail | Ordenador de trabajo | Arbeitscomputer | Computador de trabalho | Computador de trabalho | 工作電腦 | 工作电脑 | Komputer kerja | Computer di lavoro | — |
| **Chat Completions** | `Chat Completions`（保留英文） | `Chat Completions`（保留英文） | `Chat Completions`（保留英文） | `Chat Completions`（保留英文） | `Chat Completions`（保留英文） | `Chat Completions`（保留英文） | `Chat Completions`（保留英文） | `Chat Completions`（保留英文） | `Chat Completions`（保留英文） | `Chat Completions`（保留英文） | `Chat Completions`（保留英文） | `Chat Completions`（保留英文） | Completamenti chat | — |
| **Responses** | `Responses`（保留英文） | `Responses`（保留英文） | `Responses`（保留英文） | `Responses`（保留英文） | `Responses`（保留英文） | `Responses`（保留英文） | `Responses`（保留英文） | `Responses`（保留英文） | `Responses`（保留英文） | `Responses`（保留英文） | `Responses`（保留英文） | `Responses`（保留英文） | `Responses`（保留英文） | — |
| **OpenClaw** | `OpenClaw`（保留英文） | `OpenClaw`（保留英文） | `OpenClaw`（保留英文） | `OpenClaw`（保留英文） | `OpenClaw`（保留英文） | `OpenClaw`（保留英文） | `OpenClaw`（保留英文） | `OpenClaw`（保留英文） | `OpenClaw`（保留英文） | `OpenClaw`（保留英文） | `OpenClaw`（保留英文） | `OpenClaw`（保留英文） | `OpenClaw`（保留英文） | — |
| **Plugin** | 插件 | 插件 | プラグイン | 플러그인 | plugin | Complemento | `Plugin`（保留英文） | plugin | plugin | 法器 | 法器 | `Plugin`（保留英文） | plugin | zh-CN: Plugin；zh-CN: plugin；zh-TW: Plugin；zh-TW: plugin；zh-TW: 外掛；zh-Hant-x-lzh: 外掛；zh-Hans-x-lzh: 插件 |
| **Plugin view** | 插件交互视图 | 插件互動視圖 | プラグインビュー | 플러그인 보기 | Vue de plugin | Vista de complemento | Plugin-Ansicht | Vista de plugin | Visualização de plugin | 法器互動視圖 | 法器交互视图 | Tampilan plugin | Vista del plugin | — |
| **Privacy Policy** | 隐私政策 | 隱私政策 | プライバシーポリシー | 개인정보 처리방침 | Politique de confidentialité | Política de privacidad | Datenschutzerklärung | Política de Privacidade | Política de Privacidade | 隱私政策 | 隐私政策 | Kebijakan Privasi | Informativa sulla privacy | zh-TW: 隱私協議（仅当英文含 Privacy Policy）；zh-CN: 隐私协议（仅当英文含 Privacy Policy） |
| **Project** | 项目 | 專案 | プロジェクト | 프로젝트 | projet | Proyecto | Projekt | Projeto | Projeto | 案 | 案 | Proyek | Progetto | zh-CN: Project；zh-TW: Project |
| **Provider** | 供应商 | 供應商 | プロバイダー | 제공자 | fournisseur | Proveedor | Anbieter | Fornecedor | Provedor | 供方 | 供方 | Penyedia | fornitore | zh-CN: 提供方；zh-CN: 提供商；zh-TW: 提供方；zh-TW: 提供商；ja: 提供元（仅当英文含 Provider）；ja: 事業者（仅当英文含 Provider）；ko: 공급자；ko: 제공업체 |
| **Provider transaction ID** | 渠道交易号 | 渠道交易號 | 決済取引ID | 결제 거래 ID | Identifiant de transaction du prestataire | ID de transacción del proveedor | Transaktions-ID des Zahlungsanbieters | ID de transação do prestador | ID da transação do provedor | 渠道交易號 | 渠道交易号 | ID transaksi penyedia | ID transazione del fornitore | — |
| **Proxy** | `Proxy`（保留英文） | `Proxy`（保留英文） | プロキシ | 프록시 | proxy | proxy | `Proxy`（保留英文） | proxy | proxy | `Proxy`（保留英文） | `Proxy`（保留英文） | `Proxy`（保留英文） | `Proxy`（保留英文） | zh-CN: 代理（仅当英文含 Proxy）；zh-TW: 代理（仅当英文含 Proxy）；zh-Hant-x-lzh: 代理（仅当英文含 Proxy）；zh-Hans-x-lzh: 代理（仅当英文含 Proxy） |
| **Quota** | 配额 | 配額 | クォータ | 할당량 | quota | Cuota | Kontingent | `Quota`（保留英文） | Cota | 限額 | 限额 | Kuota | quota | ja: 残量；zh-CN: 额度（仅当英文含 Quota）；zh-TW: 額度（仅当英文含 Quota） |
| **Qwen** | 千问 | 千問 | `Qwen`（保留英文） | `Qwen`（保留英文） | `Qwen`（保留英文） | `Qwen`（保留英文） | `Qwen`（保留英文） | `Qwen`（保留英文） | `Qwen`（保留英文） | 千問 | 千问 | `Qwen`（保留英文） | `Qwen`（保留英文） | — |
| **CN** | `CN`（保留英文） | `CN`（保留英文） | `CN`（保留英文） | `CN`（保留英文） | `CN`（保留英文） | `CN`（保留英文） | `CN`（保留英文） | `CN`（保留英文） | `CN`（保留英文） | `CN`（保留英文） | `CN`（保留英文） | `CN`（保留英文） | `CN`（保留英文） | zh-CN: 中国版（仅当英文含 CN）；zh-CN: 国内版（仅当英文含 CN）；ja: 中国版（仅当英文含 CN）；ko: 중국판（仅当英文含 CN） |
| **Dev** | `Dev`（保留英文） | `Dev`（保留英文） | `Dev`（保留英文） | `Dev`（保留英文） | `Dev`（保留英文） | `Dev`（保留英文） | `Dev`（保留英文） | `Dev`（保留英文） | `Dev`（保留英文） | `Dev`（保留英文） | `Dev`（保留英文） | `Dev`（保留英文） | Sviluppo | zh-CN: 开发版（仅当英文含 Dev）；ja: 開発版（仅当英文含 Dev）；ko: 개발판（仅当英文含 Dev） |
| **Request Refund** | 申请退款 | 申請退款 | 返金を申請 | 환불 신청 | Demander un remboursement | Solicitar reembolso | Rückerstattung anfordern | Pedir reembolso | Solicitar reembolso | 請退款 | 请退款 | Ajukan pengembalian dana | Richiedi un rimborso | — |
| **Running** | 运行中 | 執行中 | 実行中 | 실행 중 | en cours d'exécution | En ejecución | Wird ausgeführt | Em execução | Em execução | 方行 | 方行 | Berjalan | In esecuzione | zh-CN: 执行中（仅当英文含 Running）；zh-CN: 进行中（仅当英文含 Running）；zh-TW: 進行中（仅当英文含 Running） |
| **Session** | 任务 | 任務 | タスク | 작업 | tâche | Tarea | Aufgabe | Tarefa | Tarefa | 差事 | 差事 | Tugas | sessione | en: task；en: Task；zh-CN: 会话；zh-TW: 會話；zh-Hant-x-lzh: 會話；zh-Hans-x-lzh: 会话；ja: セッション；ko: 세션；de: Sitzung；de: Sitzungen；fr: session（仅当英文含 session）；fr: Session（仅当英文含 session）；es: Sesión（仅当英文含 session）；es: sesión（仅当英文含 session）；es: Sesiones（仅当英文含 session）；es: sesiones（仅当英文含 session）；pt-PT: Sessão（仅当英文含 session）；pt-PT: sessão（仅当英文含 session）；pt-PT: Sessões（仅当英文含 session）；pt-PT: sessões（仅当英文含 session）；pt-BR: Sessão（仅当英文含 session）；pt-BR: sessão（仅当英文含 session）；pt-BR: Sessões（仅当英文含 session）；pt-BR: sessões（仅当英文含 session）；id: Sesi（仅当英文含 session）；id: sesi（仅当英文含 session）；id: sesinya（仅当英文含 session）；id: sesimu（仅当英文含 session）；id: Sesimu（仅当英文含 session） |
| **Sign-in** | 登录 | 登入 | ログイン | 로그인 | Connexion | Inicio de sesión | Anmeldung | Início de sessão | Login | 登入 | 登录 | Masuk | Accesso | en: Log in；en: log in；en: Log out；en: log out；zh-CN: 登出 |
| **Skill** | 技能 | 技能 | スキル | 스킬 | skill | Habilidad | `Skill`（保留英文） | `Skill`（保留英文） | `Skill`（保留英文） | 技藝 | 技艺 | `Skill`（保留英文） | skill | ja: 技能；ko: 기술；fr: compétence（仅当英文含 skill）；fr: compétences（仅当英文含 skill）；pt-BR: habilidade（仅当英文含 skill）；pt-BR: habilidades（仅当英文含 skill）；pt-PT: habilidade（仅当英文含 skill）；pt-PT: habilidades（仅当英文含 skill） |
| **SkillHub** | `SkillHub`（保留英文） | `SkillHub`（保留英文） | `SkillHub`（保留英文） | `SkillHub`（保留英文） | `SkillHub`（保留英文） | `SkillHub`（保留英文） | `SkillHub`（保留英文） | `SkillHub`（保留英文） | `SkillHub`（保留英文） | `SkillHub`（保留英文） | `SkillHub`（保留英文） | `SkillHub`（保留英文） | `SkillHub`（保留英文） | ja: スキルハブ；ko: 스킬 허브 |
| **Smart model** | 智能模型 | 智慧模型 | スマートモデル | 스마트 모델 | Modèle intelligent | Modelo inteligente | Smartes Modell | Modelo inteligente | Modelo inteligente | 智慧模型 | 智能模型 | Model cerdas | Modello intelligente | zh-CN: 自定义路由；zh-TW: 自訂路由 |
| **Smart provider** | 智能供应商 | 智慧供應商 | スマートプロバイダー | 스마트 제공자 | Fournisseur intelligent | Proveedor inteligente | Smarter Anbieter | Fornecedor inteligente | Provedor inteligente | 智慧供方 | 智能供方 | Penyedia cerdas | Fornitore intelligente | zh-CN: 合并的供应商；zh-TW: 合併的供應商 |
| **Subagent** | `Subagent`（保留英文） | `Subagent`（保留英文） | サブエージェント | 하위 에이전트 | sous-Agent | `Subagent`（保留英文） | `Subagent`（保留英文） | `Subagent`（保留英文） | `Subagent`（保留英文） | `Subagent`（保留英文） | `Subagent`（保留英文） | `Subagent`（保留英文） | `Subagent`（保留英文） | zh-CN: 代理（仅当英文含 Subagent）；zh-TW: 代理（仅当英文含 Subagent）；zh-Hant-x-lzh: 代理（仅当英文含 Subagent）；zh-Hans-x-lzh: 代理（仅当英文含 Subagent） |
| **Task** | 任务 | 任務 | タスク | 작업 | tâche | Tarea | Aufgabe | Tarefa | Tarefa | 差事 | 差事 | Tugas | attività | — |
| **Buddy** | 伙伴 | 夥伴 | 仲間 | 동반자 | Ami | Amigo | Freund | Amigo | Amigo | 同伴 | 同伴 | Rekan | amico | en: teammate；en: teammates；en: Teammate；en: Teammates；en: companion；en: companions；en: Companion；en: Companions；ja: チームメイト；ja: パートナー；ja: バディ；ja: コンパニオン；ko: 동료；ko: 파트너；ko: 버디；ko: 컴패니언；ko: 팀원；es: compañero；es: compañera；es: compañeros；es: compañeras；es: Compañero；es: Compañera；es: Compañeros；es: Compañeras；es: amigo de equipo；es: amigos de equipo；es: Amigo de equipo；es: Amigos de equipo；es: Buddy；es: buddy；es: Buddies；es: buddies；fr: coéquipier；fr: coéquipière；fr: coéquipiers；fr: coéquipières；fr: Coéquipier；fr: Coéquipière；fr: Coéquipiers；fr: Coéquipières；fr: compagnon；fr: compagnons；fr: Compagnon；fr: Compagnons；fr: Buddy；fr: buddy；fr: Buddies；fr: buddies；de: Teammitglied；de: Teammitglieds；de: Teammitglieder；de: Teammitgliedern；de: Buddy；de: buddy；de: Buddies；de: buddies；de: Buddys；de: buddys；pt-PT: colega；pt-PT: colegas；pt-PT: Colega；pt-PT: Colegas；pt-PT: parceiro；pt-PT: parceiros；pt-PT: Parceiro；pt-PT: Parceiros；pt-PT: companheiro；pt-PT: companheiros；pt-PT: Companheiro；pt-PT: Companheiros；pt-PT: Buddy；pt-PT: buddy；pt-PT: Buddies；pt-PT: buddies；pt-BR: colega；pt-BR: colegas；pt-BR: Colega；pt-BR: Colegas；pt-BR: parceiro；pt-BR: parceiros；pt-BR: Parceiro；pt-BR: Parceiros；pt-BR: companheiro；pt-BR: companheiros；pt-BR: Companheiro；pt-BR: Companheiros；pt-BR: Buddy；pt-BR: buddy；pt-BR: Buddies；pt-BR: buddies；zh-Hant-x-lzh: 同僚；zh-Hant-x-lzh: 夥伴；zh-Hant-x-lzh: 伙伴；zh-Hans-x-lzh: 同僚；zh-Hans-x-lzh: 伙伴；zh-Hans-x-lzh: 夥伴；id: Buddy；id: buddy；id: Buddies；id: buddies |
| **Token Plan** | `Token Plan`（保留英文） | `Token Plan`（保留英文） | `Token Plan`（保留英文） | `Token Plan`（保留英文） | `Token Plan`（保留英文） | `Token Plan`（保留英文） | `Token Plan`（保留英文） | `Token Plan`（保留英文） | `Token Plan`（保留英文） | `Token Plan`（保留英文） | `Token Plan`（保留英文） | `Token Plan`（保留英文） | `Token Plan`（保留英文） | — |
| **Turn** | 轮 | 輪 | ターン | 턴 | tour | Turno | Runde | Turno | Turno | 輪 | 轮 | Giliran | Turno | — |
| **Ultrafast** | 超快 | 超快 | 超高速 | 초고속 | Ultra-rapide | Ultra rápido | Ultraschnell | Ultra rápido | Ultra rápido | 超快 | 超快 | Sangat cepat | Ultraveloce | — |
| **Usage** | 用量 | 用量 | 使用量 | 사용량 | consommation | Uso | Nutzung | Utilização | Uso | 耗用 | 耗用 | Penggunaan | Utilizzo | zh-CN: 使用情况；zh-CN: 使用表现；zh-TW: 使用情況；zh-TW: 使用表現；ja: 使用状況；ja: 利用状況；ko: 사용 현황 |
| **User** | 用户 | 使用者 | ユーザー | 사용자 | utilisateur | usuario | Benutzer | utilizador | usuário | 使用者 | 用户 | pengguna | utente | zh-CN: 主人；zh-CN: 主仆；zh-CN: 仆人；zh-TW: 主人；zh-TW: 主僕；zh-TW: 僕人；zh-Hans-x-lzh: 主人；zh-Hans-x-lzh: 主仆；zh-Hans-x-lzh: 仆人；zh-Hant-x-lzh: 主人；zh-Hant-x-lzh: 主僕；zh-Hant-x-lzh: 僕人；ja: ご主人；ja: 主様；ko: 주인；de: Nutzer；de: Nutzers；de: Nutzern |
| **Worker** | `Worker`（保留英文） | `Worker`（保留英文） | `Worker`（保留英文） | `Worker`（保留英文） | `Worker`（保留英文） | `Worker`（保留英文） | `Worker`（保留英文） | `Worker`（保留英文） | `Worker`（保留英文） | `Worker`（保留英文） | `Worker`（保留英文） | `Worker`（保留英文） | `Worker`（保留英文） | — |
| **Working directory** | 工作目录 | 工作目錄 | 作業ディレクトリ | 작업 디렉터리 | répertoire de travail | Directorio de trabajo | Arbeitsverzeichnis | Diretório de trabalho | Diretório de trabalho | 工作目錄 | 工作目录 | Direktori kerja | Directory di lavoro | zh-CN: 任务空间；zh-CN: 工作空间；zh-TW: 任務空間；zh-TW: 工作空間 |
| **Worktree** | worktree | worktree | worktree | worktree | worktree | worktree | `Worktree`（保留英文） | `Worktree`（保留英文） | `Worktree`（保留英文） | worktree | worktree | worktree | Albero di lavoro | zh-CN: 工作树（仅当英文含 Worktree）；zh-CN: 工作区（仅当英文含 Worktree）；zh-TW: 工作樹（仅当英文含 Worktree）；zh-TW: 工作區（仅当英文含 Worktree）；zh-Hant-x-lzh: 工作樹（仅当英文含 Worktree）；zh-Hans-x-lzh: 工作树（仅当英文含 Worktree） |

### 分场合译法

同一个词在不同语境下有不同说法。下面这些是**允许的**，按场合选，不会被门禁拦截。

| 英文 | 语言 | 译法 | 什么场合 |
| --- | --- | --- | --- |
| **Active** | fr | actif | 默认 |
| Active | fr | Actif | 标题或状态标签使用大写首字母。 |
| Active | fr | active | 阴性名词使用 active / actives，阳性复数 actifs 已包含标准词干。 |
| **Active** | de | Aktiv | 默认 |
| Active | de | aktiv | 句中形容词使用小写，并按性、数、格变为 aktive / aktiven 等。 |
| **Active** | zh-CN | 活跃 | 默认 |
| Active | zh-CN | 生效中 | 计费语境（"no active subscription"→没有生效中的订阅），指订阅状态而非活跃度 |
| **Active** | zh-TW | 活躍 | 默认 |
| Active | zh-TW | 生效中 | 計費語境（"no active subscription"→沒有生效中的訂閱），指訂閱狀態而非活躍度 |
| **Active** | es | Activo | 默认 |
| Active | es | activo | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Active** | pt-PT | Ativo | 默认 |
| Active | pt-PT | ativo | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Active | pt-PT | Ativa | 阴性名词（如 tarefa）作标题或状态标签时使用 Ativa / Ativas。 |
| Active | pt-PT | ativa | 阴性名词（如 tarefa）在句中使用 ativa / ativas；阳性仍用 ativo。 |
| **Active** | pt-BR | Ativo | 默认 |
| Active | pt-BR | ativo | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Active | pt-BR | Ativa | 阴性名词（如 tarefa）作标题或状态标签时使用 Ativa / Ativas。 |
| Active | pt-BR | ativa | 阴性名词（如 tarefa）在句中使用 ativa / ativas；阳性仍用 ativo。 |
| Active | pt-BR | Ativos | 阳性复数 |
| Active | pt-BR | Ativas | 阴性复数 |
| **Active** | id | Aktif | 默认 |
| Active | id | aktif | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Active** | it | Attivo | 默认 |
| Active | it | attivo | 意语按性数变形，同一裁决下的屈折形。 |
| Active | it | attiva | 意语按性数变形，同一裁决下的屈折形。 |
| Active | it | attivi | 意语按性数变形，同一裁决下的屈折形。 |
| Active | it | attive | 意语按性数变形，同一裁决下的屈折形。 |
| **Agent Notch** | it | Notch Agent | 默认 |
| Agent Notch | it | notch agent | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| Agent Notch | it | Agent Notch | 标题里保留 Agent 首字母大写。 |
| **Agent session** | es | Sesión de Agent | 默认 |
| Agent session | es | sesión de Agent | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Agent session | es | sesiones de Agent | Agent 运行时会话的复数。 |
| Agent session | es | sesiones Agent | Agent 作后置修饰语的复数运行时会话。 |
| Agent session | es | sesión Pi Agent | 指定 Pi Agent 引擎的运行时会话。 |
| **Agent session** | pt-PT | Sessão do Agent | 默认 |
| Agent session | pt-PT | sessão do Agent | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Agent session | pt-PT | sessões do Agent | Agent 运行时会话的复数。 |
| Agent session | pt-PT | sessões de Agent | 不带定冠词的 Agent 运行时会话复数。 |
| Agent session | pt-PT | sessão Pi Agent | 指定 Pi Agent 引擎的运行时会话。 |
| **Agent session** | pt-BR | Sessão do Agent | 默认 |
| Agent session | pt-BR | sessão do Agent | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Agent session | pt-BR | sessões do Agent | Agent 运行时会话的复数。 |
| Agent session | pt-BR | sessões de Agent | 不带定冠词的 Agent 运行时会话复数。 |
| Agent session | pt-BR | sessão Pi Agent | 指定 Pi Agent 引擎的运行时会话。 |
| **Agent session** | id | Sesi Agent | 默认 |
| Agent session | id | sesi agent | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| Agent session | id | sesi Agent | 句中位置：sentence case 只大写首词，Agent 作为专名保持大写。 |
| **Agent session** | it | Sessione Agent | 默认 |
| Agent session | it | sessione Agent | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| Agent session | it | sessioni Agent | 意语按性数变形，同一裁决下的屈折形。 |
| Agent session | it | Sessione Agent | 句首或标题。 |
| **Archive** | it | Archivia | 默认 |
| Archive | it | archivia | 意大利语归档动词在句中小写，包括不定式和分词。 |
| **Archive** | es | Archivar | 默认 |
| Archive | es | archivar | 动词小写。 |
| Archive | es | archivada | 已归档（阴性）。 |
| Archive | es | archivadas | 已归档复数。 |
| Archive | es | archivado | 已归档（阳性）。 |
| Archive | es | Archivada | 已归档句首。 |
| Archive | es | Archivadas | 已归档复数句首。 |
| Archive | es | Archivado | 已归档句首。 |
| **Archive** | fr | Archiver | 默认 |
| Archive | fr | archiver | 动词小写。 |
| Archive | fr | archivée | 已归档（阴性）。 |
| Archive | fr | archivées | 已归档复数。 |
| Archive | fr | archivé | 已归档（阳性）。 |
| Archive | fr | Archivée | 已归档句首。 |
| Archive | fr | Archivées | 已归档复数句首。 |
| Archive | fr | Archivé | 已归档句首。 |
| Archive | fr | archive | 名词/变位小写。 |
| **Archive** | de | Archivieren | 默认 |
| Archive | de | archivieren | 动词小写。 |
| Archive | de | archiviert | 过去分词。 |
| Archive | de | Archiviert | 已归档句首。 |
| Archive | de | archivierte | 定语形容词。 |
| Archive | de | Archivierte | 定语形容词句首。 |
| Archive | de | Archiv | 名词。 |
| **Archive** | pt-PT | Arquivar | 默认 |
| Archive | pt-PT | arquivar | 动词小写。 |
| Archive | pt-PT | arquivada | 已归档（阴性）。 |
| Archive | pt-PT | arquivadas | 已归档复数。 |
| Archive | pt-PT | arquivado | 已归档（阳性）。 |
| Archive | pt-PT | Arquivada | 已归档句首。 |
| Archive | pt-PT | Arquivadas | 已归档复数句首。 |
| Archive | pt-PT | Arquivado | 已归档句首。 |
| **Archive** | pt-BR | Arquivar | 默认 |
| Archive | pt-BR | arquivar | 动词小写。 |
| Archive | pt-BR | arquivada | 已归档（阴性）。 |
| Archive | pt-BR | arquivadas | 已归档复数。 |
| Archive | pt-BR | arquivado | 已归档（阳性）。 |
| Archive | pt-BR | Arquivada | 已归档句首。 |
| Archive | pt-BR | Arquivadas | 已归档复数句首。 |
| Archive | pt-BR | Arquivado | 已归档句首。 |
| **Archive** | id | Arsipkan | 默认 |
| Archive | id | arsipkan | 句中小写。 |
| Archive | id | diarsipkan | 被动式（已归档）。 |
| Archive | id | Diarsipkan | 已归档句首。 |
| Archive | id | arsip | 名词小写。 |
| Archive | id | Arsip | 名词句首。 |
| **Archive** | ko | 보관 | 默认 |
| Archive | ko | 보관 | 动词词干/已归档（보관됨/보관함）。 |
| **Archive** | ja | アーカイブ | 默认 |
| Archive | ja | アーカイブ | 片假名词干。 |
| **Archive** | zh-Hant-x-lzh | 封存 | 默认 |
| Archive | zh-Hant-x-lzh | 歸檔 | 部分条目沿用归档译法。 |
| **Archive** | zh-Hans-x-lzh | 封存 | 默认 |
| Archive | zh-Hans-x-lzh | 归档 | 部分条目沿用归档译法。 |
| **Author** | es | Autor | 默认 |
| Author | es | autor | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Author** | pt-PT | Autor | 默认 |
| Author | pt-PT | autor | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Author** | pt-BR | Autor | 默认 |
| Author | pt-BR | autor | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Author** | id | Penulis | 默认 |
| Author | id | penulis | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Author** | it | Autore | 默认 |
| Author | it | autore | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| Author | it | autori | 意语按性数变形，同一裁决下的屈折形。 |
| Author | it | autrice | 意语按性数变形，同一裁决下的屈折形。 |
| **Automation** | zh-CN | 自动化 | 默认 |
| Automation | zh-CN | 自动操作 | Computer Use 语境——「自动操作电脑 / 浏览器」，指代操控设备而非定时任务 |
| **Automation** | zh-TW | 自動化 | 默认 |
| Automation | zh-TW | 自動操作 | Computer Use 語境——「自動操作電腦 / 瀏覽器」，指代操控裝置而非定時任務 |
| **Automation** | es | Automatización | 默认 |
| Automation | es | automatización | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Automation** | pt-PT | Automatização | 默认 |
| Automation | pt-PT | automatização | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Automation** | pt-BR | Automação | 默认 |
| Automation | pt-BR | automação | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Balance** | es | Saldo | 默认 |
| Balance | es | saldo | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Balance** | it | Saldo | 默认 |
| Balance | it | saldo | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| Balance | it | saldi | 意语按性数变形，同一裁决下的屈折形。 |
| **Chat** | es | Conversación | 默认 |
| Chat | es | conversación | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Chat | es | chat | 指聊天过程、聊天模型或聊天界面时保留西语常用词 chat；不用于产品任务。 |
| **Chat** | pt-PT | Conversa | 默认 |
| Chat | pt-PT | conversa | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Chat** | pt-BR | Conversa | 默认 |
| Chat | pt-BR | conversa | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Chat** | id | Obrolan | 默认 |
| Chat | id | obrolan | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Chat** | it | Chat | 默认 |
| Chat | it | chat | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| Chat | it | conversazione | 叙述句里指代聊天内容时用 conversazione。 |
| Chat | it | conversazioni | 意语按性数变形，同一裁决下的屈折形。 |
| **Collaboration** | es | Colaboración | 默认 |
| Collaboration | es | colaboración | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Collaboration** | pt-PT | Colaboração | 默认 |
| Collaboration | pt-PT | colaboração | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Collaboration** | pt-BR | Colaboração | 默认 |
| Collaboration | pt-BR | colaboração | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Collaboration** | id | Kolaborasi | 默认 |
| Collaboration | id | kolaborasi | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Collaboration** | it | Collaborazione | 默认 |
| Collaboration | it | collaborazione | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| Collaboration | it | collaborazioni | 意语按性数变形，同一裁决下的屈折形。 |
| **Collapse** | de | Einklappen | 默认 |
| Collapse | de | einklappen | 动词位于句中或按钮的补语中。 |
| **Credits** | zh-CN | 点数 | 默认 |
| Credits | zh-CN | credits | 指第三方服务自身的 credits（如 Codex / ChatGPT 订阅余量），保留其原生叫法 |
| Credits | zh-CN | 重置次数 | reset credits——指可用的配额重置次数，与计费点数无关 |
| **Credits** | zh-TW | 點數 | 默认 |
| Credits | zh-TW | credits | 指第三方服務自身的 credits（如 Codex / ChatGPT 訂閱餘量），保留其原生叫法 |
| Credits | zh-TW | 重置次數 | reset credits——指可用的配額重置次數，與計費點數無關 |
| **Credits** | ja | クレジット | 默认 |
| Credits | ja | credits | サードパーティ自身の credits（Codex / ChatGPT のサブスクリプション残量など）は原語のまま表記する |
| **Credits** | ko | 크레딧 | 默认 |
| Credits | ko | credits | 서드파티 자체의 credits(Codex / ChatGPT 구독 잔량 등)는 원래 이름 그대로 표기 |
| **Credits** | es | Créditos | 默认 |
| Credits | es | créditos | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Credits** | pt-PT | Créditos | 默认 |
| Credits | pt-PT | créditos | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Credits** | pt-BR | Créditos | 默认 |
| Credits | pt-BR | créditos | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Credits** | id | Kredit | 默认 |
| Credits | id | kredit | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Credits** | it | Crediti | 默认 |
| Credits | it | crediti | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| Credits | it | credito | 意语按性数变形，同一裁决下的屈折形。 |
| **Device Link** | it | Collegamento del dispositivo | 默认 |
| Device Link | it | Collegamento dispositivo | 设置页标题，不加冠词与 del。 |
| Device Link | it | collegamento dispositivo | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| Device Link | it | Device Link | 保留英文的产品名用法。 |
| **Directory** | es | Directorio | 默认 |
| Directory | es | directorio | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Directory** | pt-PT | Diretório | 默认 |
| Directory | pt-PT | diretório | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Directory** | pt-BR | Diretório | 默认 |
| Directory | pt-BR | diretório | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Directory** | id | Direktori | 默认 |
| Directory | id | direktori | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Directory** | it | Cartella | 默认 |
| Directory | it | cartella | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| Directory | it | cartelle | 意语按性数变形，同一裁决下的屈折形。 |
| Directory | it | directory | 技术语境（工作目录、安装目录）沿用 directory。 |
| **Effort** | es | Intensidad de razonamiento | 默认 |
| Effort | es | intensidad de razonamiento | 句中模型推理投入档位的名称。 |
| **Effort** | pt-PT | Esforço de raciocínio | 默认 |
| Effort | pt-PT | esforço de raciocínio | 句中模型推理投入档位的名称。 |
| **Effort** | pt-BR | Esforço de raciocínio | 默认 |
| Effort | pt-BR | esforço de raciocínio | 句中模型推理投入档位的名称。 |
| **Effort** | id | Tingkat penalaran | 默认 |
| Effort | id | tingkat penalaran | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Effort** | it | Impegno | 默认 |
| Effort | it | ragionamento | 指推理强度时界面用 livello di ragionamento。 |
| Effort | it | sforzo | 模型参数语境。 |
| Effort | it | impegno | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| **Issue** | es | Incidencia | 默认 |
| Issue | es | incidencia | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Issue** | pt-PT | Issue | 默认 |
| Issue | pt-PT | issue | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Issue | pt-PT | problema | 泛指问题或故障，不是 GitHub Issue 类型。 |
| Issue | pt-PT | Problema | 泛指问题的句首或状态标签，不是 GitHub Issue 类型。 |
| **Issue** | pt-BR | Issue | 默认 |
| Issue | pt-BR | issue | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Message** | es | Mensaje | 默认 |
| Message | es | mensaje | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Message** | pt-PT | Mensagem | 默认 |
| Message | pt-PT | mensagem | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Message** | pt-BR | Mensagem | 默认 |
| Message | pt-BR | mensagem | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Message** | id | Pesan | 默认 |
| Message | id | pesan | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Message** | it | Messaggio | 默认 |
| Message | it | messaggio | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| Message | it | messaggi | 意语按性数变形，同一裁决下的屈折形。 |
| **Responses** | it | Responses | 默认 |
| Responses | it | API Responses | 意语按语法插在 API 前后，词面随语序变化。 |
| Responses | it | API OpenAI Responses | 意语按语法插在 API 前后，词面随语序变化。 |
| Responses | it | OpenAI Responses | 意语按语法插在 API 前后，词面随语序变化。 |
| **Plugin** | es | Complemento | 默认 |
| Plugin | es | complemento | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Project** | es | Proyecto | 默认 |
| Project | es | proyecto | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Project** | pt-PT | Projeto | 默认 |
| Project | pt-PT | projeto | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Project** | pt-BR | Projeto | 默认 |
| Project | pt-BR | projeto | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Project** | id | Proyek | 默认 |
| Project | id | proyek | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Project** | it | Progetto | 默认 |
| Project | it | progetto | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| Project | it | progetti | 意语按性数变形，同一裁决下的屈折形。 |
| **Provider** | zh-CN | 供应商 | 默认 |
| Provider | zh-CN | 模型供应商 | 首次出现或需要消歧时用全称，如设置页标题 |
| **Provider** | zh-TW | 供應商 | 默认 |
| Provider | zh-TW | 模型供應商 | 首次出現或需要消歧時用全稱，如設定頁標題 |
| **Provider** | es | Proveedor | 默认 |
| Provider | es | proveedor | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Provider** | pt-PT | Fornecedor | 默认 |
| Provider | pt-PT | fornecedor | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Provider** | pt-BR | Provedor | 默认 |
| Provider | pt-BR | provedor | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Provider** | id | Penyedia | 默认 |
| Provider | id | penyedia | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Quota** | es | Cuota | 默认 |
| Quota | es | cuota | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Quota** | pt-PT | Quota | 默认 |
| Quota | pt-PT | quota | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Quota** | pt-BR | Cota | 默认 |
| Quota | pt-BR | cota | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Quota** | id | Kuota | 默认 |
| Quota | id | kuota | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Running** | fr | en cours d'exécution | 默认 |
| Running | fr | En cours d'exécution | 标题或状态标签使用大写首字母；句中仍使用小写首字母。 |
| **Running** | zh-CN | 运行中 | 默认 |
| Running | zh-CN | 正在运行 | 完整句子里作谓语时（"Agent 正在运行"），不是状态标签 |
| **Running** | zh-TW | 執行中 | 默认 |
| Running | zh-TW | 正在執行 | 完整句子裡作謂語時（"Agent 正在執行"），不是狀態標籤 |
| **Running** | es | En ejecución | 默认 |
| Running | es | en ejecución | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Running** | pt-PT | Em execução | 默认 |
| Running | pt-PT | em execução | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Running** | pt-BR | Em execução | 默认 |
| Running | pt-BR | em execução | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Running** | de | Wird ausgeführt | 默认 |
| Running | de | läuft | 单数主语的运行状态谓语。 |
| Running | de | Läuft | 运行状态标签或句首谓语。 |
| Running | de | laufend | 句中形容正在运行的任务或会话，允许相应屈折变化。 |
| Running | de | Laufend | 句首形容正在运行的任务或会话。 |
| Running | de | laufen | 复数主语的运行状态谓语。 |
| **Running** | id | Berjalan | 默认 |
| Running | id | berjalan | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Running** | it | In esecuzione | 默认 |
| Running | it | in esecuzione | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| Running | it | In corso | 状态标签用 In corso。 |
| Running | it | in corso | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| **Session** | it | sessione | 默认 |
| Session | it | sessioni | 意大利语复数。 |
| Session | it | Sessione | 意大利语单数用于句首或界面标签。 |
| Session | it | Sessioni | 意大利语复数用于句首或界面标签。 |
| **Session** | zh-CN | 任务 | 默认 |
| Session | zh-CN | 对话 | 指任务内人与 AI 交流的过程或其内容（对话区、对话正文、对话记录、继续对话） |
| **Session** | zh-TW | 任務 | 默认 |
| Session | zh-TW | 對話 | 指任務內人與 AI 交流的過程或其內容（對話區、對話正文、對話記錄、繼續對話） |
| **Session** | es | Tarea | 默认 |
| Session | es | tarea | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Session** | fr | tâche | 默认 |
| Session | fr | Tâche | 句首或标题使用大写首字母。 |
| **Session** | pt-PT | Tarefa | 默认 |
| Session | pt-PT | tarefa | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Session** | pt-BR | Tarefa | 默认 |
| Session | pt-BR | tarefa | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Session** | id | Tugas | 默认 |
| Session | id | tugas | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Sign-in** | it | Accesso | 默认 |
| Sign-in | it | accesso | 意大利语登录名词在句中小写。 |
| Sign-in | it | Accedi | 意大利语登录按钮或句首祈使式。 |
| Sign-in | it | accedi | 意大利语句中祈使式。 |
| Sign-in | it | accedere | 意大利语登录动词的不定式。 |
| **Sign-in** | en | Sign-in | 默认 |
| Sign-in | en | Sign in | 动词短语（句首/按钮）。 |
| Sign-in | en | sign in | 动词短语（句中）。 |
| Sign-in | en | signed in | 状态形容词。 |
| Sign-in | en | Sign out | 退出登录动词短语（句首/按钮）。 |
| Sign-in | en | sign out | 退出登录动词短语（句中）。 |
| Sign-in | en | signed out | 已退出登录状态。 |
| **Sign-in** | ja | ログイン | 默认 |
| Sign-in | ja | サインイン | 部分账号/OAuth 语境下使用。 |
| **Sign-in** | fr | Connexion | 默认 |
| Sign-in | fr | connexion | 句中使用小写首字母。 |
| Sign-in | fr | connecter | 动词形式（se connecter）。 |
| Sign-in | fr | connecté | 已登录状态（connecté / connectée）。 |
| **Sign-in** | es | Inicio de sesión | 默认 |
| Sign-in | es | inicio de sesión | 句中小写名词形式。 |
| Sign-in | es | iniciar sesión | 动词不定式。 |
| Sign-in | es | sesión iniciada | 已登录状态。 |
| **Sign-in** | pt-PT | Início de sessão | 默认 |
| Sign-in | pt-PT | início de sessão | 句中小写名词形式。 |
| Sign-in | pt-PT | iniciar sessão | 动词不定式。 |
| Sign-in | pt-PT | sessão iniciada | 已登录状态。 |
| **Sign-in** | pt-BR | Login | 默认 |
| Sign-in | pt-BR | login | 句中小写名词形式。 |
| Sign-in | pt-BR | Entrar | 动词按钮（句首大写）。 |
| Sign-in | pt-BR | entrar | 动词句中形式。 |
| **Sign-in** | id | Masuk | 默认 |
| Sign-in | id | masuk | 印尼语 sentence case：句中小写。 |
| Sign-in | id | login | 部分技术/OAuth 语境下使用。 |
| **Skill** | zh-CN | 技能 | 默认 |
| Skill | zh-CN | Skill | 技术语境下指代具体的 skill 文件 / 目录结构时，可保留英文 |
| **Skill** | zh-TW | 技能 | 默认 |
| Skill | zh-TW | Skill | 技術語境下指代具體的 skill 檔案 / 目錄結構時，可保留英文 |
| **Skill** | es | Habilidad | 默认 |
| Skill | es | habilidad | 句中使用小写首字母；复数 habilidades 使用同一词干。 |
| **Smart model** | es | Modelo inteligente | 默认 |
| Smart model | es | modelo inteligente | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Smart model | es | Modelos inteligentes | 复数列表或页签标题。 |
| **Smart model** | fr | Modèle intelligent | 默认 |
| Smart model | fr | modèle intelligent | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Smart model | fr | Modèles intelligents | 复数列表或页签标题。 |
| **Smart model** | de | Smartes Modell | 默认 |
| Smart model | de | smartes Modell | 句中不定冠词后的小写形态。 |
| Smart model | de | Smarte Modelle | 复数列表或页签标题。 |
| **Smart model** | pt-PT | Modelo inteligente | 默认 |
| Smart model | pt-PT | modelo inteligente | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Smart model | pt-PT | Modelos inteligentes | 复数列表或页签标题。 |
| **Smart model** | pt-BR | Modelo inteligente | 默认 |
| Smart model | pt-BR | modelo inteligente | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Smart model | pt-BR | Modelos inteligentes | 复数列表或页签标题。 |
| **Smart model** | it | Modello intelligente | 默认 |
| Smart model | it | Modelli intelligenti | 复数列表或页签标题。 |
| **Smart provider** | es | Proveedor inteligente | 默认 |
| Smart provider | es | proveedor inteligente | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Smart provider | es | Proveedores inteligentes | 复数列表或分组标题。 |
| **Smart provider** | fr | Fournisseur intelligent | 默认 |
| Smart provider | fr | fournisseur intelligent | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Smart provider | fr | Fournisseurs intelligents | 复数列表或分组标题。 |
| **Smart provider** | de | Smarter Anbieter | 默认 |
| Smart provider | de | smarter Anbieter | 句中不定冠词后的小写形态。 |
| Smart provider | de | smarten Anbieters | 句中属格屈折形态。 |
| Smart provider | de | Smarte Anbieter | 复数列表或分组标题。 |
| **Smart provider** | pt-PT | Fornecedor inteligente | 默认 |
| Smart provider | pt-PT | fornecedor inteligente | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Smart provider | pt-PT | Fornecedores inteligentes | 复数列表或分组标题。 |
| **Smart provider** | pt-BR | Provedor inteligente | 默认 |
| Smart provider | pt-BR | provedor inteligente | 句中使用小写首字母；标题仍可使用大写首字母。 |
| Smart provider | pt-BR | Provedores inteligentes | 复数列表或分组标题。 |
| **Smart provider** | id | Penyedia cerdas | 默认 |
| Smart provider | id | penyedia cerdas | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Smart provider** | it | Fornitore intelligente | 默认 |
| Smart provider | it | Fornitori intelligenti | 复数列表或页签标题。 |
| **Task** | es | Tarea | 默认 |
| Task | es | tarea | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Task** | pt-PT | Tarefa | 默认 |
| Task | pt-PT | tarefa | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Task** | pt-BR | Tarefa | 默认 |
| Task | pt-BR | tarefa | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Task** | id | Tugas | 默认 |
| Task | id | tugas | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Buddy** | fr | Ami | 默认 |
| Buddy | fr | ami | 句中使用小写首字母。 |
| Buddy | fr | amis | 按语法使用复数形式。 |
| **Buddy** | es | Amigo | 默认 |
| Buddy | es | amigo | 句中使用小写首字母。 |
| Buddy | es | amigos | 按语法使用复数形式。 |
| **Buddy** | pt-PT | Amigo | 默认 |
| Buddy | pt-PT | amigo | 句中使用小写首字母。 |
| Buddy | pt-PT | amigos | 按语法使用复数形式。 |
| **Buddy** | pt-BR | Amigo | 默认 |
| Buddy | pt-BR | amigo | 句中使用小写首字母。 |
| Buddy | pt-BR | amigos | 按语法使用复数形式。 |
| **Turn** | es | Turno | 默认 |
| Turn | es | turno | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Turn** | pt-PT | Turno | 默认 |
| Turn | pt-PT | turno | 确需描述一次完整往返时使用；葡语复数 turnos、德语复数 Runden 仍属本词。 |
| **Turn** | pt-BR | Turno | 默认 |
| Turn | pt-BR | turno | 确需描述一次完整往返时使用；葡语复数 turnos、德语复数 Runden 仍属本词。 |
| **Turn** | de | Runde | 默认 |
| Turn | de | Runde | 确需描述一次完整往返时使用；葡语复数 turnos、德语复数 Runden 仍属本词。 |
| **Turn** | id | Giliran | 默认 |
| Turn | id | giliran | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Usage** | es | Uso | 默认 |
| Usage | es | uso | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Usage** | pt-PT | Utilização | 默认 |
| Usage | pt-PT | utilização | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Usage** | pt-BR | Uso | 默认 |
| Usage | pt-BR | uso | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Usage** | id | Penggunaan | 默认 |
| Usage | id | penggunaan | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Usage** | it | Utilizzo | 默认 |
| Usage | it | utilizzo | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| Usage | it | uso | 短标签用 uso。 |
| Usage | it | usi | 意语按性数变形，同一裁决下的屈折形。 |
| Usage | it | utilizzi | 意语按性数变形，同一裁决下的屈折形。 |
| **User** | es | usuario | 默认 |
| User | es | Usuario | 句首或标题大写首字母。 |
| **User** | fr | utilisateur | 默认 |
| User | fr | Utilisateur | 句首或标题大写首字母。 |
| **User** | pt-PT | utilizador | 默认 |
| User | pt-PT | Utilizador | 句首或标题大写首字母。 |
| **User** | pt-BR | usuário | 默认 |
| User | pt-BR | Usuário | 句首或标题大写首字母。 |
| **User** | id | pengguna | 默认 |
| User | id | Pengguna | 句首或标题大写首字母。 |
| **Working directory** | es | Directorio de trabajo | 默认 |
| Working directory | es | directorio de trabajo | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Working directory** | pt-PT | Diretório de trabalho | 默认 |
| Working directory | pt-PT | diretório de trabalho | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Working directory** | pt-BR | Diretório de trabalho | 默认 |
| Working directory | pt-BR | diretório de trabalho | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Working directory** | id | Direktori kerja | 默认 |
| Working directory | id | direktori kerja | 印尼语 sentence case：该词在句中（非句首）出现时为小写。 |
| **Working directory** | it | Directory di lavoro | 默认 |
| Working directory | it | directory di lavoro | 句中出现时用小写，与意语句中不大写普通名词一致。 |
| Working directory | it | cartella di lavoro | 非技术读者更易理解的说法。 |
| **Worktree** | pt-PT | Worktree | 默认 |
| Worktree | pt-PT | worktree | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Worktree** | pt-BR | Worktree | 默认 |
| Worktree | pt-BR | worktree | 句中使用小写首字母；标题仍可使用大写首字母。 |
| **Worktree** | it | Albero di lavoro | 默认 |
| Worktree | it | worktree | 界面沿用 git 术语 worktree。 |
| Worktree | it | Worktree | 句首或标题。 |

### 裁决理由

- **Active** — 对话 / 设备状态用「活跃」（现状 21:7）。mobile/devices 同一屏上筛选 chip 写「活跃」、指标磁贴写「活动」。条件禁用：「活动」是 Activity 的正确译法，无条件禁会误伤「活动记录」这类。豁免 Windows Computer Use 提示：那里的 active desktop 指「当前接收输入、显示目标应用的 Windows 桌面」，是 OS 概念，中文既定说法为「当前活动桌面」，与产品的活跃度无关。
  - 豁免范围：`desktop:settings.computerUse.directControl.permissions.windowsHint`
- **Agent** — 产品一级概念，五语统一保留英文原词。zh-CN 现状 44:5 已是主流；zh-TW 沿用同一裁决；ja / ko 实测拉丁 Agent 同样是主流（59:38 / 58:39），故四个目标语言一致（2026-07 修正：此前误按抽样声明为片假名 エージェント / 한글 에이전트，那是少数派）。「代理」一词在中文 UI 里整体废弃——Agent 与 Proxy 都保留英文，不共用这个译名；「代理」按英文源分别登记在 agent / subagent / proxy 三条下（条件禁用），不再统一挂 proxy——统一登记会让自动替换无法确定目标：2026-07 一次批量重放就把 "Agent"→「代理」的 4 处和 "Subagent models" 的 4 处一并换成了 Proxy，产出「子 Proxy 模型」这种错译。引入术语表时全仓仅 9 处「代理」，已全部清理为 Agent / Subagent / Proxy。豁免 settings.remote 整段：那里的 agent 指 ssh-agent（英文原文即 "SSH agent" / "probe agent"），是与产品 Agent 同形的另一个概念。
  - 豁免范围：`desktop:settings.remote.`、`desktop:ipcError.SSH_AGENT_UNAVAILABLE`
- **Agent-Net** — 端到端加密的 V2 设备链路名称；各语言保留品牌拼写。拓扑只在已协商的实际连接上标注。
- **Agent Notch** — Cindy 在屏幕顶部显示任务的面板（原名灵动岛 / Agent Island）。苹果在新款 MacBook Pro 上推出灵动岛后改名，避免与 Apple 的灵动岛混同；中文不直译 notch（「刘海」易联想发型），用户于 2026-11-07 选定。设置页搜索保留旧名作别名。
- **Agent session** — Agent / 引擎的**运行时**会话（SDK Query 的生命周期），不是 session 条目说的产品条目。2026-12 全非英语种将产品 Session 统一译为各自的任务词后，本条同步保护全部 12 个非英语种：英文源字面写 agent session 时必须保持 Agent 会话 / Agent セッション / Agent 세션 / Sesión de Agent / session Agent / Agent-Sitzung / Sessão do Agent / Sesi Agent，禁止译成任务词——否则用户会误以为必须新建任务才能生效（同一任务内 /clear、rewind、重启都会开启新的 Agent 会话）。同句前半指运行时、后半指产品条目的文案（如 forkErrors.unsupportedHistory）登记在 exempt。
  - 豁免范围：`desktop:chat.userMessage.forkErrors.unsupportedHistory`
- **Anthropic Messages** — Anthropic Messages API / wire protocol 的用户可见名称。四语统一保留官方英文名称，避免与普通的“消息”概念混译；先登记为 proposed，待产品术语评审后固化。
- **Archive** — 任务归档动作（2026-12 裁决）：简中用「归档」，繁中统一用「歸檔」（不再混用「封存」）。
- **Author** — 中文用「作者」（现状 9:4）。典型的同模块自相矛盾：issueTracker 同一个页面里，assignee.labelAuthor 写「提交者」、list.filterAuthor 写「提出者」、visibility.onlyAuthorCanChange 写「作者」——同一个字段三种叫法。条件禁用避免误伤 Committer / Reporter 等其它英文词的正确译法。
- **Auto-added** — Auto-* 家族；数据源 settings.voiceInput.refinement.dictionary.filters.automatic。
- **Auto-connect** — Auto-* 家族；数据源 settings.remote.button.autoConnect。
- **Auto-learning** — Auto-* 家族；数据源 settings.voiceInput.refinement.dictionary.autoLearning.label。
- **Automation** — scheduler 的模块名、单条实例与能力名统一用「自动化」；不再把「自动任务」「自动化任务」登记为用户可见译法，避免与产品条目 Session（同样叫「任务」）在『删除自动化和任务』等文案里相撞。Computer Use 是另一个概念，用「自动操作电脑 / 浏览器」，改成「自动化电脑」反而不通。因此 zh-CN 只保留「自动操作」这一语境豁免。术语门禁只扫描 locale，不扫描源码注释；历史注释与测试 fixture 的旧称按 docs/product-rules/task-and-conversation-naming.md §6.0.5 逐条判断，不借术语改名机械扩大代码改动。（2026-07 修正：ja 原声明 オートメーション 仅 37/121，主流是 自動化；ko 的 자동화 75/121 本就正确。）通讯录和 iMessage 的授权提示引用了 macOS 系统设置面板名，日文官方标签是「オートメーション」而非产品术语「自動化」——照产品术语改会让用户按提示在系统设置里找不到对应项,授权恢复路径直接断掉。zh-CN 的「自动化」与 ko 的「자동화」恰好就是各自的 macOS 官方标签,不受影响。
  - 豁免范围：`desktop:settings.contacts.import.permissionDenied`、`desktop:settings.contacts.ipcError.PERMISSION_DENIED`、`desktop:bots.channels.add.imessage.automationDenied`
- **Balance** — 账户余额用「余额」。原先被并入「额度」（可用额度 / 额度更新于 / 剩余额度），与 Credits、Quota 混同。Balance 是「账上还剩多少」，Credits 是「可购买消耗的计数单位」，Quota 是「周期内上限」——三者是不同层面的量，中文必须分开。
- **Discover Buddies** — 预制伙伴目录与邀请入口；使用 Buddy 对应的本地化产品术语。
- **Chat** — Chat 专指任务内人与 AI 交流的过程与内容（对话区 / 对话正文 / 对话记录 / 继续对话），中文「对话」。指那个可打开可删除的条目时用 Session（中文「任务」）——此前 Chat 与 Session 混用同一个中文词的问题已随 2026-07-31 的改名解决：英文侧指容器的 Chat 已改为 Session。「聊天」一律禁用。ja / ko 保留各自既有译法。
- **Cindy Codex home** — 远端主机上由 Cindy 管理的 Codex 凭证目录（~/.xdt-server/v1/codex-home/），与用户本机 ~/.codex 相区分。四语统一保留英文原词（home 小写），避免各语言自造「Codex 主目录」等不同说法；syncAuth 与 codexAuthMissing 等远端登录态文案使用。
- **Cindy Friend** — Agent-Net App name supplied by the product request; preserve the brand in every locale.
- **Cindy Make** — 用户通过 /cindy-make 显式开启的本机定制流程。输入区承接准备与每轮完成选择；修改时使用普通输入框。完成后可继续修改、启动隔离测试或生成个人版，版本切换由原生客户端处理。Doctor 自身只检查。
- **Collaboration** — Orca 多 Agent 功能名，中文用「协同」（现状 21:2）。可见 bug：设置导航项写「协作」，点进去页面标题写「协同」。条件禁用：settings.contacts 里的「协作经历」是 collaboration history，属另一个语义，英文源不含独立 Collaboration 一词时不判违规。
  - 豁免范围：`desktop:settings.contacts.`
- **Collapse** — 中文用「收起」（现状 29:7），与反义词「展开」（Expand，29/30 已统一）配对。ccAgent 与 rightSidebar 内部各自「收起 / 折叠」混用，是同模块自相矛盾。条件禁用：「折叠」在别处可能是正常中文，只在英文源含 Collapse 时判违规。
- **Credits** — 计费点数用「点数」。清理前中文「额度」同时对应 Balance / Credits / Quota 三个英文概念，是计费面板里最容易误导用户的一处：同一个 billing 页面里「点数」和「额度」并存，而「额度」在别处又指配额。裁决把三者拆开——Credits =「点数」、Quota =「配额」、Balance =「余额」，「额度」整体退出。「额度」的禁用按英文源拆成三条条件禁用,分别挂在 credits / quota / balance 下。不能无条件禁:同一个「额度」在不同 key 里分别对应 Credits / Quota / Balance,目标译法不唯一,无条件禁只会让自动替换随机挑一个——xAI 的 subscription quota 就是这样被改成「订阅点数」的。第三方原生 credits 与 reset credits 属不同概念，走 alsoAllowed。whenEn 写单数 Credit:匹配本来就带可选复数 s,单数能同时覆盖 Credit / Credits,写成复数反而漏掉全部单数用法(Promotional Credit Details、credit snapshot 等 8 个 key 原先完全不受约束)。(2026-07-30 更新:Desktop billing 界面弃用「点数」概念(PR #1053),计费文案与金额直接挂钩——新增计费文案一律用金额/余额(Balance=余额)措辞,en 源不再引入 Credit/Credits 用词,因此本条的 Credits→点数 映射不再适用于计费界面;裁决继续约束的只剩 alsoAllowed 覆盖的第三方原生 credits(Codex / ChatGPT 订阅余量)与 reset credits 语境。后续给计费界面添加文案时不要恢复「点数」。)
- **Device Link** — 兼容设备所用的旧版链路名称；与 Agent-Net 的协议标识并列，直连或经中转另行展示。
- **Directory** — Directory 用「目录」（现状 96:4），Folder 用「文件夹」（37:20），两个英文词在中文里也分开。**本条刻意不设 forbidden**：英文侧自己就在一句话里混用二者（"not a folder. Choose a project directory."、"re-select the working directory and wait for the folder badge"），而条件禁用是句子级匹配，区分不了句内哪个中文词对应哪个英文词——实测 4 处命中全是假阳性，那 4 条中文其实译得完全正确。要真正管住这对词，得先清理英文侧的 path / folder / directory 混用。此条目保留为文档指引，供人查阅。德语：面向用户的文件夹操作用 Ordner（主流），技术路径与复合词（Arbeits-/Projekt-/Datenverzeichnis）用 Verzeichnis；同一句指同一对象时不要混用（2026-11-20 复核，改 4 条）。
- **Dismiss** — 中文用「关闭」（现状 6:4）。同一个 chat 模块里，errorBanner 写「关闭错误提示」、interruptedBanner 写「忽略此中断提示」。条件禁用：「忽略」是 Ignore 的正确译法、「知道了」是 Got it 的正确译法，只在英文源为 Dismiss 时才算违规。
- **Effort** — 模型的推理投入档位（low/medium/high/…）。用「推理强度」有三重依据：①同类工具 i18n 里断层第一（GitHub 代码搜索共现量级 1452，第二名「思考强度」431）；②OpenAI 简中帮助中心即用此词；③跨 provider 中立——Cindy 的 create_worker 用一个 effort 同时映射 Codex reasoning effort 与 Claude thinking 预算，而 Anthropic 官方简中叫「努力程度」、OpenAI 叫「推理强度」，需要不偏向任一方的词。禁用项各有硬理由：「思考深度」「推理深度」会与国内产品普遍的「深度思考」开关撞车，且语义错误（低 effort 是想得少，不是想得浅）；「努力程度」在中文里强烈指向人的绩效评价；「推理等级/级别」未入禁用但不推荐——Cindy 已有 model tier 概念，「等级」易被读成模型档位。
  - 豁免范围：`desktop:settings.providers.import.formatEffort`
- **Organization app** — 飞书应用类型标识，供组织切换提示识别新旧机器人；不同于 Cindy 个人/组织身份。用户确认不展示 App ID。
- **Store app** — 飞书应用类型标识，供组织切换提示识别新旧机器人；不同于 Cindy 个人/组织身份。用户确认不展示 App ID。
- **MR** — GitLab Merge Request 的平台名称，界面保留 MR 与 !编号；不同于 GitHub PR。
- **Interactive view** — 插件和自定义 MCP 都可提供交互视图。卡片默认标题、版本提示等两种来源共用的界面文案用此词。
- **Subtle reminders** — 灵动岛设置：新消息、待回复和错误通过图标变化提示，不向下弹出通知卡片；手动点击展开完整任务列表保持不变。
- **Issue** — 保留英文（2026-07 裁决）。现状「工单」32 /「议题」4 是既有 bug 的来源：列表按钮写「新建议题」、点进去页面标题写「新建工单」。「问题」不入 forbidden——它在「修复问题和失败」这类泛指语境下是正常中文，不是 Issue 的误译。checkCase 关闭：issue 同时是常用英语单词，prompt 模板里的 "fix the issue" 是正常用法，做大小写约束会制造 9 处假阳性。（2026-07 修正：ko 原声明 Issue 仅 3 处，实测 이슈 45 处才是主流，改随本语言主流；ja 的 Issue 43:2 保持不变。）ja 的「課題」同样是多义词（问题 / 课题），按 whenEn=Issue 条件禁用——插件创建 prompt 里的 "define the problem" 用「課題」是正确的。豁免两个 Jira capability:那里指的是 Jira 自己的记录类型,日文 UI 的既定叫法是「課題」,保留英文反而与用户实际看到的 Jira 界面对不上。产品自身的 Issue 不受影响。 菜单入口(titleBar.menuItems.issues 与系统菜单 labels.issues)刻意不用术语:那里回答的是「点这里能干什么」,邻居全是动作短语(帮助 / 检查更新 / 最新更新介绍),夹一个英文名词既断风格,也让不熟悉 GitHub 的用户不知道该不该点 —— zh-CN 用「问题反馈」、ja 用「フィードバック」(ja 同级项同样全是日文,原先的 Issue 一样孤立)。这不是把 Issue 译成那些词:指代该类对象的位置(页面标题、正文、提示)仍写 Issue,因为点进去就跳 GitHub,名字必须对得上 —— 判据与 ja 的 Jira 豁免同源(跟用户实际看到的外部界面一致)。en 保持 Issues、ko 保持 이슈(各自在本语言里本就是自然的入口词)。
  - 豁免范围：`desktop:scheduler.editor.script.capabilityDescs.jira_comment`、`desktop:scheduler.editor.script.capabilityDescs.jira_read`
- **Lark** — Lark 国际版 IM 服务的官方品牌名，四语统一保留原品牌写法；先登记为 proposed，待产品术语评审后再决定是否固化。
- **Erika** — 灵动岛角色皮肤名(设置页「图标皮肤」列表)。角色专名,四语统一保留拉丁原词,不做音译(避免「艾莉卡 / エリカ / 에리카」多套写法)。
- **Message** — 对话里的一条往来，用户看到的最小单元。此前有 42 处英文是 message、中文却译成「对话」（如 "Delete this message" → 「删除本条对话」），2026-07-31 一并修正。AI 在一轮里的思考与工具调用最终折叠成一条消息呈现，所以消息与轮次是同粒度的两种切法，不是包含关系。（门禁只精确拦「条对话」这种错译形式，不拦「对话历史 / 对话上下文」——同句里既有 message 又有合法「对话X」时机器无法区分对应关系。）
- **Rerank** — 模型分类 rerank，对查询的候选文档重新排序，不进入对话模型清单。
- **Working computer** — 官方飞书 / Lark 机器人中接收新消息的已关联电脑；每个应用和飞书账号独立选择，默认最新关联的电脑。
- **Chat Completions** — 模型协议对比中的 OpenAI API 官方名称。保留英文以区别普通消息或回答。
- **Responses** — 模型协议对比中的 OpenAI API 官方名称。保留英文以区别普通消息或回答。
- **OpenClaw** — 腾讯授权页可能展示的外部产品名称，客户端仅按原品牌名展示；先登记为 proposed，待产品术语评审后再决定是否固化。
- **Plugin** — 中文一律「插件」，不保留英文原词（现状 94:4）。历史上 Ghost / Plugin 两种叫法并存，对外统一为「插件」。
  - 豁免范围：`desktop:settings.ghosts.market.sources.sourcePlaceholder`、`desktop:settings.ghosts.market.sources.sparsePlaceholder`
- **Plugin view** — 仅指插件提供的交互视图。适用于能确定来源是插件的文案；与自定义 MCP 共用的文案用 Interactive view。
- **Privacy Policy** — Privacy Policy 是同一份法律文件。简中统一使用「隐私政策」，繁中统一使用「隱私政策」（此前简中桌面设置页与登录弹窗曾混用「隐私协议」）。禁用项按英文源限定，避免误伤真正指 Agreement 的文案。
- **Project** — 中文一律「项目」（现状 119:15）。同一个侧边栏里筛选叫「项目」、批量操作提示叫「Project」是既有 bug。小写 project 不入 forbidden——它常出现在路径与文件名里（project.json）。
- **Provider** — 中文用「供应商」（现状 36:18 领先简称）。全称「模型供应商」在需要消歧的位置仍可用。「提供商」「提供方」是同义漂移，禁用——设置页标题写「模型供应商」、它自己的表单写「提供商」是既有 bug。豁免 ssoVerificationSubtitle：那里的「身份提供方」是 SSO / SAML 领域 Identity Provider 的标准中文术语，与模型供应商是两个概念。该文案在 desktop locale 与 mobile 影子 catalog 各有一份副本，两处都要豁免。（2026-07 修正：ko 原声明 제공업체 仅 6 处，实测 제공자 32 处为主流，改随主流。）ja 的「提供元」是多义词——同时表示 "source"（来源），因此按 whenEn=Provider 条件禁用；无条件禁会把「共有元の提供元を信頼できるか」这类 source 语境一并换掉。豁免 creditParity 两条:那里的 third-party providers 指支付渠道/收单机构,不是模型供应商——ja 用「事業者」、zh-CN 用「第三方渠道」都对,套上「プロバイダー」反而会让用户以为是模型服务商在收钱。(2026-07 更新:billing 弃用「点数」概念改用金额/余额,creditParityCny/Usd 两条文案已删除,对应豁免一并移除。)
  - 豁免范围：`desktop:login.ssoVerificationSubtitle`、`mobile/loginMessages:ssoVerificationSubtitle`
- **Provider transaction ID** — 支付渠道记录的交易号，用于开票弹窗和邮件；支付宝为实际交易号，Stripe 为 PaymentIntent ID 或 Charge ID，不是本地订单号或商户订单号。
- **Proxy** — 网络代理，中文保留英文原词（2026-07 裁决：Agent 与 Proxy 都不叫「代理」）。本条只管英文源为 Proxy 的那些——Agent / Subagent 的「代理」误译各自登记在自己条目下。ja / ko 沿用既有音译。whenEn 的匹配走 makeSourceTermMatcher,复数按英语真实形态展开:Proxy 的复数是 proxies,原先只认「加 s」,英文源写 system proxies 时这条条件禁用会整个跳过。
- **Quota** — 周期内的使用上限用「配额」（现状已有 3 处这么写）。与 credits 条目一起裁决：「额度」原先同时表示 Balance / Credits / Quota，三个概念在计费与限额提示里互相污染。「额度」的 forbidden 统一登记在 credits 条目下，不在这里重复——一个词只归属一个术语，否则同一处违规会被两个术语各报一次。（2026-07 修正：ko 原声明 쿼터 在全仓零出现，属凭空造词；ja 原声明 クォータ 仅 desktop 用、mobile 用 残量。定为 ja クォータ / ko 할당량——残量 语义偏 Balance 会与 残高 混淆，而 ko 的 사용량 正是 Usage 的标准词，让 Quota 占用它会重演 zh「额度」三义合一的错误。）
- **Qwen** — 模型显示品牌采用官方中文名称，版本号和变体原样保留；仅用于展示与搜索，不改模型 ID 或用户保存的名称。
- **CN** — 中国大陆版登录页区域徽标上的标签值（DESIGN.md §16.3）。四语同值、**不翻译**——它是区域代号不是可译文案，所以把 en 原样写进各语言 translations（同 Agent 条目的做法），这让 caseStandardFor 生效、guard 能挡住 cn／Cn 之类的大小写漂移。forbidden 用条件形态（whenEn=CN）补另一半：大小写规则挡不住“被整体译走”，条件形态又能把拦截精确限定在英文源为 CN 的 key 上，不误伤别处正当的“国内”“中国版”表述。列的是最可能的自造说法，不求穷举。status 取 proposed 与 region-badge 一致：产品尚未拍板是否改用可译文案，改判后本条应随之作废而非沿用。2026-07-28 起同一代号也用于 submit_github_issue 的提交确认卡片与 issue 正文（`issueAgent.confirm.regionCodeCn`）与侧栏用户卡片版本行（`sidebar.user.regionCodeCn`），口径与徽标完全一致：global 不标；「哪些区域要标」的唯一事实源是 `apps/desktop/src/shared/regionCode.ts`。
- **Dev** — dev 版登录页区域徽标上的标签值（DESIGN.md §16.3），四语同值、不翻译，理由同 region-code-cn。与 CN 不同的是 dev 还是个普通技术词：豁免的两条文案里“Always on in dev mode.”“dev builds may be authorized…”“dev 模式下始终开启”指的是开发模式而非本区域标签，小写本就正确（四语同 key 一并覆盖）。用 exempt 精确豁免这两条、而不是整条关掉 checkCase，是为了保住徽标值本身的大小写约束——这正是本条存在的意义。2026-07-28 起同一代号也用于 submit_github_issue 的提交确认卡片与 issue 正文（`issueAgent.confirm.regionCodeDev`）与侧栏用户卡片版本行（`sidebar.user.regionCodeDev`），口径与徽标完全一致：global 不标；「哪些区域要标」的唯一事实源是 `apps/desktop/src/shared/regionCode.ts`。2026-08-26 起 CindyDev 内部的业务服务器环境切换也沿用 Dev 标签；这里只表示所连接的服务环境，不能据此改变安装包区域或身份。
  - 豁免范围：`desktop:settings.about.debugLogDescription`、`desktop:settings.voiceInput.permissions.inputMonitoring.tooltip`
- **Request Refund** — 订单行的邮件退款申请入口；由用户确认使用客服邮件处理，不代表自动退款。
- **Running** — 状态标签用「运行中」（现状 16:9）。条件禁用是必需的——「进行中」是 In Progress 的正确译法、「执行中」在别处也可能对，无条件禁会大面积误伤。mobile/devices 的自动化面板上「运行中 / 执行中 / 重跑中」三种写法同屏出现。
- **Session** — 2026-12 裁决：**英文统一用 Session，其余 12 种语言统一用各自的任务词**（zh-CN 任务 / zh-TW 任務 / 文言 差事 / ja タスク / ko 작업 / es Tarea / fr tâche / de Aufgabe / pt-PT & pt-BR Tarefa / id Tugas）。它是左侧列表里可单独打开/删除/归档/分享的条目，有独立空间、可并行推进；代码与内部标识仍用 Session，本条只约束 UI 文案。英文侧禁用 task / Task 防止再与 Session 分裂；其余 12 语禁用各自的会话词（es / fr / pt-PT / pt-BR / id 带 whenEn: session 以免误伤 iniciar sesión / iniciar sessão / ouvrir une session / sesi masuk 等登录习惯用法）。豁免分三类：① 技术/运行时会话（Agent 运行时会话见 agent-session 条目、SSH 远程与传输会话、登录/绑定校验会话、操作系统/远程桌面/浏览器/应用会话、mobile 语音连接会话）；② 同一句里同时含产品 Session 与登录习语（如 es iniciar sesión / pt-PT iniciar sessão）的少量文案；③ 英文侧确非产品条目的合法 task（定时任务 scheduled task、后台任务 background task、Orca Worker/Subagent 委派任务、通用工作描述、外部/系统工具名如 Task View）。任务内人与 AI 交流的过程与内容仍叫「对话」（见 alsoAllowed 与 chat 条目）。
  - 豁免范围：`desktop:settings.providers.custom.fields.modelSupportsReasoningHelp`、`desktop:chat.backgroundActivity.stopBashTitle`、`desktop:chat.remoteError.REMOTE_COMPAT_MODE_UNSUPPORTED`、`desktop:chat.rewind.errors.remoteNotSupported`、`desktop:chat.systemCard.context.noLiveSession`、`desktop:chat.userMessage.forkErrors.codexStateUnavailable`、`desktop:chat.rewind.errors.noLiveQuery`、`desktop:chat.userMessage.forkErrors.unsupportedHistory`、`desktop:login.errors.INVALID_BIND_TICKET`、`desktop:login.errors.INVALID_LOGIN_TICKET`、`desktop:newChat.atMention.typeToSearchFiles`、`desktop:newChat.collaboration.archiveWorkerConfirmDesc`、`desktop:newChat.collaboration.stopConfirmDesc`、`desktop:settings.about.debugLogDescription`、`desktop:settings.builtinTools.toast.disabled`、`desktop:settings.builtinTools.toast.enabled`、`desktop:settings.builtinTools.toggleHint`、`desktop:settings.builtinTools.description`、`desktop:settings.builtinTools.scopePicker.userDefault`、`desktop:settings.builtinTools.scopePicker.userDefaultDescription`、`desktop:settings.builtinTools.source.userTooltip`、`desktop:settings.computerUse.android.toggleHint`、`desktop:settings.computerUse.browser.toggleHint`、`desktop:settings.computerUse.codexRefreshDeferred`、`desktop:settings.computerUse.directControl.permissions.linuxHint`、`desktop:settings.voiceInput.shortcut.linuxUnsupported`、`desktop:settings.computerUse.directControl.toggleHint`、`desktop:settings.lspMode.toast.disabled`、`desktop:settings.memory.agent.toast.takesEffectSuffix`、`desktop:settings.memory.entries.description`、`desktop:settings.sessionImport.description`、`desktop:settings.sessionImport.summary.filteredHint`、`desktop:settings.mcp.dialog.desc`、`desktop:settings.mcp.deleteConfirm.message`、`desktop:settings.memory.description`、`desktop:settings.lspMode.toast.enabled`、`desktop:settings.personalization.placeholder`、`desktop:settings.subagentModels.hint`、`desktop:newChat.modelSelector.subscriptionDirectDisabled.chatgpt`、`desktop:newChat.modelSelector.subscriptionDirectDisabled.xai`、`desktop:newChat.modelSelector.subscriptionDirectDisabled.generic`、`desktop:ccAgent.draft.remoteProviderUnsupported`、`desktop:ipcError.REMOTE_PROVIDER_UNSUPPORTED`、`mobile/composer:voice.invalidSession`、`mobile/composer:voice.missingConnectionProvider`、`mobile/composer:voice.missingRefinerTargetProvider`、`mobile/composer:voice.sessionExpiredOrForbidden`、`mobile/composer:voice.sessionNotConnected`、`desktop:settings.remoteControl.sshAccess.`、`desktop:providerAccountUsage.bailianCodingNote`、`desktop:providerAccountUsage.bailian.note`、`desktop:providerAccountUsage.bailian.error.auth`、`desktop:remoteDesktop.disconnectChoiceDetail`、`desktop:settings.windowBehavior.awayGuard.hint`、`desktop:settings.windowBehavior.awayGuard.hintWindows`、`desktop:settings.windowBehavior.awayGuard.hintLinux`、`desktop:settings.computerUse.browser.openForLoginHint`、`desktop:settings.devices.toast.remoteSessionEnded`、`desktop:settings.ghosts.contribution.errors.ACCOUNT_REAUTH_REQUIRED`、`desktop:settings.mcp.duplicates.scope`、`desktop:scheduler.remotePiNotFoundHint`、`mobile/composer:upload.sessionExpiredImage`、`mobile/composer:upload.sessionExpiredFile`、`mobile/session:remoteError.REMOTE_LOCAL_ONLY_PROVIDER`、`mobile/session:collab.stopConfirmDesc`、`mobile/session:collab.archiveConfirmDesc`、`mobile/loginMessages:restoringSession`、`mobile/loginMessages:accountDeletionAcknowledgeCopy`、`mobile/loginMessages:accountDeletionImpactCurrentClient`、`mobile/authErrorMessages:SESSION_EXPIRED`、`mobile/systemPermissions:NSCameraUsageDescription`、`desktop/cloud:cloudSettings.instance.sleepBody`、`desktop:settings.providers.custom.fields.xaiVideosHint`、`desktop:settings.providers.custom.fields.minimaxVideosHint`、`desktop:settings.providers.custom.fields.openaiVideosHint`、`desktop:settings.wechatBot.unbind.description`、`desktop:settings.telegramBot.commandMenu.stop`、`desktop:settings.telegramBot.behavior.emojiHint.expressive`、`desktop:settings.memory.maker.toast.deferredSuffix`、`desktop:settings.subagentModels.smartRouting.enabledHint`、`desktop:settings.subagentModels.toast.deferredSuffix`、`desktop:settings.auxiliaryModels.customHint`、`desktop:settings.auxiliaryModels.health.configDescription`、`desktop:settings.auxiliaryModels.health.fallback`、`desktop:settings.auxiliaryModels.health.toast.config`、`desktop:settings.auxiliaryModels.health.toast.runtime`、`desktop:settings.computerUse.directControl.permissionIntro.description`、`desktop:settings.computerUse.directControl.permissionIntro.macosDescription`、`desktop:settings.computerUse.directControl.permissions.runtimeConfirmations`、`desktop:settings.builtinTools.plugins.scheduler.description`、`desktop:settings.devices.keepAwakeHint`、`desktop:settings.ghosts.perm.agentDelegation`、`desktop:settings.ghosts.perm.agentDelegationDetail`、`desktop:settings.ghosts.perm.hostTools_schedulerDetail`、`desktop:settings.ghosts.detail.automationHostSelect`、`desktop:settings.ghosts.detail.automationHostClear`、`desktop:remoteDevice.schedules.title`、`desktop:remoteDevice.schedules.description`、`desktop:remoteDevice.schedules.empty`、`desktop:remoteDevice.schedules.loadFailedTitle`、`desktop:rightSidebar.tabs.kinds.backgroundTasks`、`desktop:rightSidebar.backgroundTasks.empty`、`desktop:update.banner.activity.scheduledTask`、`desktop:bots.historySearch.description`、`desktop:bots.lifecycle.activeDescription`、`desktop:bots.lifecycle.deleteDescription`、`desktop:bots.collab.backgroundTask`、`desktop:bots.collab.stopTask`、`desktop:bots.collab.messageSent`、`desktop:bots.collab.watchWork`、`desktop:bots.collab.status.unknown`、`desktop:bots.collab.messageSentWithText`、`desktop:bots.import.takeoverNote`、`desktop:bots.import.sourceChanged`、`desktop:imBot.text.telegram.slash.companionDmNew`、`desktop:imBot.text.wecom.agent.completedNoText`、`desktop:imBot.text.wechat.reply.overloaded`、`desktop:newChat.pendingQueue.schedulerRowAria`、`desktop:newChat.pendingQueue.heldHint`、`desktop:newChat.collaboration.assignmentFailed`、`desktop:newChat.pluginSuggestions.usePlugin`、`desktop:chat.agentTask.emptyTitle`、`desktop:chat.agentTask.stop`、`desktop:chat.agentTask.openInPanel`、`desktop:chat.backgroundActivity.remoteStopUnsupported`、`desktop:chat.backgroundActivity.remoteStopUnreachable`、`desktop:chat.userMessage.automationViewTask`、`desktop:chat.remoteError.MCP_APPROVAL_AUTO_BLOCKED_DELEGATION_MISSING`、`desktop:scheduler.list.resizeAria`、`desktop:scheduler.runs.automationHost.targetInvalid`、`desktop:scheduler.runs.preRun.decision.run`、`desktop:scheduler.runs.preRun.decision.skip`、`desktop:scheduler.editor.executionMode.agent`、`desktop:scheduler.editor.fields.silentRunTooltip`、`desktop:scheduler.editor.preRunHook.tooltip`、`desktop:scheduler.editor.preRunHook.protocol`、`desktop:scheduler.editor.preRunHook.aiPlaceholder`、`desktop:scheduler.editor.validation.scriptWorkspaceRequired`、`desktop:scheduler.editor.webhook.repositoriesHint`、`desktop:scheduler.editor.webhook.githubAppHint`、`desktop:scheduler.editor.webhook.githubAppPaused`、`desktop:scheduler.editor.webhook.gitlabMrPollConnectionHint`、`desktop:scheduler.editor.webhook.gitlabSetupHint`、`desktop:scheduler.editor.webhook.gitlabItem.mrHint`、`desktop:scheduler.deleteDialog.option.keep.description`、`desktop:scheduler.deleteDialog.option.archive.description`、`desktop:scheduler.deleteDialog.option.delete.description`、`desktop:scheduler.webhook.quotaExhausted`、`desktop:scheduler.webhook.rotateFailed`、`desktop:scheduler.webhook.secretSaveFailed`、`desktop:scheduler.webhook.unsignedNotice`、`desktop:skillhub.detail.usageVersionComparableTooltip`、`desktop:logic.errors.scheduleRemoteAgentLocationUnsupported`、`desktop:logic.errors.scheduleBoundModelSelectionUnsupported`、`desktop:logic.errors.turnFailed`、`desktop:logic.errors.steerNoActiveTurn`、`desktop:logic.errors.permissionTightenInterruptFailed`、`desktop:orca.createWorker.initialTaskLabel`、`desktop:review.inputSummary.task`、`desktop:learn.toast.busy`、`desktop:learn.toast.failed`、`desktop:learn.ipcError.LEARN_BUSY`、`desktop:learn.ipcError.NOT_FOUND`、`desktop:modelDescriptions.quickCoding`、`desktop:modelDescriptions.sustainedWork`、`desktop:modelDescriptions.quickAnswers`、`desktop:modelDescriptions.shortTasks`、`desktop:setupMigration.failure.SKILL_BUSY`、`desktop:cloudComputer.banner.stopped`、`desktop:cloudComputer.confirm.stopDescription`、`desktop:cloudComputer.reconnect.readyIntro`、`desktop:cloudComputer.reconnect.doneIntro`、`desktop:cloudComputer.reconnect.steps.restoreTitle`、`mobile/automations:empty.noneCopy`、`mobile/devices:companions.messageSent`、`mobile/devices:companions.backgroundTask`、`mobile/devices:companions.openTask`、`mobile/devices:companions.taskResult`、`mobile/devices:companionImport.takeoverNote`、`mobile/devices:companionImport.sourceChanged`、`mobile/message:piSubagentControl.stop`、`mobile/message:piSubagentControl.remoteStopUnsupported`、`mobile/message:piSubagentControl.remoteStopUnreachable`、`mobile/message:renderer.automationOriginNamed`、`mobile/message:renderer.automationOrigin`、`mobile/message:renderer.subagentTaskTitle`、`mobile/plugins:automationRemoteAgentLocationUnsupported`、`mobile/plugins:automationBoundModelSelectionUnsupported`、`mobile/remoteDesktop:keyTaskView`、`mobile/session:remoteError.MCP_APPROVAL_AUTO_BLOCKED_DELEGATION_MISSING`、`mobile/session:collab.initialTaskLabel`、`mobile/session:collab.initialTaskPlaceholder`、`mobile/session:collab.errors.dispatchFailed`、`mobile/session:collab.dispatchAction`、`mobile/session:collab.dispatchTitle`、`mobile/session:collab.dispatchTaskLabel`、`mobile/session:collab.dispatchTaskPlaceholder`、`mobile/session:collab.dispatchSubmit`、`desktop:chat.errorBanner.codexAuthMissingLocal`、`desktop:chat.errorBanner.codexSharedAuthLinkUnavailable`、`desktop:chat.errorBanner.codexTaskLoginDisconnected`、`desktop:chat.remoteError.REMOTE_NATIVE_OAUTH_UNAVAILABLE`、`desktop:chat.subscriptionAccountError.legacy`、`desktop:chat.subscriptionAccountError.licenseRequired`、`desktop:chat.subscriptionAccountError.loginRequired`、`desktop:chat.subscriptionAccountError.poolOtherSignedOut`、`desktop:chat.subscriptionAccountError.signingIn`、`desktop:chat.subscriptionAccountError.verificationRequired`、`desktop:cloudComputer.banner.likelyLostAuth`、`desktop:firstRunGuide.legacy.body`、`desktop:logic.confirm.remoteCodexNoSourceDescription`、`desktop:openAiAccountGroup.mergeDescription`、`desktop:providerShare.received.detailNote`、`desktop:settings.ghosts.detail.engineRemoteUse.description`、`desktop:settings.ghosts.detail.engineRemoteUse.descriptionShareable`、`desktop:settings.ghosts.perm.hostTools_usageDetail`、`desktop:settings.providers.detail.runLocation.local`、`desktop:settings.providers.detail.runLocation.pinned`、`desktop:settings.providers.plugin.note`、`desktop:settings.providers.plugin.noteAccounts`、`desktop:settings.providers.remote.detailNote`、`desktop:settings.remote.startSession.unsupportedCodexSource`、`desktop:sharedTask.login`、`desktop:subscriptionAccounts.longLivedToken.confirmDescription`、`desktop:subscriptionAccounts.longLivedToken.detailLoginEnded`、`desktop:subscriptionAccounts.longLivedToken.detailSettingsOnly`、`desktop:subscriptionAccounts.placement.moveDescription`、`desktop:subscriptionAccounts.removeDescription`、`desktop/cloud:settings.devices.deleteCloudMessage`、`mobile/chat:subscriptionAccountError.legacy`、`mobile/chat:subscriptionAccountError.licenseRequired`、`mobile/chat:subscriptionAccountError.loginRequired`、`mobile/chat:subscriptionAccountError.poolOtherSignedOut`、`mobile/chat:subscriptionAccountError.signingIn`、`mobile/chat:subscriptionAccountError.verificationRequired`、`mobile/relay:join.body`、`mobile/relay:settings.selfHostedHint`、`mobile/relay:settings.sharedHint`、`mobile/session:remoteError.REMOTE_NATIVE_OAUTH_UNAVAILABLE`、`mobile/sharedTask:login`
- **Sign-in** — 2026-12 统一登录/退出动词：英文统一使用 Sign in / Sign out（不再混用 Log in / Log out；SSH 命令行 shell 登录语境单键豁免）；简中统一使用「登录 / 退出登录」（不再混用「登出」；账号永久注销仍用「注销」）。
  - 豁免范围：`desktop:settings.remoteControl.relay.errors.SHELL_UNAVAILABLE`
- **Skill** — 中文用「技能」（现状 32:26 领先），偶尔保留英文 Skill 也允许，故 zh-CN 不设 forbidden——硬性禁用会逼出别扭的中文。ja / ko 则禁用 技能 / 기술：那是与 スキル / 스킬 并存的同义漂移，且只出现在 skillhub 内部（3 / 3 处）。ko 的 기술 是多义词（技术 / 记述 / 技能），两处非 Skill 义已按 key 豁免。SkillHub 作为产品名单独登记在 skillhub 条目。(2026-07 补充:alsoAllowed 允许保留英文,那就必须是规范形态 Skill——caseStandardFor 会把这类条目一并纳入大小写检查,skillhub 里原有 10 处小写 skill 已统一。) 葡萄牙葡语和巴西葡语沿用现有界面技术名 Skill（含复数 Skills），与文件、SkillHub 和引擎资源名称一致；不另造 Competência / Habilidade 作为资源名称。
  - 豁免范围：`desktop:bots.homeFolder.contents`、`desktop:localDbFatal.details`、`desktop:issueTracker.create.descriptionPlaceholder`
- **SkillHub** — 产品名，五语一律保留英文原样（暂定保留，未来若做中文名再改）。注意与 skill 条目区分：侧边栏 tab 现在叫「技能」但实际指 SkillHub，创建面板的「技能」指 Skills——这是既有 bug，两者不是一个东西不该同名，清理存量时需一并处理。
- **Smart model** — 2026-12-07 用户裁决：智能路由下把几个指定模型合为一个可选项的路由类型由「自定义路由」改名为「智能模型」（与「智能供应商」成对），模型选择器顶部二级页签也统一叫「智能模型」。
- **Smart provider** — 2026-12-07 用户裁决：智能路由下合并同一家或几个来源、模型照常自己选的路由类型由「合并的供应商」改名为「智能供应商」，与「智能模型」组成一套统一的「智能路由」命名体系。
- **Subagent** — Agent 的派生概念，中文跟随 Agent 保留英文原词，不译「子代理」。「代理」在此条下按 whenEn=Subagent 登记：同一个中文词在 Agent / Subagent / Proxy 三处各有来源，只有按英文源区分，自动替换才知道该换成哪个词。ja / ko 沿用既有音译。
- **Task** — 指非产品条目的具体工作或作业（定时任务 scheduled task、后台任务 background task、Worker/Subagent 委派任务、通用工作描述等）。2026-12 裁决：产品侧栏条目在英文中统一称 Session（见 session 条目），不再称 Task；在其余 12 种语言中产品条目与本条目同名（均用各自的任务词）。同一句里同时出现产品 Session 与具体 task 时，非英语种须按语境消解歧义（优先动词化或用「执行」「作业」等区分，不可写出「当前任务正在执行任务」）。
- **Buddy** — Cindy 的持久 AI 伙伴。英文单数 Buddy、复数 Buddies，句中小写；V2 默认项目名为 Buddy <名字>。其它语言按本表自然变格。内部 teammate/bot 标识保持兼容。Telegram Bot、Discord Bot 等平台机器人不使用本术语。豁免理由（同形异义，逐组）：① desktop:sharedTask. 与 mobile/sharedTask 四键——邀请对象是用自己的 Cindy 账号加入的真人协作者（docs/product-rules/shared-task-mode.md）；② desktop:imBot.conflictDialog. 与 desktop:logic.toasts.feishuBotConflict——共用同一个 App ID 的真人同事；③ desktop:issueTracker.——仓库/组织里的真人成员；④ desktop:settings.agentIsland.skins.boli/muffin.description——桌宠角色的修辞用法。
  - 豁免范围：`desktop:imBot.conflictDialog.`、`desktop:logic.toasts.feishuBotConflict`、`desktop:settings.agentIsland.skins.boli.description`、`desktop:settings.agentIsland.skins.muffin.description`、`desktop:settings.agentIsland.skins.chaku.description`、`desktop:issueTracker.`、`desktop:sharedTask.`、`mobile/sharedTask:invitationCopied`、`mobile/sharedTask:inviteBoxHint`、`mobile/sharedTask:joinedEmptyHint`、`mobile/sharedTask:startIntro`、`desktop:settings.appearance.wallpaper.options.cindy-window`、`desktop:skillhub.publishDialog.publisherTeamDesc`
- **Token Plan** — 阿里云百炼与小米 MiMo 的外部订阅产品名称，四语统一保留官方英文写法；与 Coding Plan 是不同套餐和凭证类型，先登记为 proposed，避免供应商预设中混用产品名。
- **Turn** — 一次提问到一次回答结束。**内部概念，不作为界面术语**：面向用户一律说「消息」，只在确实要强调一次完整往返时说「一轮」（如「上一轮」）。不要引入「轮次」作为界面用词。
- **Ultrafast** — Codex 模型的第三档速度；与推理深度 Ultra 独立。标准、快速、超快分别对应默认、Fast、Ultrafast。
- **Usage** — 中文用「用量」（现状 37:6 压倒性）。「使用情况」「使用表现」是同义漂移，禁用。注意 usage 在英文里也有「用法」义（如 CLI usage），那属于另一个概念，不在本条约束范围。豁免遥测说明两处:那里的 usage 指「启动与留存情况」这类使用行为,不是计费口径的用量指标。硬套成「用量」会写出「启动与留存用量」这种不通的话——zh-CN 用的是「留存情况」+「使用环境」,ja/ko 的「継続利用状況」「지속 사용 현황」同理。
  - 豁免范围：`desktop:settings.about.analyticsDescription`、`mobile/settings:legal.analyticsHint`
- **User** — 产品与提示词禁止以主仆关系表达人与 Cindy、伙伴或设备的关系。面向人优先直呼姓名，泛指时使用「用户 / 本人 / 所属成员 / 绑定用户 / 拥有者」等中性称谓；严禁在任何界面文案、提示词、文档与注释中使用「主人」「主仆」「仆人」「之主」「ご主人」「主様」「주인」。
- **Worker** — Orca 协同角色名，五语统一保留英文。这里只钉大小写形态：首字母大写 Worker。小写 worker 由 guard 的大小写规则单独覆盖（desktop 26:13 混用、mobile 一律小写）。
- **Working directory** — Agent 干活所在的那个目录，中文一律「工作目录」（现状 43:0，五语唯一译法）。**不绑项目的任务也有工作目录**：Cindy 在 userData/dialogues/<日期>/<sessionId>/ 下自动分配一个空目录，用来存 Agent 产出的文件；对话消息存在数据库里，与该目录无关。这个目录不要另起名字——「独立任务空间」「任务空间」「工作空间」一类新造说法一并禁用（2026-07-31 裁决），免得同一个东西攒出多套称呼。「工作区」不入 forbidden：它是 Workspace 的合法译法，见 worktree 条目 note（那里已裁定「工作区」只留给 Workspace、working directory 用「工作目录」，本条把该裁决提为独立条目并加上门禁）。
- **Worktree** — Git worktree 是外部工具的既定概念，五语一律保留英文小写原词（现状 21 处最多）。desktop:chat 一个模块里就有 worktree / 工作区 / 工作树 三种写法。特别要紧的是「工作区」——它同时被用于 worktree、Workspace、working tree 三个不同英文概念，必须让出来只表示 Workspace；working directory 用「工作目录」。条件禁用只在英文源含 Worktree 时生效，不影响 Workspace 的正常翻译。豁免导入提示那一句：英文原文同时出现 worktree 与 main workspace，条件禁用是按整句英文判定的，无法区分句内两个概念——那里的「主工作区」正是 Workspace，必须保留，否则会把「不影响主工作区」这条安全边界说成「不影响主 worktree」。
  - 豁免范围：`desktop:sessionShare.import.useWorktreeHint`

## 待讨论术语

这些术语现状不一致但**尚未拍板**，guard 只告警不阻断。裁决后把 `i18n/glossary.json` 里对应条目的 `status` 改为 `decided`、补上 `translations`。

**注意别指望 `--update-baseline` 帮你收尾。** `proposed` 存在的理由正是「已知有存量不一致」，改成 `decided` 的那一刻这些告警会变成阻断违规；而 `--update-baseline` 只删不加，遇到 baseline 里没有的指纹会直接拒绝。所以裁决时只有两条路：要么把命中逐条读语境改掉，要么先人工把已 review 过的指纹写进 `i18n/glossary-baseline.json` 冻结存量，之后再用 `--update-baseline` 做修剪。

### Accessories

设置 → 键盘快捷键里，尚未检测到的硬件输入设备（Work Louder 键盘、Xbox 手柄等）收在这一栏。已插入的设备单独成卡，不进这一栏。与 device-link 的「设备／设备互联」不是同一概念。

### Account pool alias

伙伴选择器等界面在已并入订阅账号池的历史连接名称后显示此标识，用于辨别同名独立连接。pool 指供应商内参与分配的订阅账号池，与可组合多个来源的供应商组（provider group）有别。

### Additional fees

任务中主对话之外的额外模型费用，按模型和调用渠道汇总；用户于 2026-10-30 选定中文名称。

### Agent network

agent-net 的产品名：所有用 Cindy 登录的 App 和硬件组成的互联网络。代码与文档里的 agent-net 是工程名，不出现在 UI 文案。

### API Price Estimate

用户为自有 API、OAuth 或订阅通道维护的本地 token 单价估算；只影响 Cindy 的用量价值估算，不代表供应商实际账单，也不覆盖 Cindy AI Gateway 的服务端实售价。先登记为 proposed，待产品术语评审后固化。

### Global region

企业认证与业务服务所在区域的用户可见名称，用于组织登录检测到 Global 服务区域时的确认文案；它描述连接的服务区域，不是对当前安装版本的标签，也不同于项目配置里的 generic global scope。先按现有四语文案登记为 proposed。

### Mainland China

企业认证与业务服务所在区域的用户可见名称，用于组织登录检测到中国大陆服务区域时的确认文案；它描述连接的服务区域，不代表当前安装的是中国大陆版。先按现有四语文案登记为 proposed，避免后续出现“中国区／国内区／China region”等多套说法。

### Auto-review

Auto-* 前缀家族合并裁决（与 Auto-connect / Auto-added / Auto-learning 一并）：形态钉死「Auto- 大写 A + 连字符」。数据源 settings.auxiliaryModels。

### Automatically unlock computer

远程桌面操作菜单的安全设置；仅用于可选的本机保存密码自动解锁。

### Trigger mode

自动化何时运行的选择：定时、手动或 Webhook。独立于执行方式（AI 任务或脚本），用户于 2026-11-04 选择此交互方向。

### At a glance

伙伴聊天头部网格按钮打开的浮层：电脑、近期任务、输出内容三块（2026-11-08 起待办块随伙伴 V2 移除；docs/product-rules/cindy-bots-runtime.md「伙伴近况」）。取代已下线的右侧栏「工作台」标签；只指这个伙伴浮层，不泛指任务列表或其它面板。先登记为 proposed，待 Chris 实机试用后再定。

### reply (the bot's public post on X)

Cindy 在 X 上发出的那条公开回复。zh-CN 取「回帖」以强调它是**一条公开帖子**而不是私聊消息——这正是 X 与 Slack / Telegram 的性质差异, 也是风险告知的核心。与「消息」区分开: 后者按 task-and-conversation-naming 只用于任务内的单条往来。proposed 同上。

### Security check

登录邮箱发码前的 CAPTCHA(Cloudflare Turnstile)挑战。中文用「安全验证」(腾讯/阿里系产品的通行叫法,2026-08-19 用户反馈弃用「人机验证」;与「验证码」= verification code 消歧——后者已被 login.codePlaceholder 占用指 6 位数字码);en 用 Security check 而非品牌词 Turnstile 或缩写 CAPTCHA。消费处:login.captcha.* 与 login.errors.CAPTCHA_*(desktop 五语 + mobile 影子 catalog)。

### Chat workspace

用户于 2026-09-18 明确指定的存储设置名称，表示未绑定项目的新任务工作目录的分配位置。单个任务的 working directory 仍称工作目录，不改其术语。

### China

模型目录中由服务端显式 group:"china" 标记的来源分组。它描述模型或供应商来自中国，不表示相对于当前用户或发行区域的‘国内’；英文词条保持自然大小写 China，设置页分组头由统一 uppercase 样式显示为 CHINA。

### Free tier

Cindy AI 个人账号的免费会员身份标签。只在服务端明确下发 accountTier=free 时显示；paid、not_applicable 与未知状态不显示标签。

### Cindy AI · Personal

个人身份使用的 Cindy AI 显示名。按模型来源电脑的登录身份生成；不改变供应商 ID、路由或 Auto 模型名。

### Cindy AI · XD

心动企业身份使用的 Cindy AI 显示名。其他企业使用 Cindy AI · 企业名称；与 Nova 或新版网关后端无关。身份未知时只显示 Cindy AI，不猜测归属。

### Submit to Cindy

把 Cindy Make 的一项修改整理成 Pull Request 提交到官方仓库。面向普通用户写「提交给官方」，对话框说明里才出现 Pull Request；状态写「等待审核 / 已被官方采纳 / 官方未采纳」，不写 open / merged / closed。

### Make history

Cindy Make 设置中保留全部制作、修改轮次与合入记录的列表；结束制作及清理工作目录后仍可回看。

### Add back to personal version

重新应用之前明确撤销的制作改动，区别于把尚未合入的新修改首次加入个人源码。

### Saved in

Cindy Make 版本控制概览中的一行，说明个人版保存在哪里：只在这台电脑，或用户自己 GitHub 上官方仓库的公开副本（fork）。面向普通用户不写 fork，写「你的 GitHub」。

### Remove from personal version

从个人版移除单次制作已经加入的全部改动，保留其他制作与已有应用成品；底层通过新的反向提交实现，不改写 Git 历史。

### Version Control

Cindy Make 设置中用户指定的页签名称，汇总我的版本与制作历史，并提供本地合入、撤销和生成入口。

### Original Version

Cindy Make 中与个人版对应的来源应用。用户明确要求 Dev 和正式安装版属于同一个类型；Dev 只影响底层启动方式，不作为第三类版本。

### Personal Version

Cindy Make 生成的本机定制应用成品。可与原版切换并沿用同一份日常数据，与使用独立数据的隔离测试版区分。

### Cloud Cindy

指账号下运行在云上的那台 Cindy（领取、休眠、唤醒、更新，在「远程连接 → 我的设备」里管理）。它和「云端伙伴」「云端对话」不是一回事：后两者指伙伴的跨设备身份和对话存储。界面上不再用「云实例」「云端实例」。中文与 Cindy 之间留一个空格，后面紧跟汉字时也加空格，例如「云端 Cindy 上」。其他语言的译法待定。

### Main computer

云端伙伴运行的那台电脑（docs/product-rules/cloud-companions.md §3）：伙伴的 Agent、工作目录与连接只在这台电脑上，其他电脑与手机是查看和发消息的入口。手机与桌面同一叫法，伙伴设置行名、离线横幅与侧栏状态共用。英文行名用 Title Case（Main Computer），句中小写 main computer，故 checkCase 为 false。不要写成「主设备」「宿主机」或 home device（代码字段 homeDeviceId 不是界面用语）。先登记为 proposed，待桌面与手机实机走查后再定。

### Connection code

本机应用临时连接的端点定位文本，不是授权令牌；连接仍需目标 Cindy 原生确认。

### Latency

远程连接拓扑与浮层里的往返时间（ms）。

### Direct

远程连接拓扑里两台设备之间的数据路径不经中转。只用于路径，不用于「电脑直连」（remote-desktop-direct）那种连接方式名。

### Via relay

远程连接拓扑里两台设备之间的数据经中转服务转发。与「中转服务」（self-hosted-relay-service）是同一个「中转」。

### Content Update

指不更换 TestFlight 或商店安装包、可通过 OTA 下发的 JS 与资源更新。当前先采用四语直译并登记为待讨论术语，避免与整包更新或测试版本更新混称。

### Context window

模型一次请求可容纳的 token 上限。自定义 Provider 的窗口编辑字段(#386)与用量/压缩相关文案使用;空间紧的 placeholder 可缩写为「上下文 / Context / コンテキスト / 컨텍스트」+ (tokens)。

### Crash

应用异常终止。此前只出现在内部日志里, 随日志上报进入用户可见文案, 因此登记。ko 取音译「크래시」而非「충돌」——后者在韩语里更常指冲突/碰撞(如合并冲突), 会与 merge conflict 语境混读。proposed。

### Custom MCP

插件安装来源的展示文案，独立于签名与运行权限；由宿主安装事实生成。

### Database cleanup

设置 → 存储空间内主动备份、清理任务消息并压缩本地数据库的功能名称。默认只清理非活跃任务；用户确认开启可选项后，也会清理活跃任务的历史。先登记为 proposed，待实际使用后再固化。

### Detached HEAD

沿用会话顶栏分支徽标现有译法

### Release

CindyDev 内部设置中的正式业务服务器环境标签，五语固定保留英文 Release。它表示 App 当前连接哪套服务，不代表安装包发行版本、OTA 通道或 cn / global 区域；因 release 也是普通英文单词，关闭全局大小写扫描，具体 UI key 由 Mobile 定向测试约束。

### Device

device-link 里「可以选择在哪台机器上运行」这一维度，两端统一叫「设备」。desktop 的 machineSwitcher 本来就是 This device / このデバイス / 이 기기，mobile 原先用 computer 系（选择电脑 / パソコンを選択 / 컴퓨터 선택），2026-07 裁决为向 device 系对齐，与既有 device-code（设备码 / デバイスコード / 기기 코드）同口径。alsoAllowed 保留「电脑」系：指代桌面端物理机的文案（安装、导出、等待确认）换成「设备」反而不通中文，那是 desktop/PC 的意思，不是这里的目标维度。

### Device Code

OAuth 2.0 Device Authorization Grant 中由用户在另一设备验证页输入的一次性代码。当前先采用各语言直译，作为待产品裁决术语登记，避免后续界面出现“设备代码／配对码／认证码”等多套说法。

### Device Simulator

官方插件 cindy-simulator 的用户可见名称。2026-10-23 用户确认中文「设备模拟器」与英文 Device Simulator，为后续设备和平台扩展保留命名空间；名称不代表未发布的平台支持。原内置 iOS 模拟器的历史称呼不变。其余语言随迁移提示同步登记，译法整体暂保留 proposed。

### DingTalk

钉钉机器人连接的产品名称，沿用官方品牌写法；先登记为 proposed，待产品术语评审后再决定是否固化。

### Dissolve group

Irreversible group termination, distinct from archive, leave and personal list removal.

### Doubao

模型显示品牌采用官方中文名称，版本号和变体原样保留；仅用于展示与搜索，不改模型 ID 或用户保存的名称。

### embedding

文本转成的数值向量，用于语义检索。zh-CN 用「向量」而非「嵌入」——设置页的模型分组、UnifiedModelList 的能力分类既有注释都已用「向量」，「嵌入」在中文里更容易被读成动作。指模型本身时说「向量模型」，不说「嵌入模型」。插件 cindy.embed 能力与 embedding-client 的四语文案使用。

### End-to-end encryption

设备间数据在发送端加密、接收端解密，中转服务只搬运密文。当前先按四语言常用安全术语登记为待讨论，避免 E2EE、端对端加密、End-to-End 暗号化等多套可见说法并存。

### Engine

任务或伙伴设置里「跑在哪个 Agent 上」的选择（内置 Claude Code / Codex / Pi，以及通过插件提供的 ACP 插件引擎）。代码里叫 harness，但那是实现名词，普通用户看不懂；面向用户以「引擎」表达运行承载层，由插件提供的具体称「插件引擎」（见 plugin-engine）。

### Face ID verification

远程桌面操作菜单的安全设置；仅用于可选的本机保存密码自动解锁。

### Link code

官方飞书 / Lark 机器人关联时的一次性短码：网页授权不可用的用户把它私聊发给机器人完成关联，只在关联进行中出现，过期作废，不是密钥。与供应商分享的「配对码」(Pairing Code)、本机应用的「连接码」(Connection code) 是不同概念；ko 取「연동 코드」以免与「연결 코드」(Connection code) 撞名。

### Follow Up on All Sessions

（2026-11-08 起随伙伴 V2 下线，界面不再提供；条目保留以核对存量与历史文案，新文案不要再用。）伙伴设置里的开关与工作台小标：账号里只有一位伙伴负责定时看一遍所有任务（实现里叫 scheduler / 总调度，默认 Cindy 助理）。面向用户不写「总调度」「调度员」，一律用这句；在别的伙伴上打开就移过去，关闭则没有伙伴统一跟进。session 按已裁决译法写「任务 / Session / セッション / 세션」。

### Group Admin

可管理群资料和成员，但不能替伙伴所属成员授权工具或私人资料。群设置内可简称管理员 / Admin。

### Group chat

伙伴群聊：用户把 2–6 位伙伴放进一个群，用户说一句，伙伴们按规则接话（docs/product-rules/bot-group-chat.md）。群是独立对象，不是任务，也不是某位伙伴的主任务；群里的单条往来仍叫「消息」（见 task-and-conversation-naming）。英文分两层：侧栏标题与按钮用 Title Case（Group Chats、New Group Chat），句中用小写 group chat——故 checkCase 为 false。zh-CN 短句里可简称「群」（群名称、群设置）。与企业微信「群机器人」（wecom-group-bot）等 IM 平台的群概念无关。先登记为 proposed：第一阶段刚落地，等 UI 走查后再定。

### Group Cindy

每个服务器群自带的那位 Cindy 成员（docs/product-rules/bot-group-chat.md 第 9 节，2026-11-12）：谁 @ 它就在谁自己的电脑上替他做事，不属于任何人，也不是个人伙伴。名字各语言都叫 Cindy，群管理开关与说明里用「群里的 Cindy」。点名列表行尾的角色标签用「群伙伴」（Group buddy），个人伙伴用「伙伴」。先登记为 proposed，等 UI 走查后再定。

### Main Chat

伙伴群聊的主时间线（产品规则里也称「主群」），与话题相对。中文 UI 写「群聊」（如「同时发到群聊」「贴回群聊」），不写「主聊天」——「聊天」是 Chat 条目的禁用译法。贴回指把话题回复以引用形式发到这里，原回复不移动。

### Group Nickname

仅在单个群中显示的名字。为空时使用账号显示名；不覆盖个人资料名字或稳定身份。

### Group Owner

Chat Server 的群角色，可由人或伙伴担任；不要与伙伴所属成员或分工负责人混同。群设置成员行英文可简写 Owner。

### AI reply mode

A teammate replies on behalf of a group member. Chinese name approved as AI 代答模式 on 2026-10-29; internal personal-mask identifiers remain unchanged.

### Group Strategy

供应商组为新任务选择组内电脑的规则：最少占用、轮询、按顺序、按权重。读得到 Claude Code 或 OpenAI 订阅用量时先按配额筛（2026-10-21 起比「剩下的配额 ÷ 剩下的时间」，最急的先用），组策略只在差不多急的几台里挑。只决定新任务分到哪台，正常运行的任务不因均衡迁移。

### Thread (in a group chat)

伙伴群聊里挂在某条消息下的子讨论（服务器的 Thread）。zh 取「话题」：入口叫「创建话题」，有回复后叫「查看话题」，面板标题「话题」；话题里的单条发言仍叫「回复」（回复这条消息、发送回复），不要全局替换。它不是任务：已裁决的 Thread→任务 指产品内的 session，这里是群消息的分支讨论，与「引用回复」（quote-reply）不同——引用回复留在当前时间线。2026-10-13 Dash 提出「现在的回复改名叫创建话题」，先登记为 proposed 待走查后定。

### Harness

用于任务筛选、搜索筛选，以及用户确认并公开提交 Issue 时显示承载当前 Agent 的运行框架。五语暂统一保留英文 Harness；具体值固定使用 Claude Code、Codex、Pi、ACP（插件执行引擎）的公开全名，不使用 cc/cx/pi 等内部缩写。

### Hunyuan

模型显示品牌采用官方中文名称，版本号和变体原样保留；仅用于展示与搜索，不改模型 ID 或用户保存的名称。

### Input Handoff

Agent 遇到需要用户填写的界面（选择、文本、密码、验证码、授权）时，由宿主读出当前一步，用户在本机或远程设备上填写，值只交给宿主、不进模型与记录。不是远程控制。

### Invitation Code

共享任务加入表单中由房主提供、访客输入的代码；用户要求明确称为邀请码，避免被理解为任意邀请文本。

### iOS Simulator

Apple Simulator 的用户可见名称，也用于原内置 iOS 模拟器的历史与下线说明。Cindy 已移除内置查看器能力；替代插件 cindy-simulator 使用独立术语 Device Simulator。iOS 保留官方大小写；中文使用「模拟器」，日语使用「シミュレータ」，韩语使用「시뮬레이터」。译法仍为 proposed。

### Lead

Orca 协同角色名，与 Worker 成对。五语统一保留英文 Lead，不译成 Leader / 主控 / 主导 / 队长。这里只钉大小写形态：首字母大写 Lead。存量文案里仍有小写 lead（如 lead session），先登记为 proposed，待与 Worker 一并固化。

### Left navigation

主窗口左侧放任务与「自动化」「插件」「伙伴」等一级入口的那一栏。插件主视图入口的开关称「导航入口」（Navigation Entry），用来与右侧放插件面板、浏览器、终端的「右侧栏」（right sidebar）区分，所以涉及这个入口的文案写左侧导航，不再写笼统的「侧边栏」。韩语依国立国语院标准外来语表记写 내비게이션，不写 네비게이션。英文句中小写 left navigation，故 checkCase 为 false。先登记为 proposed：其他位置仍有「侧边栏」泛指左栏的存量文案，待统一清理时再裁决。

### Local model

用户机器上运行的开源权重模型（经 Ollama / LM Studio 等本机 runtime）。刻意不用「本地模型」——「本地模式」已废弃，指未登录 Cindy 账号；「本机」强调权重和推理都在用户这台电脑上。设置页本机模型分组、Ollama 详情副标题使用。proposed：等本机模型入口上线后再固化。

### Local

用于 Desktop 本机范围标签。translations 中带任务／セッション／세션 的译法仅用于侧栏任务范围标题 ccAgent.sidebar.scopeLocalSessions；设备菜单、新建任务按钮和设备分组标题使用 alsoAllowed 中不带任务的设备标签译法，不可互换。英文统一使用 Local，表示当前电脑或其上的任务；其他语言保留各位置现有表达。不表示本地模型、离线模式或未登录状态，也不约束其他语境中的 local。

### Mac Login Password

远程桌面原生密码表单中的 macOS 系统账户密码，区别于 Cindy 账号密码；密码不经过 JavaScript。

### Dynamic Island

Apple 的灵动岛（新款 MacBook Pro 摄像头挖孔处），沿用 Apple 各地区用语，繁中按 Apple 台湾用语作「動態島」。Cindy 自己的顶部任务面板已改名为任务胶囊 / Agent Notch（见 agent-notch），「灵动岛」只指 Apple 的；设置页分区标题也用这个词，统称两者所在的一页。

### Live Activities

Apple 的实时活动（ActivityKit）。沿用 Apple 各地区官方译名；Cindy 只以此展示任务状态，不作为自有功能名。

### Black Cat

灵动岛角色皮肤名(设置页「图标皮肤」列表)。角色本体是黑猫形象,四语先采用直译并登记为待讨论,避免后续界面出现「ブラックキャット / 블랙캣」等音译与直译混用。

### Merge conflict

GitHub PR / GitLab MR 的合并冲突。数据行标签为 Merge / 合并，状态值为 Conflicts / 有冲突；与检查失败及应用崩溃区分。

### Read

群聊里「别的成员已经看过这条消息」的状态（消息气泡下的双勾、「N 人已读」）。与「Read」作动词（读取文件）无关；只用于消息读取状态。

### Migration Assistant

新电脑从同账号的其他电脑复制插件、技能与设置的功能名（设置 → 通用），用户 2026-10-20 定名「迁移助理」。ja / ko 参照系统同类功能的常见叫法；登记为 proposed，待术语评审。

### Mivo Library

#5929：引用目录系统项沿用 Mivo 品牌，仅本地化展示；通用 library 能力的品牌命名仍待维护者裁决。

### Audio Generation

V4 模型类型 audio_generation，包含通用声音生成；与 audio_speech 语音合成分别展示。

### Compression

issue #882：模型管理/新对话选择器的分类标签，对应网关的文档压缩类模型（如 ai-gateway-doc）。此前被硬编码为笼统的 other 分类。

### Decision

模型分类 evaluation 对应 Decisions 接口，不进入 Agent 对话模型清单。日文沿用 Jev 开发者项目中的意思決定モデル，韩文沿用 IBM 韩文文档与 KAIST 文献中的 의사결정 모델，分类标签省略模型。

### Realtime Audio

issue #882：模型管理/新对话选择器的分类标签，对应 Gateway mode=realtime 的实时多模态模型（如 gpt-realtime-2、gemini-omni-flash-preview）。

### Speech to Text

issue #882：模型管理/新对话选择器的分类标签，对应 Gateway mode=audio_transcription 的语音转写/ASR 模型（如 gpt-4o-transcribe）。

### Text to Speech

issue #882：模型管理/新对话选择器的分类标签，对应 Gateway mode=audio_speech 的语音合成模型（如 elevenlabs/eleven_v3）。原先与语音转写、实时音频混在一个笼统的「音频语音」分类里，本次拆分为独立类型。

### Model Group

早期界面名（docs/product-rules/model-groups.md），后整体改称「智能路由」（Smart routing），2026-12-07 起其下两类正式定名为「智能模型」（Smart model，见 smart-model）与「智能供应商」（Smart provider，见 smart-provider）。与「供应商组」不同：供应商组为一个供应商选电脑，智能路由为用到它的任务选来源。

### Model ID

用户确认并公开提交 Issue 时展示本轮在 Cindy 中冻结的模型标识。五语暂统一保留技术名称 Model ID，避免与可翻译的模型显示名混淆。

### Native API

模型目录维护的权威协议；独立于各 Harness 的实际接入配置。设置面板用于简短对比原生支持与兼容模式。

### Upstream APIs

模型设置「引擎支持」顶部只读列出当前来源为该模型提供的全部接口（Messages / Responses / Chat Completions / Google Gemini），替代旧的单值「原生协议」。上游提供的接口按原生使用，只有 Cindy 本地转换才标兼容模式（2026-10-30）。

### Publish Plugin

当前登录账号向公开市场发布插件、查看发布情况与发布记录的页面，个人和组织成员均可使用；区别于本机已安装插件和旧企业我的发布。

### New connection view

「远程连接」页里切换到拓扑形态的开关名；按设备保存、默认关。

### New project location

存储设置名称（#8259）：在任务里「新建项目…」时项目文件夹的上级目录。未设置时按已登记项目最常见的父目录推荐，否则为 ~/Projects。与「对话工作区」（不绑项目任务的工作目录分配位置）是两个设置。

### Nightly learning

（2026-11-08 起随伙伴 V2 下线，界面不再提供；条目保留以核对存量与历史文案，新文案不要再用。）伙伴的内置例行任务：到点（默认每天 3:30，可改每周一 3:30）回看上次之后和用户的对话，整理伙伴自己的记忆与技能（合并、拆分、停用、把反复出现的做法转正为技能），每条改动可撤销；没有新对话时不调用模型（docs/product-rules/bot-routines.md「内置夜间学习」）。英文句中小写 nightly learning，故 checkCase 为 false。只出现过一次、等待再次出现的做法叫「在观察的做法 / approaches being watched」，不叫候选技能。先登记为 proposed，等 UI 走查后再定。

### Not signed in

跳过登录后应用内的账号状态名（侧边栏账号胶囊、设置页资料卡、语音服务提示，以及 main 侧不走 locale 的 model-visible 文案——已知 mcp-integrations/ghost.ts 的 GHOST_NOT_FOUND tool result，它会被模型读到并可能回显进对话，#907 review 补上）。**约束范围不限于 locale JSON**：guard 只扫 locale 文件，这类硬编码文案要人工找（见 engineering-conventions §5.1「Slack / IM 侧的文案不在任何 locale 文件里」同类问题）。2026-07-29 产品口径：面向用户只说「未登录」，不再叫「本地模式」——后者听起来像另一种服务端连接方式，实际只是没有登录 Cindy 账号。「本地」仅用于描述数据落在本机（如资料卡副文案「数据仅保存在本机」），不作为状态名。代码内部标识（AuthState mode='local'、authEnterLocal IPC、data owner）不受本条约束，仍用 local。en 侧统一走 not signed in 一种说法（含 settings.userProfile.local 的 exit / exitFailed 两条当前无引用的文案：the not-signed-in state），不与 unauthenticated 混用——PR #907 review 指出过同一状态两种英文说法会让日后启用这些文案时 UI 自相矛盾。status 仍为 proposed：Not signed in 作为状态名尚未与设计侧正式过一遍。

### Organizer

伙伴群聊里负责出安排、改安排的那位成员（docs/product-rules/bot-group-chat.md §7.1）：群设置里指定，未指定或已不可用时由成员顺序里第一位可用的伙伴担任。英文**不得**写作 Lead——Lead 是 Orca 协同的角色名（见 lead 条目）。标签与按钮用 Title Case（Organizer、Make Organizer），句中用小写 organizer，故 checkCase 为 false。先登记为 proposed：第二阶段刚落地，等 UI 走查后再定。

### Overview

插件页二级 tab 的总览入口，承载已安装与推荐内容，与「我的发布」并列。该词不重复页面标题「插件」，并保持弱于一级 Plugin / Skill pill 的层级。

### Pairing Code

供应商分享申请的 4 位数字，只在受邀者「等待同意」界面与分享者审批弹窗 / 管理页待处理一栏出现，供双方核对是同一个人；不是密钥，不参与鉴权。与 OAuth 的 Device Code（设备码）是不同概念。

### Passkey

WebAuthn 可发现凭证的用户可见名称，采用 Apple、Google 与 Microsoft 平台常见译法；先登记为 proposed，待产品术语评审后固化。

### Performance Trace

用户按需录制 Cindy 性能现场的诊断入口；完整轨迹留在本地，结构化报告经用户提交。

### Personal WeChat

个人微信连接在设置页中的产品名称；先登记为 proposed，待产品术语评审后再决定是否固化。

### Pin

右侧栏插件面板页签的图钉:钉住 = 面板在所有对话中保留。动词对:Pin=钉住 / Unpin=取消钉住。2026-07-31 随图钉功能提出,待裁决。

### Publish anonymously

个人插件的公开署名开关，默认开启，原作者可随时修改；不改变固定账号归属，关闭后展示提审时保存的昵称。

### Community

插件公开来源下的社区发布者身份标识，与官方并列；用户于 2026-11-09 确认设计。社区作者继续不公开署名；不表示个人私有市场或运行时信任。

### Plugin engine

通过插件（manifest v3 harnesses / ACP 协议）接入 Cindy 的任务执行引擎（如 Antigravity、DeepSeek Harness），在「设置 → 模型供应商」与模型选择器中作为一类独立供应商与执行引擎呈现（docs/product-rules/plugin-engines-and-models.md）。不要与「插件路由模型」（仅本机新任务草稿里发首条消息前路由真实模型的 models.types: ['route']）混为一谈。

### Main view

Plugin 声明的应用级完整页面能力；区别于会话内 Panel。V1 由 Cindy 侧边栏入口打开，manifest/代码标识固定为 main-view。

### Manual

插件随包提供、由 ghost_manual 按需读取的渐进披露长文资料。它不是权限项，也不等同于插件随包的 Agent Skill；先登记为 proposed，待插件作者与用户实际使用后再固化。

### Locally installed

插件安装来源的展示文案，独立于签名与运行权限；由宿主安装事实生成。

### Third-party source

插件安装来源的展示文案，独立于签名与运行权限；由宿主安装事实生成。

### Unknown source

插件安装来源的展示文案，独立于签名与运行权限；由宿主安装事实生成。

### Visibility

企业插件对哪些成员可见：全部成员，或指定部门、成员、邮箱；发布确认屏和企业插件详情使用。与壁纸可见度（wallpaper-visibility）无关。

### Audio

模型报价中的收费项类别，不是计价单位；用于类别名及类别与输入、输出、缓存读写的组合名称。

### Image

模型报价中的收费项类别，不是计价单位；用于类别名及类别与输入、输出、缓存读写的组合名称。

### Text

模型报价中的收费项类别，不是计价单位；用于类别名及类别与输入、输出、缓存读写的组合名称。

### Video

模型报价中的收费项类别，不是计价单位；用于类别名及类别与输入、输出、缓存读写的组合名称。

### Duration

模型价目表的时长收费项：Duration Input / Duration Output；不是请求耗时。

### Privacy screen

Cindy 用来代替锁屏的遮罩：盖住本机屏幕，有人碰电脑就转系统锁屏，AI 在后面继续工作。用于离开时、远程控制中和远程结束后三种场景（docs/product-rules/privacy-screen.md）。取代旧称「电脑防窥」「防窥遮罩」「黑色遮罩」；不是系统自带的锁屏，也不是显示器防窥膜。

### Process

OS 进程语境(资源用量面板、浏览器 guest 进程、终端)。注意与 Thread→任务(消息流语境)区分:资源用量面板刻意不展示 OS 线程数,避免「线程」撞上 Thread 的既定裁决;若未来要展示,需为 OS thread 立同形异义条目再谈。

### Computer Group

某台电脑上某个供应商的一组运行位置：本机、我的其他电脑、通过分享链接加入的电脑（docs/product-rules/provider-groups.md）。这个供应商的使用都按组的选法选一台组内电脑运行 Agent。2026-11-26 起面向用户叫「电脑组」（原「供应商组」，代码与协议字段 providerGroup 不变）：与「智能路由」（挑来源）、「订阅账号」（挑账号）一起，三个名字各说各挑什么。不单用「分组」，避免与模型列表和设置页的模型分组混淆；组里的电脑称「组内电脑」。

### Provider Sharing

把自己电脑上的某个供应商分享给其他 Cindy 账号使用(docs/product-rules/provider-sharing.md)。中文一律用「分享」，不用「共享」——「共享」留给共享任务，两者是独立的授权关系；ja / ko 两个功能都自然译作「共有 / 공유」，靠「プロバイダー / 제공자」与「セッション / 세션」区分。界面上「管理分享」「分享 {供应商}」「分享给我的供应商」都属于本词。

### Quote reply

伙伴群聊消息操作：在当前时间线发一条带被引用者与原消息摘要的新消息，不创建话题（group-thread）；被引用的原消息作者是仍在群中的伙伴时，宿主自动将该伙伴加入接收人，与显式点名去重。引用正文中的名字不产生额外接收人。输入框上方的待发引用用「引用 {name}」，取消叫「取消引用」。与任务里「选中文字引用」（chat quote）是不同功能。

### Read by sentence

伙伴语音设置：默认在最终答复生成过程中按完整句子提前朗读；关闭后等待完整回复。需要回复后处理或无法识别最终答复阶段时延后。

### Region badge

桌面登录页标题旁的品牌红胶囊（DESIGN.md §16.3），指徽标这个 UI 元素本身。徽标上的标签值另立条目（region-code-cn / region-code-dev）——本条 en 为 Region badge、各语言译文均非英文原词，caseStandardFor 天然返回 null，所以本条约束不到标签值，也无需写 checkCase。作为待产品裁决术语登记：尚未拍板是否改为可译文案（如「中国大陆版 / Mainland China」），先登记以免后续界面自造“国内版／中国版／开发版”等多套说法。

### Remote computer

用户可见文案用具体对象说明连接与操作，避免被控端、被控电脑等实现术语；指当前电脑时用这台电脑，指保存密码的位置时用此设备。

### Remote desktop

同账号手机查看和操作电脑真实桌面，独立于 Cindy 内部设备控制授权。

### Run in background

远程桌面的持续开关，用户已确认中文名。离开页面或切到后台时以小窗继续显示，回到全屏后仍保持开启；不是任意后台任务或强制退出后继续运行的承诺。其他语言译名登记为 proposed。

### Direct to computer

远程桌面传输状态，桌面端沿用手机端现有用语。表示画面不经过中转服务器；直连也可能穿过公网 NAT，不能据此标成内网直连。

### Display & Sound

Remote desktop panel containing picture and audio settings; icon-only toolbar trigger.

### Lock screen control

Windows 远程桌面设置中的系统服务授权能力；不表示支持开机前解密或无人登录。

### Native resolution

Remote display mode reported as native by the host OS; distinct from current and recommended. Compact option badge: Native / 原生.

### Picture in picture

Remote desktop display controls; resolution changes the host display, small window uses system picture in picture.

### Computer resolution

Remote desktop display controls; resolution changes the host display, small window uses system picture in picture.

### Server screenshot relay

远程桌面退回通过现有设备连接逐张传送截图的方式，桌面端沿用手机端现有用语，避免仅写兼容模式而隐藏实际传输方式。

### Take over connection

Explicit user action that replaces the current remote desktop viewer; never used for automatic recovery.

### Server video relay

远程桌面使用服务器中转实时视频，桌面与手机沿用同一用语；区别于逐张截图传输。

### Remote device

远程连接、任务与设备列表中的另一台设备；明确是电脑时优先说远程电脑。不要把本地浏览器内部控制器称为远程设备。

### Repository

Git 等版本库（GitHub / GitLab 仓库、Hugging Face 仓库）。插件安装确认里自定义市场的来源行写「仓库 host/owner/repo」。现有文案以表中译法为主；zh-TW 与 zh-Hant-x-lzh 的插件市场来源说明里另有「倉庫」，ko 的插件市场说明里另有「리포지토리」。先按现有多数译法登记为 proposed，待术语评审后统一。

### Activity Monitor

独立窗口/兼容页签,展示本机进程 CPU/内存并可终止 Agent 进程。不可叫「任务管理器」——Session→任务 已 decided,会被读成管理左侧任务列表。不叫「用量」——会和 token / 账号 Usage→用量 混淆(#3183)。「资源监视器」是窗口标题,看的是本机资源占用,不是输入监控;输入监控权限仍用「监听权限」。

### Role name

Orca Worker 创建卡上的命名字段。它只是派活用的名字，不改变 Agent、模型、权限或能力。先登记为 proposed，避免「角色 / 名称 / Role」多套说法并存。

### Routine

伙伴的长期指令，可由多个时间或事件条件触发；沿用 Chris 提供的 Grok Bot 界面用语。2026-11-08 起伙伴 V2 的定时工作改为项目里的普通自动化，例行任务的管理界面已下线；条目保留以核对存量文案与 V1 运行任务的历史显示，新文案用「自动化」。

### Trigger

例行任务的时间或事件触发条件（例行任务 2026-11-08 起随伙伴 V2 下线，见 Routine 条目）。

### Run records

日志上报文案里对「App 自身运行日志」的用户可见说法。刻意不直接叫「日志」: 设置页同屏已有「日志目录」「Debug 日志」两处指本地文件, 而这里要表达的是被上报的那部分内容(基础设施运行记录, 不含对话)。proposed: 与「日志」的分工尚未产品裁决。

### Scrolling Screenshot

2026-10-26 用户指定截图功能统一称为滚动截图，突出滚动操作，不再使用长截图作为功能名称。

### Relay service

远程连接设置里选择设备之间经 Cindy 官方中转，还是用户自己的中转（这台电脑当中转 / 加入别的中转）。官方一侧称「Cindy 官方中转」（Cindy relay）。方案见 docs/self-hosted-relay-plan.md。

### Mute notifications

任务右键菜单里的通知开关，是普通句子不是品牌词，故 checkCase 为 false。开关两态成对出现：未静音时显示「消息免打扰」（点了就静音），已静音时显示「允许消息通知」（点了就恢复）；英文对为 Mute notifications / Allow notifications。与设置里的全局通知开关（ccAgent.settings.notifications）区分：这个是单个任务的。中文不用「免打扰模式」「静音」。「允许消息通知」是反面文案，未列入 translations，待五语用例变多后一并裁决。

### Share Link

供应商分享的一次性链接：生成后 5 分钟内有效、只能使用一次。与共享任务的「邀请链接 / 邀请码」是不同的东西，不要混用。

### Share Request

受邀者打开分享链接、确认后发给分享者的请求；分享者「同意分享 / 拒绝申请」。受邀者可以「撤回申请」。

### Shared Session

远程连接的多人版本，按单个任务共享完整上下文和同一 Agent，不作为独立会议产品。

### shortcut listener permission

macOS TCC 的 kTCCServiceListenEvent(系统设置里叫「输入监控」)在 Cindy 内的对外称法。产品侧只按用途讲: 这个权限只服务语音输入快捷键的监听, 不讲系统实现, 所以 zh-CN 沿用设置页权限项已有的「监听权限」(settings.voiceInput.permissions.inputMonitoring.label), 不引入「输入监控」这个直译——后者听起来像 Cindy 在监控用户的全部输入, 与实际能力(只识别快捷键按键组合)不符, 反而制造隐私误解。禁用项都挂 whenEn 条件: 要引用 macOS 系统设置面板名本身时那是 OS 的 UI 名称, 不受本条约束。四语的比喻不统一(en listener / ja 監視 / ko 감지)是现状登记而非裁决——各语言内部一致但跨语言不同, 保持 proposed 等产品拍板, 先把清单摆出来防止继续在 listener / monitoring / detection 之间漂移。

已确定禁用：`输入监控（仅当英文含 shortcut listener permission）`（zh-CN）、`入力監視（仅当英文含 shortcut listener permission）`（ja）、`입력 모니터링（仅当英文含 shortcut listener permission）`（ko）

### Side chat

在右侧独立提问，继承主任务已完成的上下文；追问不自动写回主任务。

### Skip Sign-In

登录页免账号入口的动作名（面板内文字按钮 + 登录服务不可用时的 error 步逃生按钮，#697 起取代原游客圆钮）。与 not-signed-in 成对：动作叫「跳过登录」，进入后的状态叫「未登录」。历史说法「本地模式」「游客登录」已废弃——前者暗示另一种服务端连接方式，后者在本产品里没有对应的 guest 账号概念（代码里 GuestRoute 等内部标识不受本条约束）。先登记 proposed：en 的 Title Case 形态（Skip Sign-In）与本仓其它按钮的句首大写风格不一致，待随登录页文案统一时裁决。

### Smart routing

Codex Subagent 的可选扩展调配开关。默认关闭以保留 Codex 原生 Sol/Terra 调配；开启后允许 Codex 从 Cindy 已连接的更多模型中按任务选择。

### Speech speed

伙伴语音设置的合成语速；按伙伴保存，通话朗读、消息朗读和试听共用。区别于播放器倍速和语音输入停顿时间。

### Header

任务 PR/MR 关联展示的顶栏。沿用 ccAgent.gitContext.pr.manage.pin/hint 的既有译法；区别于系统窗口标题栏。

### Inbox

按状态整理任务的列表模式，由任务栏右上角按钮切换；分区为待处理、进行中、稍后处理、已处理。

### Pending

收件箱模式的第一个分区：需要用户处理的任务（新结果、等待回复、未归档的普通任务）。

### Processed

任务列表底部已归档任务分区的名称，沿用归档生命周期。

### Indefinitely

稍后处理的无限期选项。没有到期时间，手动取回或新输入（含自动化触发）提前唤回。

### Snoozed

任务暂时收起，到期回到当前执行状态对应的分区，不停止 Agent。

### Tag

任务列表的 Finder 式颜色标签；仅标识任务，不改变运行状态。用户已确认显示为重叠色球，整合现有任务菜单，当前不增加筛选入口。

### Core skill

伙伴能力页的第一组：所有伙伴相同、常驻、随 Cindy 更新、不能关闭或修改的编排技能（内部名 teammate-guide；docs/product-rules/cindy-bots-runtime.md §6「伙伴技能分层」；2026-11-08 起 V2 伙伴的用户主对话不再挂载它）。不叫「基础技能」「基座」。先登记为 proposed，等 UI 走查后再定。

### System skills

（2026-11-08 起随伙伴 V2 下线，界面不再提供；条目保留以核对存量与历史文案，新文案不要再用。）伙伴能力页的第二组：待办、例行任务、工作台与跟进，默认开启，用户可按伙伴单独关闭；关闭时提示词、工具与后台动作一起停（同上）。不叫「内置技能」，以免与本机内置技能混淆。先登记为 proposed。

### Todo

（2026-11-08 起随伙伴 V2 下线，界面不再提供；条目保留以核对存量与历史文案，新文案不要再用。）伙伴独立事务清单，含交办与获准信息中的主动发现；项目、执行任务与PR仅可选关联。不替代Session任务生命周期。V2 把未完成事项写进伙伴项目的 CARRYOVER.md；旧消息里的 Todo 引用照常渲染。

### Terms of Service

与 privacy-policy 成对的法律文件名，取自现有 termsOfServiceLabel 与 login.consentDialog.body。登录协议行与协议弹窗标题是单行槽（DESIGN.md §16.2），带两个全称的句子超出预算，所以这两处只缩写本条（privacy-policy 保持已裁决全称）：协议行 fr「CGU」；弹窗标题 es「Términos」、fr「CGU」、de「Bedingungen」、pt「Termos」（#8188 / #8181）。弹窗正文与设置页仍用全称。待裁决：这些单行槽简称（尤其 fr 用「CGU」还是其他写法）。

### Thread

按语境分四类：①指产品内那个条目 → 跟随 session 叫「任务」（2026-07-31 随 session 改名一并更新）；②Codex 外部概念 → 保留 thread；③GitHub PR review thread →「review 评论」；④比喻用法 "persistent work thread" → 改写为「持续推进的工作」。「线程」一律禁用。

已确定禁用：`线程`（zh-CN）、`執行緒`（zh-TW）

### Ungrouped

模型目录中没有可信厂商 group、但仍可用于对话的兜底分组。它不推断产地或厂商；服务端补充明确 group 后模型会自动归入对应分组。与不能用于对话、沿用原短名称的 Other（其它）分开。

### Upload code

客户端日志上报后返回给用户的短标识, 用户报障时口述给我们。zh-CN 取「编号」而不是「码」——它是一次上报的检索标识, 不是验证码或错误码, 「上传码」容易被读成验证码。proposed: 日志上报是新链路, 等实际排障流程跑一段后再固化。

### Usage Balancing

原 Claude 订阅供应商组的分配策略。2026-10-15 起配额排序对所有组策略生效（2026-10-21 起比「剩下的配额 ÷ 剩下的时间」，最急的先用），设置里不再单列此选项，旧组存的此值按最少占用挑；不迁移正常运行的任务。

### Use my browser logins

设置 → 自动操作里，把系统 Chrome / Edge / Brave 当前 profile 的 cookie 与保存的密码快照到 Agent 专用浏览器。不是接管日常窗口。不要译成 real profile / 真实配置文件。

### Voice dictionary

语音输入的用户自定义术语表(人名、产品名、代号与其常见误识别写法),在同账号的电脑之间自动同步、手机只读查看。当前先采用四语直译并登记为待讨论术语,避免与「自定义词典」「术语表」「用户词库」等说法混用。

### Voice Mode

桌面伙伴一对一的连续语音交互方式；停顿发送、最终回复朗读和插话，沿用伙伴主任务。

### Voiceprint

语音输入「识别我的声音」录入的本人声音特征，只存在本机、不同步。可写「录入声纹」「删除声纹」；不要写成声音指纹、声音模板。

### Wallpaper

Desktop appearance setting for an in-app visual background layer.

### Wallpaper Blur

仅使应用壁纸柔化，不模糊文字或控件；0 为关闭，按用户选择应用于静态图片和视频。

### Wallpaper Visibility

壁纸背景层的实际可见程度，0% 隐藏，100% 原样显示；不改变文字或控件的不透明度。

### WeChat

个人微信连接的产品名称，沿用微信官方品牌写法；先登记为 proposed，待产品术语评审后再决定是否固化。

### WeCom

企业微信官方英文品牌名，用于智能机器人和群机器人能力；先登记为 proposed，待产品术语评审后再决定是否固化。

### WeCom group bot

企业微信群 Webhook 单向通知能力的名称；先登记为 proposed。

### WeCom Intelligent Bot

企业微信 WebSocket 长连接双向 IM 能力在设置页中的名称；先登记为 proposed。

### withdraw (a reply)

用户在 X 上让 Cindy 删掉它那条公开回帖的动作：原提问者在目标回帖下回复 `@askmycindy /delete`，正文中须手动带上 @askmycindy。中文说明也可展示 `/删除`，但命令本身不翻译为 `/刪除`。zh-CN 取「撤回」而不是「删除」——「删除」在本仓已大量用于删任务/删会话/删文件, 而这个动作的对象是「已经发出去的公开内容」, 与 IM 里的消息撤回同义。刻意登记为 proposed: X 撤回是新功能(server PR #288 / client 侧告知), 五语只有这一处用例, 等更多用例出现后再定 decided。

### Work split

伙伴群聊第二阶段：负责人把一件事分成几步派给群里的伙伴，用户点「开始」后伙伴一位接一位做，每做完一步停下等用户点「继续」（docs/product-rules/bot-group-chat.md §7）。英文动作说法 split the work（输入框「+」菜单「安排分工」= Split the Work），名词 work split；句中小写，故 checkCase 为 false。**不得**译作「协同 / 協同 / Collaboration」（Orca 多 Agent 协同的功能名，见 collaboration 条目）、「协作」（共享任务）或「接力」。分工里的每一步叫「一步 / step」，不叫「任务」（见 task-and-conversation-naming）；负责人出的方案叫「安排 / plan」。先登记为 proposed：第二阶段刚落地，等 UI 走查后再定。

## 怎么加一条术语

1. 在 `i18n/glossary.json` 的 `terms` 里加条目，`note` 必填——写清楚**为什么**这么定，
   否则后人会反复推翻它。
2. 拿不准时先设 `status: "proposed"`，让 guard 把现状规模统计出来再讨论。
3. 跑 `pnpm i18n:glossary-doc` 重新生成本文件。
4. 跑 `pnpm check:i18n-glossary` 看新规则命中多少存量，逐条核对后清理干净。
   `--update-baseline` **只删不加**——它会拒绝登记新违规；确需冻结一批存量时
   手动编辑 `i18n/glossary-baseline.json`，让新增条目出现在 diff 里被 review 看到。
5. 把 `proposed` 提升为 `decided` 时也是这一条：`proposed` 存在的理由正是「已知有存量
   不一致」，改成 `decided` 的那一刻这些告警全部变成阻断违规。因为 `--update-baseline`
   **只删不加**，此时只有两条路——逐条读语境改掉，或先人工把已 review 过的指纹写进
   baseline，之后再用 `--update-baseline` 做修剪。

## 清理存量：不要用脚本批量替换

guard 只能告诉你「这个词不该用」，回答不了「该换成哪个」——目标译法取决于该 key 的
英文源，而 sed / 正则看不见语境。**逐条读英文源再决定**。

「额度」同时是 Balance / Quota / Credits 三个英文源的正确译法，「代理」同时是
Agent / Subagent / Proxy 的译法——无条件替换必然改错其中两类。这类词要用条件禁用
`{ text, whenEn }` 按英文源拆开，让每条规则的目标译法唯一；目标不唯一的禁用词
就是误译的温床。

还要当心外部产品的既定术语被产品术语盖掉：macOS 系统设置面板名日文是
「オートメーション」而非产品的「自動化」，照改会让用户在系统设置里找不到授权项。
这类走 `exempt`。

**误报排查**：guard 已剥离 `{{插值}}`、URL、文件名，并把连字符视作词边界
（`ssh-agent` 不会被判成产品 `Agent`）。仍需放行时用 `exempt`：完整路径精确匹配，
或以 `.` 结尾的子树前缀。同形异义（SSH agent vs 产品 Agent）走 `exempt` 并在 `note` 里写明。

