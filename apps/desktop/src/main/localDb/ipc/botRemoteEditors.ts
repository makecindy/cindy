import { serializeModelRoutes } from '@cindy/maker-shared/model-route';
import { parseRemoteBotModelChain, type BotModelRoute } from '../../../shared/botModelChain.js';
import { createHash } from 'node:crypto';
import { resolveRemoteText, type RemoteActionDescriptor, type RemoteActionInvokeResponse, type RemoteLocalizedText, type RemoteResource } from '@cindy/device-link';
import type { BotRemoteSettingsDeps, createBotRemoteSettingsResource } from './botRemoteSettingsResource.js';
import type { RemoteResourceHostContext } from '../../device-link/remoteResourceRegistry.js';
import type { BotSkillDetail } from '../../../shared/botSkill.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { createBotRemoteMemoryEditor, memoryCopy, type BotRemoteMemoryService } from './botRemoteMemory.js';
import { createBotRemoteAutomationsEditor, type BotRemoteAutomationService } from './botRemoteAutomations.js';
import type { BotProjectOption } from '../../../shared/botWorkbench.js';

type Kind = 'skill' | 'mcp' | 'toolset';
type Capability = { id: string; name: string; description: string; available: boolean; joined: boolean; cindyOfficial?: boolean };
export interface BotRemoteEditorDeps extends Pick<BotRemoteSettingsDeps, 'owner' | 'assertOwner' | 'read' | 'update' | 'skills' | 'modelGroups' | 'fillModelGroups'> {
  projects?: { list(botId: string): Promise<BotProjectOption[]>; set(botId: string, id: string, linked: boolean): Promise<unknown> };
  /** Learned skills, including turned-off ones (`enabled: false`). */
  skills(botId: string): Promise<Array<{ slug: string; name: string; description: string; updatedAt: string | number; enabled?: boolean }>>;
  modelDefaults(): Promise<BotModelRoute[]>;
  create(input: { id: string; name: string; avatarImageBase64: string; locale?: string; capabilities?: { modelChainOverride: BotModelRoute[] } }): Promise<void>;
  avatar(botId: string, bytes: string, version: number, expectedAvatar: string): Promise<void>;
  skill(botId: string, slug: string): Promise<BotSkillDetail | null>;
  saveSkill(botId: string, skill: BotSkillDetail): Promise<void>;
  removeSkill(botId: string, slug: string): Promise<void>;
  /** Moves a learned skill between its enabled and disabled stores and refreshes the runtime. */
  setSkillEnabled(botId: string, slug: string, enabled: boolean): Promise<void>;
  /** The shared core Skill text as this teammate receives it. */
  coreGuide(): string | Promise<string>;
  capabilities(sessionId: string, kind: Kind): Promise<Capability[]>;
  memory: BotRemoteMemoryService;
  automations?: BotRemoteAutomationService;
}
export interface BotRemoteEditorOptions {
  /** `RemoteResourceGetRequest.query`, honored only by pages that advertise `search`. */
  query?: string;
  primitives?: readonly string[];
}
const text = (fallback: string, cn: string, tw: string, ja: string, ko: string, additionalTranslations: Record<string, string> = {}): RemoteLocalizedText => ({ fallback, translations: { 'zh-CN': cn, 'zh-TW': tw, ja, ko, ...additionalTranslations } });
export const editorCopy = {
  projects: text('Linked Projects', '关联项目', '關聯專案', '関連プロジェクト', '연결된 프로젝트', {"es":"Proyectos vinculados","fr":"Projets liés","de":"Verknüpfte Projekte","pt-PT":"Projetos associados","pt-BR":"Projetos vinculados","id":"Proyek tertaut","zh-Hant-x-lzh":"所繫之案","zh-Hans-x-lzh":"所系之案","it":"Progetti collegati"}),
  projectLinked: text('Link This Project', '关联此项目', '關聯此專案', 'このプロジェクトを関連付ける', '이 프로젝트 연결', {"es":"Vincular este proyecto","fr":"Lier ce projet","de":"Dieses Projekt verknüpfen","pt-PT":"Associar este projeto","pt-BR":"Vincular este projeto","id":"Tautkan proyek ini","zh-Hant-x-lzh":"繫此案","zh-Hans-x-lzh":"系此案","it":"Collega questo progetto"}),
  projectHelp: text('Read materials when needed. Linking does not assign sessions or start background work.', '需要时读取资料。关联不会接手任务，也不会启动后台工作。', '需要時讀取資料。關聯不會接手任務，也不會啟動背景工作。', '必要なときに資料を読みます。関連付けてもセッションの担当やバックグラウンド作業は開始しません。', '필요할 때 자료를 읽습니다. 연결해도 세션을 맡거나 백그라운드 작업을 시작하지 않습니다.', {"es":"Consulta los materiales cuando sea necesario. Vincular no asigna sesiones ni inicia trabajo en segundo plano.","fr":"Consulter les documents au besoin. Lier un projet n’attribue aucune session et ne lance aucun travail en arrière-plan.","de":"Materialien bei Bedarf lesen. Durch das Verknüpfen werden weder Sitzungen zugewiesen noch Hintergrundarbeiten gestartet.","pt-PT":"Consulte os materiais quando necessário. A associação não atribui sessões nem inicia trabalho em segundo plano.","pt-BR":"Consulte materiais quando necessário. Vincular não atribui sessões nem inicia tarefas em segundo plano.","id":"Baca materi saat dibutuhkan. Menautkan tidak menugaskan Sesi atau memulai kerja di latar belakang.","zh-Hant-x-lzh":"需時方閱資料。繫之不代接差事，亦不啟背景工作。","zh-Hans-x-lzh":"需时方阅资料。系之不代接差事，亦不启背景工作。","it":"Leggi i materiali quando serve. Il collegamento non assegna sessioni né avvia attività in background."}),
  projectRemote: text('On another computer', '位于另一台电脑', '位於另一台電腦', '別のコンピューターにあります', '다른 컴퓨터에 있음', {"es":"En otro equipo","fr":"Sur un autre ordinateur","de":"Auf einem anderen Computer","pt-PT":"Noutro computador","pt-BR":"Em outro computador","id":"Di komputer lain","zh-Hant-x-lzh":"在他機","zh-Hans-x-lzh":"在他机","it":"Su un altro computer"}),
  projectUnavailable: text('Directory unavailable', '目录暂不可用', '目錄暫不可用', 'ディレクトリを利用できません', '디렉터리를 사용할 수 없습니다', {"es":"Directorio no disponible","fr":"Dossier indisponible","de":"Verzeichnis nicht verfügbar","pt-PT":"Diretório indisponível","pt-BR":"Diretório indisponível","id":"Direktori tidak tersedia","zh-Hant-x-lzh":"目錄暫不可用","zh-Hans-x-lzh":"目录暂不可用","it":"Cartella non disponibile"}),
  projectEmpty: text('Add projects to the project list on the buddy’s computer first.', '请先在伙伴所在电脑的项目列表中添加项目。', '請先在夥伴所在電腦的專案列表中新增專案。', '先に仲間のコンピューターのプロジェクト一覧に追加してください。', '먼저 동반자가 실행되는 컴퓨터의 프로젝트 목록에 프로젝트를 추가하세요.', {"es":"Añade primero los proyectos a la lista de proyectos en el equipo del amigo.","fr":"Ajoutez d’abord les projets à la liste des projets sur l’ordinateur de l’ami.","de":"Füge zuerst Projekte zur Projektliste auf dem Computer des Freundes hinzu.","pt-PT":"Adicione primeiro os projetos à lista de projetos no computador do amigo.","pt-BR":"Primeiro, adicione projetos à lista de projetos no computador do amigo.","id":"Tambahkan proyek ke daftar proyek di komputer Buddy terlebih dahulu.","zh-Hant-x-lzh":"請先於同伴所在之機，在案錄中增案。","zh-Hans-x-lzh":"请先于同伴所在之机，在案录中增案。","it":"Aggiungi prima i progetti all’elenco dei progetti sul computer dell’amico."}),

  create: text('New Buddy', '创建伙伴', '建立夥伴', '仲間を作成', '동반자 만들기', {"es":"Nuevo amigo","fr":"Nouvel ami","de":"Neuer Freund","pt-PT":"Novo amigo","pt-BR":"Novo amigo","id":"Buddy baru","zh-Hant-x-lzh":"立同伴","zh-Hans-x-lzh":"立同伴","it":"Nuovo amico"}),
  settingsAction: text('Buddy settings', '伙伴设置', '夥伴設定', '仲間の設定', '동반자 설정', {"es":"Ajustes del amigo","fr":"Paramètres de l’ami","de":"Einstellungen des Freundes","pt-PT":"Definições do amigo","pt-BR":"Configurações do amigo","id":"Pengaturan Buddy","zh-Hant-x-lzh":"同伴規制","zh-Hans-x-lzh":"同伴规制","it":"Impostazioni dell’amico"}),
  name: text('Name', '名字', '名字', '名前', '이름', {"es":"Nombre","fr":"Nom","de":"Name","pt-PT":"Nome","pt-BR":"Nome","id":"Nama","zh-Hant-x-lzh":"名","zh-Hans-x-lzh":"名","it":"Nome"}),
  avatar: text('Avatar', '头像', '頭像', 'アバター', '아바타', {"es":"Avatar","fr":"Avatar","de":"Avatar","pt-PT":"Avatar","pt-BR":"Avatar","id":"Avatar","zh-Hant-x-lzh":"頭像","zh-Hans-x-lzh":"头像","it":"Avatar"}),
  skills: text('Personal Skills', '学会的技能', '學會的技能', '学習したスキル', '학습한 스킬', {"es":"Habilidades personales","fr":"Compétences personnelles","de":"Persönliche Skills","pt-PT":"Competências pessoais","pt-BR":"Habilidades pessoais","id":"Skill pribadi","zh-Hant-x-lzh":"所習技藝","zh-Hans-x-lzh":"所习技艺","it":"Skill personali"}),
  connections: text('Skills & Connections', '技能与连接', '技能與連接', 'スキルと接続', '스킬 및 연결', {"es":"Habilidades y conexiones","fr":"Compétences et connexions","de":"Skills & Verbindungen","pt-PT":"Competências e ligações","pt-BR":"Habilidades e conexões","id":"Skill & koneksi","zh-Hant-x-lzh":"技藝與連接","zh-Hans-x-lzh":"技艺与连接","it":"Skill e connessioni"}),
  memories: memoryCopy.memories,
  skill: text('Skill References', '引用的技能', '引用的技能', '参照スキル', '참조 스킬', {"es":"Referencias de habilidades","fr":"Références de compétences","de":"Skill-Referenzen","pt-PT":"Referências de competências","pt-BR":"Referências de habilidades","id":"Referensi Skill","zh-Hant-x-lzh":"所引技藝","zh-Hans-x-lzh":"所引技艺","it":"Riferimenti alle skill"}),
  mcp: text('Connections', '连接', '連接', '接続', '연결', {"es":"Conexiones","fr":"Connexions","de":"Verbindungen","pt-PT":"Ligações","pt-BR":"Conexões","id":"Koneksi","zh-Hant-x-lzh":"連接","zh-Hans-x-lzh":"连接","it":"Connessioni"}),
  toolset: text('Toolsets', '工具集', '工具集', 'ツールセット', '도구 모음', {"es":"Conjuntos de herramientas","fr":"Ensembles d’outils","de":"Toolsets","pt-PT":"Conjuntos de ferramentas","pt-BR":"Conjuntos de ferramentas","id":"Toolset","zh-Hant-x-lzh":"工具集","zh-Hans-x-lzh":"工具集","it":"Set di strumenti"}),
  description: text('Description', '说明', '說明', '説明', '설명', {"es":"Descripción","fr":"Description","de":"Beschreibung","pt-PT":"Descrição","pt-BR":"Descrição","id":"Deskripsi","zh-Hant-x-lzh":"說明","zh-Hans-x-lzh":"说明","it":"Descrizione"}),
  body: text('Content', '内容', '內容', '内容', '내용', {"es":"Contenido","fr":"Contenu","de":"Inhalt","pt-PT":"Conteúdo","pt-BR":"Conteúdo","id":"Konten","zh-Hant-x-lzh":"內容","zh-Hans-x-lzh":"内容","it":"Contenuto"}),
  officialInherited: text('Cindy official · Follows this computer’s settings', 'Cindy 官方 · 跟随本机启停', 'Cindy 官方 · 跟隨本機啟停', 'Cindy 公式 · このコンピューターの設定に従う', 'Cindy 공식 · 이 컴퓨터 설정 따름', {"es":"Oficial de Cindy · Sigue la configuración de este equipo","fr":"Officiel Cindy · Suit les réglages de cet ordinateur","de":"Offiziell von Cindy · Folgt den Einstellungen dieses Computers","pt-PT":"Oficial da Cindy · Segue as definições deste computador","pt-BR":"Oficial da Cindy · Segue as configurações deste computador","id":"Resmi Cindy · Mengikuti pengaturan komputer ini","zh-Hant-x-lzh":"Cindy 官方 · 隨本機啟停","zh-Hans-x-lzh":"Cindy 官方 · 随本机启停","it":"Ufficiale di Cindy · Segue le Impostazioni di questo computer"}),
  joined: text('Available to This Buddy', '供此伙伴使用', '供此夥伴使用', 'この仲間で使用', '이 동반자에서 사용', {"es":"Disponible para este amigo","fr":"Disponible pour cet ami","de":"Für diesen Freund verfügbar","pt-PT":"Disponível para este amigo","pt-BR":"Disponível para este amigo","id":"Tersedia untuk Buddy ini","zh-Hant-x-lzh":"供此同伴用","zh-Hans-x-lzh":"供此同伴用","it":"Disponibile per questo amico"}),
  largeSkill: text('Preview only. Open this skill on your computer to read or edit the full content.', '仅预览部分内容。请在电脑上阅读或编辑完整技能。', '僅預覽部分內容。請在電腦上閱讀或編輯完整技能。', '一部のプレビューです。全文の閲覧・編集はパソコンで行ってください。', '일부 내용만 미리 봅니다. 전체 내용은 컴퓨터에서 읽거나 편집하세요.', {"es":"Solo vista previa. Abre esta habilidad en tu equipo para leer o editar el contenido completo.","fr":"Aperçu uniquement. Ouvrez cette compétence sur votre ordinateur pour lire ou modifier l’intégralité du contenu.","de":"Nur Vorschau. Öffne diesen Skill auf deinem Computer, um den vollständigen Inhalt zu lesen oder zu bearbeiten.","pt-PT":"Apenas pré-visualização. Abra esta competência no seu computador para ler ou editar o conteúdo completo.","pt-BR":"Somente prévia. Abra esta habilidade no seu computador para ler ou editar o conteúdo completo.","id":"Hanya pratinjau. Buka Skill ini di komputer kamu untuk membaca atau mengedit konten lengkapnya.","zh-Hant-x-lzh":"僅先覽其部分。全篇技藝請於機上閱之、修之。","zh-Hans-x-lzh":"仅先览其部分。全篇技艺请于机上阅之、修之。","it":"Solo anteprima. Apri questa skill sul tuo computer per leggere o modificare il contenuto completo."}),
  save: text('Save', '保存', '儲存', '保存', '저장', {"es":"Guardar","fr":"Enregistrer","de":"Speichern","pt-PT":"Guardar","pt-BR":"Salvar","id":"Simpan","zh-Hant-x-lzh":"存之","zh-Hans-x-lzh":"存之","it":"Salva"}),
  saved: text('Saved', '已保存', '已儲存', '保存しました', '저장됨', {"es":"Guardado","fr":"Enregistré","de":"Gespeichert","pt-PT":"Guardado","pt-BR":"Salvo","id":"Tersimpan","zh-Hant-x-lzh":"已存","zh-Hans-x-lzh":"已存","it":"Salvato"}),
  remove: text('Delete Skill', '删除技能', '刪除技能', 'スキルを削除', '스킬 삭제', {"es":"Eliminar habilidad","fr":"Supprimer la compétence","de":"Skill löschen","pt-PT":"Eliminar competência","pt-BR":"Excluir habilidade","id":"Hapus Skill","zh-Hant-x-lzh":"刪技藝","zh-Hans-x-lzh":"删技艺","it":"Elimina skill"}),
  removeBody: text('Delete this buddy’s saved skill?', '删除此伙伴保存的这项技能？', '刪除此夥伴儲存的這項技能？', 'この仲間が保存したスキルを削除しますか？', '이 동반자가 저장한 스킬을 삭제할까요?', {"es":"¿Eliminar la habilidad guardada de este amigo?","fr":"Supprimer la compétence enregistrée de cet ami ?","de":"Den gespeicherten Skill dieses Freundes löschen?","pt-PT":"Eliminar a competência guardada deste amigo?","pt-BR":"Excluir a habilidade salva deste amigo?","id":"Hapus Skill tersimpan milik Buddy ini?","zh-Hant-x-lzh":"刪此同伴所存之技藝乎？","zh-Hans-x-lzh":"删此同伴所存之技艺乎？","it":"Vuoi eliminare la skill salvata di questo amico?"}),
  // Skill layers (cindy-bots-runtime.md §6「伙伴技能分层」): the shared core, the system Skills and the learned ones.
  skillsPage: text('Skills', '技能', '技能', 'スキル', '스킬', {"es":"Habilidades","fr":"Skills","de":"Skills","pt-PT":"Skills","pt-BR":"Skills","id":"Skill","zh-Hant-x-lzh":"技藝","zh-Hans-x-lzh":"技艺","it":"Skill"}),
  coreSkill: text('Core Skill', '核心技能', '核心技能', 'コアスキル', '핵심 스킬', {"es":"Habilidad principal","fr":"Skill principal","de":"Kern-Skill","pt-PT":"Skill principal","pt-BR":"Skill principal","id":"Skill inti","zh-Hant-x-lzh":"核心技藝","zh-Hans-x-lzh":"核心技艺","it":"Skill di base"}),
  coreSkillDetail: text('Shared by every buddy · Always on · Updated with Cindy', '所有伙伴共用 · 始终开启 · 随 Cindy 更新', '所有夥伴共用 · 始終開啟 · 隨 Cindy 更新', 'すべての仲間で共通 · 常にオン · Cindy とともに更新', '모든 동반자가 공유 · 항상 켜짐 · Cindy와 함께 업데이트', {"es":"Compartida por todos los amigos · Siempre activa · Se actualiza con Cindy","fr":"Partagé par tous les amis · Toujours actif · Mis à jour avec Cindy","de":"Für alle Freunde · Immer aktiv · Wird mit Cindy aktualisiert","pt-PT":"Partilhada por todos os amigos · Sempre ativa · Atualizada com Cindy","pt-BR":"Compartilhada por todos os amigos · Sempre ativa · Atualizada com Cindy","id":"Dipakai bersama semua Buddy · Selalu aktif · Diperbarui bersama Cindy","zh-Hant-x-lzh":"諸同伴共用 · 恆啟 · 隨 Cindy 而新","zh-Hans-x-lzh":"诸同伴共用 · 恒启 · 随 Cindy 而新","it":"Condivisa da tutti gli amici · Sempre attiva · Aggiornata con Cindy"}),
  coreSummary: text(
    "Every buddy starts from this skill. It covers:\n· Tasks: Knows which tasks it can control and which computers are available. Arranges and follows up on tasks as you request, brings results back, and checks supported operations before working across computers.\n· Buddies: sends messages to other buddies to work together.\n· Models and tools: changes its model when you ask, and finds the tools and plugins the work needs.\n· Memory: remembers your preferences and corrections, and saves a skill when you ask.\n· Knowing and configuring Cindy: Understands Cindy’s features and usage, and checks or changes settings as you request. Asks you in the task when your input or confirmation is needed.",
    "每位伙伴都以这项技能为基础，内容包括：\n· 任务：了解当前可控制的任务和可用电脑，按你的要求安排、跟进任务，把结果带回；跨电脑操作前查询实际支持范围。\n· 伙伴：给其他伙伴发消息，一起协作。\n· 模型与工具：按你的要求更换模型，查找工作需要的工具和插件。\n· 记忆：记住你的偏好和纠正，按你的要求保存技能。\n· 了解与设置 Cindy：了解 Cindy 的功能和用法，按你的要求查询、调整设置；需要你填写或确认时，在任务里交给你完成。",
    "每位夥伴都以這項技能為基礎，內容包括：\n· 任務：了解目前可控制的任務和可用電腦，依你的要求安排、跟進任務，把結果帶回；跨電腦操作前查詢實際支援範圍。\n· 夥伴：傳訊息給其他夥伴，一起協作。\n· 模型與工具：依你的要求更換模型，尋找工作需要的工具和插件。\n· 記憶：記住你的偏好和指正，依你的要求儲存技能。\n· 了解與設定 Cindy：了解 Cindy 的功能和用法，依你的要求查詢、調整設定；需要你填寫或確認時，在任務中交給你完成。",
    "すべての仲間はこのスキルを土台にしています。内容：\n· タスク：操作できるタスクと利用可能なコンピューターを把握し、依頼に応じてタスクを進め、結果を届けます。別のコンピューターで作業する前に、対応する操作を確認します。\n· 仲間：ほかの仲間にメッセージを送り、協力します。\n· モデルとツール：指示に応じてモデルを切り替え、作業に必要なツールやプラグインを探します。\n· 記憶：好みや訂正を覚え、指示があればスキルとして保存します。\n· Cindy を知る・設定する：Cindy の機能や使い方を把握し、依頼に応じて設定を確認・変更します。入力や確認が必要なときは、タスク内であなたに引き継ぎます。",
    "모든 동반자는 이 스킬을 기반으로 합니다. 포함 내용:\n· 작업: 제어할 수 있는 작업과 사용 가능한 컴퓨터를 파악하고, 요청에 따라 작업을 배정하고 진행 상황과 결과를 전달합니다. 다른 컴퓨터에서 작업하기 전에 지원 범위를 확인합니다.\n· 동반자: 다른 동반자에게 메시지를 보내 함께 작업합니다.\n· 모델과 도구: 요청에 따라 모델을 바꾸고, 작업에 필요한 도구와 플러그인을 찾습니다.\n· 기억: 선호와 수정 사항을 기억하고, 요청하면 스킬로 저장합니다.\n· Cindy 이해 및 설정: Cindy의 기능과 사용법을 알고, 요청에 따라 설정을 확인하거나 변경합니다. 직접 입력하거나 확인해야 할 때는 작업 안에서 요청합니다.",
    {"es": "Todos los amigos parten de esta habilidad. Incluye:\n· Tareas: Conoce las tareas que puede controlar y los equipos disponibles. Organiza y sigue las tareas que le pides, trae los resultados y comprueba las operaciones admitidas antes de trabajar en otro equipo.\n· Amigos: envía mensajes a otros amigos para colaborar.\n· Modelos y herramientas: cambia de modelo cuando se lo pides y busca las herramientas y complementos que necesita el trabajo.\n· Memoria: recuerda tus preferencias y correcciones, y guarda una habilidad cuando se lo pides.\n· Conocer y configurar Cindy: Conoce las funciones y el uso de Cindy, y consulta o cambia ajustes cuando se lo pides. Si necesita que introduzcas datos o confirmes algo, te lo pide dentro de la tarea.", "fr": "Chaque ami s’appuie sur ce skill. Il couvre :\n· Tâches: Connaît les tâches qu’il peut piloter et les ordinateurs disponibles. Organise et suit les tâches à votre demande, rapporte les résultats et vérifie les opérations prises en charge avant de travailler sur un autre ordinateur.\n· Amis : envoie des messages aux autres amis pour collaborer.\n· Modèles et outils : change de modèle à votre demande et trouve les outils et plugins nécessaires.\n· Mémoire : retient vos préférences et corrections, et enregistre un skill à votre demande.\n· Comprendre et configurer Cindy: Connaît les fonctions et le fonctionnement de Cindy, et consulte ou modifie les réglages à votre demande. Vous sollicite dans la tâche si une saisie ou une confirmation est nécessaire.", "de": "Alle Freunde bauen auf diesem Skill auf. Er umfasst:\n· Aufgaben: Kennt die steuerbaren Aufgaben und verfügbaren Computer. Organisiert und begleitet Aufgaben auf Wunsch, bringt Ergebnisse zurück und prüft vor computerübergreifenden Aktionen den unterstützten Umfang.\n· Freunde: schreibt anderen Freunden, um zusammenzuarbeiten.\n· Modelle und Tools: wechselt auf Wunsch das Modell und findet die Tools und Plugins, die die Arbeit braucht.\n· Gedächtnis: merkt sich deine Vorlieben und Korrekturen und speichert auf Wunsch einen Skill.\n· Cindy verstehen und einstellen: Kennt Cindys Funktionen und Bedienung und prüft oder ändert Einstellungen auf Wunsch. Bittet dich in der Aufgabe um Eingaben oder Bestätigungen, wenn sie nötig sind.", "pt-PT": "Todos os amigos partem desta Skill. Inclui:\n· Tarefas: Conhece as tarefas que pode controlar e os computadores disponíveis. Organiza e acompanha tarefas a teu pedido, traz os resultados e verifica as operações suportadas antes de trabalhar noutro computador.\n· Amigos: envia mensagens a outros amigos para colaborar.\n· Modelos e ferramentas: muda de modelo quando pede e encontra as ferramentas e plugins de que o trabalho precisa.\n· Memória: lembra-se das suas preferências e correções e guarda uma Skill quando pede.\n· Conhecer e configurar o Cindy: Conhece as funções e a utilização do Cindy e consulta ou altera definições a teu pedido. Pede-te na tarefa que preenchas ou confirmes o que for necessário.", "pt-BR": "Todo amigo parte desta Skill. Inclui:\n· Tarefas: Conhece as tarefas que pode controlar e os computadores disponíveis. Organiza e acompanha tarefas a seu pedido, traz os resultados e verifica as operações compatíveis antes de trabalhar em outro computador.\n· Amigos: envia mensagens a outros amigos para colaborar.\n· Modelos e ferramentas: troca de modelo quando você pede e encontra as ferramentas e plugins de que o trabalho precisa.\n· Memória: lembra suas preferências e correções e salva uma Skill quando você pede.\n· Conhecer e configurar o Cindy: Conhece as funções e o uso do Cindy e consulta ou altera configurações a seu pedido. Solicita na tarefa que você preencha ou confirme o que for necessário.", "zh-Hant-x-lzh": "諸同伴皆以此技藝為本，其要如下：\n· 任務：知可掌之任務與可用之機，依汝之命布置、跟進，攜其果歸；跨機行事前，先查所能。\n· 同伴：致訊他同伴，共協其事。\n· 模型與工具：依君之命易模型，尋事之所需工具與法器。\n· 記憶：記君之所好與所正，依君之命存為技藝。\n· 知與設 Cindy：知 Cindy 之能與用法，依汝之命查改設定；須汝填寫或確認者，於任務中請汝親為。", "zh-Hans-x-lzh": "诸同伴皆以此技艺为本，其要如下：\n· 任务：知可掌之任务与可用之机，依汝之命布置、跟进，携其果归；跨机行事前，先查所能。\n· 同伴：致讯他同伴，共协其事。\n· 模型与工具：依君之命易模型，寻事之所需工具与法器。\n· 记忆：记君之所好与所正，依君之命存为技艺。\n· 知与设 Cindy：知 Cindy 之能与用法，依汝之命查改设置；须汝填写或确认者，于任务中请汝亲为。","id":"Setiap buddy dimulai dari skill ini. Skill ini mencakup:\n· Tugas: Mengetahui tugas mana yang bisa dikendalikannya dan komputer mana yang tersedia. Mengatur dan menindaklanjuti tugas sesuai permintaan kamu, membawa kembali hasilnya, serta memeriksa operasi yang didukung sebelum bekerja lintas komputer.\n· Buddy: mengirim pesan ke buddy lain untuk bekerja bersama.\n· Model dan alat: mengubah modelnya saat kamu meminta, serta menemukan alat dan plugin yang dibutuhkan pekerjaan.\n· Memori: mengingat preferensi dan koreksi kamu, serta menyimpan sebuah skill saat kamu meminta.\n· Mengenal dan mengonfigurasi Cindy: Memahami fitur dan cara penggunaan Cindy, serta memeriksa atau mengubah pengaturan sesuai permintaan kamu. Menanyakan kamu di dalam tugas ketika masukan atau konfirmasi kamu dibutuhkan.","it":"Ogni amico parte da questa skill. Include:\\n· Attività: Sa quali attività può controllare e quali computer sono disponibili. Organizza e segue le attività come richiesto, riporta i risultati e verifica le operazioni supportate prima di lavorare su più computer.\\n· Amici: invia messaggi ad altri amici per collaborare.\\n· Modelli e strumenti: cambia il proprio modello quando lo chiedi e trova gli strumenti e i plugin necessari per il lavoro.\\n· Memoria: ricorda le tue preferenze e correzioni e salva una skill quando lo chiedi.\\n· Conoscenza e configurazione di Cindy: Comprende le funzionalità e l’uso di Cindy e verifica o modifica le Impostazioni come richiesto. Ti chiede un contributo o una conferma nell’attività quando necessario."}),
  coreOriginal: text('Original Text', '原文', '原文', '原文', '원문', {"es":"Texto original","fr":"Texte d’origine","de":"Originaltext","pt-PT":"Texto original","pt-BR":"Texto original","id":"Teks asli","zh-Hant-x-lzh":"原文","zh-Hans-x-lzh":"原文","it":"Testo originale"}),
  useSkill: text('Use This Skill', '使用这个技能', '使用這個技能', 'このスキルを使う', '이 스킬 사용', {"es":"Usar esta habilidad","fr":"Utiliser ce skill","de":"Diesen Skill verwenden","pt-PT":"Usar esta Skill","pt-BR":"Usar esta Skill","id":"Gunakan Skill ini","zh-Hant-x-lzh":"用此技藝","zh-Hans-x-lzh":"用此技艺","it":"Usa questa skill"}),
  skillOff: text('Off', '已关闭', '已關閉', 'オフ', '꺼짐', {"es":"Desactivada","fr":"Désactivé","de":"Aus","pt-PT":"Desativada","pt-BR":"Desativada","id":"Nonaktif","zh-Hant-x-lzh":"已閉","zh-Hans-x-lzh":"已闭","it":"Disattivata"}),
};
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ref = (id: string) => ({ collectionId: 'teammates', kind: 'bot', id });
const fail = () => throwIpcError('INVALID_PARAMS', 'Invalid buddy editor input');
const string = (value: unknown, max: number) => typeof value === 'string' && value.length <= max ? value : fail();
const keys = (input: Record<string, unknown>, allowed: string[]) => { if (Object.keys(input).some(key => !allowed.includes(key))) fail(); };
const form = (id: string, title: RemoteLocalizedText, fields: NonNullable<RemoteActionDescriptor['fields']>, values: Record<string, string | boolean>) => ({
  block: { id, title, primitive: 'form', fallbackMarkdown: title.fallback, data: { actionId: id, values } },
  action: { id, label: title, fields },
});
const receipt = (id: string): RemoteActionInvokeResponse => ({ effects: [
  { kind: 'refresh-resource', ref: ref(id) }, { kind: 'refresh-collection', collectionId: 'teammates' }, { kind: 'toast', message: editorCopy.saved },
] });

/** Finite settings resources over existing owner-bound services; no global installation or credentials. */
export function createBotRemoteEditors(deps: BotRemoteEditorDeps, bind: ReturnType<typeof createBotRemoteSettingsResource>['bindResource']) {
  const memoryEditor = createBotRemoteMemoryEditor(deps, bind);
  return async (context: RemoteResourceHostContext, id: string, locale?: string, options: BotRemoteEditorOptions = {}): Promise<RemoteResource> => {
    const owner = deps.owner(); deps.assertOwner(owner);
    const projectMatch = /^settings:([A-Za-z0-9_-]{1,128})\/projects(?:\/([a-f0-9]{64}))?$/.exec(id);
    if (projectMatch && deps.projects) {
      const [, botId, projectId] = projectMatch;
      const settings = await deps.read(botId); deps.assertOwner(owner);
      const projects = await deps.projects.list(botId); deps.assertOwner(owner);
      const title = (project: BotProjectOption) => `${project.name}${project.deviceId ? ` · ${resolveRemoteText(editorCopy.projectRemote, locale)} (${project.deviceId})` : ''}`;
      const resource: RemoteResource = { ref: ref(id), revision: hash(projects), display: { title: editorCopy.projects }, links: [], blocks: [] };
      if (!projectId) {
        resource.blocks = [{ id: 'projects', primitive: 'list', fallbackMarkdown: projects.length ? resolveRemoteText(editorCopy.projectHelp, locale) : resolveRemoteText(editorCopy.projectEmpty, locale),
          data: { entries: projects.map(project => ({ id: project.id, title: `${project.linked ? '✓ ' : ''}${title(project)}`, resourceId: `${id}/${project.id}` })) } }];
        return resource;
      }
      const project = projects.find(project => project.id === projectId);
      if (!project) throwIpcError('NOT_FOUND', 'Project unavailable');
      resource.display.title = title(project);
      const panel = form('project', editorCopy.projects, [{ id: 'linked', label: editorCopy.projectLinked, kind: 'toggle' }], { linked: project.linked });
      resource.blocks = [{ ...panel.block, fallbackMarkdown: [resolveRemoteText(editorCopy.projectHelp, locale), project.deviceId ? resolveRemoteText(editorCopy.projectRemote, locale) : !project.available ? resolveRemoteText(editorCopy.projectUnavailable, locale) : ''].filter(Boolean).join('\n\n') }];
      resource.actions = [{ ...panel.action, disabled: settings.source.status !== 'active' }];
      return bind(context, resource, async () => {
        await deps.read(botId); deps.assertOwner(owner);
        const next = await deps.projects!.list(botId); deps.assertOwner(owner);
        return hash(next);
      }, async request => {
        const input = request.input ?? {}; keys(input, ['linked']);
        if (typeof input.linked !== 'boolean') fail();
        await deps.projects!.set(botId, projectId, input.linked as boolean); deps.assertOwner(owner);
        return receipt(id);
      });
    }
    if (id === 'create') {
      const modelChain = await deps.modelDefaults(); deps.assertOwner(owner);
      const panel = form('create', editorCopy.create, [
        { id: 'name', label: editorCopy.name, kind: 'text', required: true },
        { id: 'avatarImageBase64', label: editorCopy.avatar, kind: 'text', required: true },
      ], { name: '', avatarImageBase64: '' });
      // Metadata keeps older generic form renderers from displaying raw model JSON.
      const groups = deps.modelGroups?.();
      const block = { ...panel.block, data: { ...panel.block.data, creationModelChain: serializeModelRoutes(modelChain.slice(0, 1)),
        // This computer's model groups for the creation picker (model-groups.md §6.2); older controllers ignore it.
        ...(groups?.routes.length ? { modelGroups: groups } : {}) } };
      return bind(context, { ref: ref(id), revision: '1', display: { title: editorCopy.create }, links: [], blocks: [block], actions: [panel.action] }, async () => '1', async request => {
        const input = request.input ?? {}; keys(input, ['name', 'avatarImageBase64', 'requestId', 'modelChain']);
        const requestId = string(input.requestId, 80);
        if (!/^[a-zA-Z0-9_-]{16,80}$/.test(requestId)) fail();
        const name = string(input.name, 200).trim(); if (!name) fail();
        const avatarImageBase64 = string(input.avatarImageBase64, 60_000); if (!avatarImageBase64) fail();
        // Same paired controller + intent maps to the same durable identity after ACK loss/restart.
        // Never overwrite an existing profile during reconciliation.
        const botId = `bot_mobile_${hash([owner, context.controllerDeviceId, requestId]).slice(0, 40)}`;
        let capabilities: { modelChainOverride: BotModelRoute[] } | undefined;
        if (input.modelChain !== undefined) {
          let value: unknown;
          try { value = JSON.parse(string(input.modelChain, 4000)); } catch { fail(); }
          const chain = parseRemoteBotModelChain(value);
          if (chain?.length !== 1) return fail();
          capabilities = { modelChainOverride: deps.fillModelGroups ? await deps.fillModelGroups(chain) : chain };
          deps.assertOwner(owner);
        }
        await deps.create({ id: botId, name, avatarImageBase64, locale, ...(capabilities ? { capabilities } : {}) });
        deps.assertOwner(owner);
        return { effects: [{ kind: 'refresh-collection', collectionId: 'teammates' }, { kind: 'navigate', target: { kind: 'resource', ref: ref(botId) } }] };
      });
    }
    const memory = /^settings:([A-Za-z0-9_-]{1,128})\/memory(?:\/([a-z0-9_-]{1,80}))?$/.exec(id);
    if (memory) {
      const settings = await deps.read(memory[1]); deps.assertOwner(owner);
      return memoryEditor(context, { botId: memory[1], botName: settings.source.name, entry: memory[2], locale, query: options.query, primitives: options.primitives ?? [] });
    }
    const automation = /^settings:([A-Za-z0-9_-]{1,128})\/automations(?:\/([A-Za-z0-9_-]{1,128}))?$/.exec(id);
    if (automation && deps.automations) {
      const settings = await deps.read(automation[1]); deps.assertOwner(owner);
      if (!settings.projectMode) throwIpcError('NOT_FOUND', 'Unknown buddy editor');
      return createBotRemoteAutomationsEditor({ ...deps, automations: deps.automations }, bind)(context, { botId: automation[1], botName: settings.source.name, scheduleId: automation[2], locale });
    }
    // `settings:<id>/follow-up` (V1 follow-up) is gone: it falls through to NOT_FOUND below.
    // `_`-prefixed sections are host Skill layers; learned skill slugs never contain `_`.
    const match = /^settings:([A-Za-z0-9_-]{1,128})\/(skills|connections|avatar)(?:\/([a-z0-9-]+|_[a-z]+))?(?:\/([a-f0-9]{64}))?$/.exec(id);
    if (!match) throwIpcError('NOT_FOUND', 'Unknown buddy editor');
    const [, botId, page, section, entryId] = match;
    const settings = await deps.read(botId); deps.assertOwner(owner);
    const revision = async (extra?: unknown) => {
      const next = await deps.read(botId); deps.assertOwner(owner);
      return hash([next.source.currentVersion, next.source.avatar, extra]);
    };
    const resource: RemoteResource = { ref: ref(id), revision: await revision(), display: { title: editorCopy[page as 'skills' | 'connections' | 'avatar'] }, links: [], blocks: [], actions: [] };
    if (page === 'skills') {
      if (entryId) throwIpcError('NOT_FOUND', 'Unknown skill');
      if (!section) {
        const skills = await deps.skills(botId); deps.assertOwner(owner);
        resource.display.title = editorCopy.skillsPage;
        // Older controllers draw these entries as one flat list (titles only); newer ones add the
        // block titles as section headers and the subtitles under each row.
        resource.blocks = [
          { id: 'core', primitive: 'list', fallbackMarkdown: '',
            data: { entries: [{ id: 'core', title: editorCopy.coreSkill, subtitle: editorCopy.coreSkillDetail, resourceId: `${id}/_core` }] } },
          { id: 'skills', title: editorCopy.skills, primitive: 'list', fallbackMarkdown: '',
            data: { entries: skills.map(skill => ({ id: skill.slug, title: skill.name, ...(skill.enabled === false ? { subtitle: editorCopy.skillOff } : {}), resourceId: `${id}/${skill.slug}` })) } },
        ];
        return resource;
      }
      if (section === '_core') {
        // Read-only: the core is maintained by the app.
        const original = await deps.coreGuide(); deps.assertOwner(owner);
        resource.display.title = editorCopy.coreSkill;
        resource.blocks = [
          { id: 'core', primitive: 'markdown', fallbackMarkdown: `${resolveRemoteText(editorCopy.coreSkillDetail, locale)}\n\n${resolveRemoteText(editorCopy.coreSummary, locale)}` },
          { id: 'core-original', title: editorCopy.coreOriginal, primitive: 'markdown', fallbackMarkdown: original },
        ];
        return resource;
      }
      // System Skills (`_routine`, `_follow`) were removed; older controllers may still open them.
      if (section.startsWith('_')) throwIpcError('NOT_FOUND', 'Unknown skill');
      const skill = await deps.skill(botId, section); deps.assertOwner(owner);
      if (!skill) throwIpcError('NOT_FOUND', 'Skill unavailable');
      resource.display.title = skill.name;
      const readRevision = async () => revision(await deps.skill(botId, section));
      resource.revision = await revision(skill);
      const enabled = skill.enabled !== false;
      const enabledField = { id: 'enabled', label: editorCopy.useSkill, kind: 'toggle' as const };
      const setEnabled = async (input: Record<string, unknown>) => {
        if (!('enabled' in input)) return;
        if (typeof input.enabled !== 'boolean') fail();
        if (input.enabled !== enabled) await deps.setSkillEnabled(botId, section, input.enabled as boolean);
      };
      // Large imported skills remain intact; mobile's transport must never clip and save them.
      // Only the on/off switch is offered; turning it off moves the folder and never rewrites the body.
      if (Buffer.byteLength(JSON.stringify(skill)) > 55_000) {
        const panel = form('capability', editorCopy.useSkill, [enabledField], { enabled });
        panel.block.fallbackMarkdown = `${resolveRemoteText(editorCopy.largeSkill, locale)}\n\n${skill.body.slice(0, 12_000)}…`;
        resource.blocks = [panel.block];
        resource.actions = [{ ...panel.action, disabled: settings.source.status !== 'active' }];
        return bind(context, resource, readRevision, async request => {
          const input = request.input ?? {}; keys(input, ['enabled']);
          if (!('enabled' in input)) fail();
          await setEnabled(input);
          return receipt(id);
        });
      }
      const panel = form('skill', editorCopy.save, [
        enabledField,
        { id: 'name', label: editorCopy.name, kind: 'text', required: true },
        { id: 'description', label: editorCopy.description, kind: 'multiline' },
        { id: 'body', label: editorCopy.body, kind: 'multiline', required: true },
      ], { enabled, name: skill.name, description: skill.description, body: skill.body });
      resource.blocks = [panel.block, { id: 'remove', primitive: 'action', fallbackMarkdown: editorCopy.remove.fallback, data: { actionId: 'remove' } }];
      resource.actions = [{ ...panel.action, disabled: settings.source.status !== 'active' }, { id: 'remove', label: editorCopy.remove, tone: 'destructive', confirmation: { title: editorCopy.remove, body: editorCopy.removeBody, confirmLabel: editorCopy.remove } }];
      return bind(context, resource, readRevision, async request => {
        const input = request.input ?? {};
        if (request.actionId === 'remove') { keys(input, []); await deps.removeSkill(botId, section); }
        else {
          keys(input, ['enabled', 'name', 'description', 'body']);
          if ('enabled' in input && typeof input.enabled !== 'boolean') fail();
          const edited = (['name', 'description', 'body'] as const).filter(key => key in input);
          if (edited.length) {
            const next = { ...skill };
            for (const key of edited) next[key] = string(input[key], key === 'name' ? 64 : key === 'description' ? 280 : 55_000);
            await deps.saveSkill(botId, next);
          }
          // Content first, in the store the skill is in now; then move it if the switch changed.
          await setEnabled(input);
        }
        return receipt(id);
      });
    }
    if (page === 'avatar') {
      if (section || entryId) fail();
      const panel = form('avatar', editorCopy.avatar, [{ id: 'avatarImageBase64', label: editorCopy.avatar, kind: 'text', required: true }], { avatarImageBase64: '' });
      resource.display.avatar = { kind: 'media', value: settings.source.avatar, fallbackText: settings.source.name[0] };
      resource.blocks = [panel.block]; resource.actions = [panel.action];
      return bind(context, resource, () => revision(), async request => {
        const input = request.input ?? {}; keys(input, ['avatarImageBase64']);
        await deps.avatar(botId, string(input.avatarImageBase64, 60_000), settings.source.currentVersion, settings.source.avatar);
        return receipt(id);
      });
    }
    if (!section) {
      resource.blocks = [{ id: 'connections', primitive: 'list', fallbackMarkdown: '', data: { entries: (['skill', 'mcp', 'toolset'] as const).map(kind => ({ id: kind, title: editorCopy[kind], resourceId: `${id}/${kind}` })) } }];
      return resource;
    }
    if (!['skill', 'mcp', 'toolset'].includes(section) || !settings.source.canonicalSessionId) throwIpcError('NOT_FOUND', 'Capability catalog unavailable');
    const kind = section as Kind;
    const catalog = await deps.capabilities(settings.source.canonicalSessionId, kind); deps.assertOwner(owner);
    resource.display.title = editorCopy[kind];
    if (!entryId) {
      resource.blocks = [{ id: kind, primitive: 'list', fallbackMarkdown: '', data: { entries: catalog.map(entry => ({ id: hash(entry.id), title: entry.name, resourceId: `${id}/${hash(entry.id)}` })) } }];
      return resource;
    }
    const entry = catalog.find(entry => hash(entry.id) === entryId);
    if (!entry) throwIpcError('NOT_FOUND', 'Capability unavailable');
    resource.display.title = entry.name;
    const panel = form('capability', entry.cindyOfficial ? editorCopy.officialInherited : editorCopy.joined, [{ id: 'joined', label: editorCopy.joined, kind: 'toggle' }], { joined: entry.joined });
    resource.blocks = [panel.block]; resource.actions = [{ ...panel.action, disabled: entry.cindyOfficial || (!entry.available && !entry.joined) }];
    panel.block.fallbackMarkdown = entry.cindyOfficial ? `${resolveRemoteText(editorCopy.officialInherited, locale)}\n\n${entry.description}` : entry.description;
    return bind(context, resource, () => revision(), async request => {
      const input = request.input ?? {}; keys(input, ['joined']);
      if (entry.cindyOfficial) fail();
      if (typeof input.joined !== 'boolean' || input.joined && !entry.available) fail();
      const field = { skill: 'skills', mcp: 'mcpServers', toolset: 'toolsets' }[kind];
      const selected = { skill: settings.skills, mcp: settings.connections, toolset: settings.toolsets }[kind];
      const mode = { skill: 'skillMode', mcp: 'mcpMode', toolset: 'toolsetMode' }[kind];
      await deps.update({ id: botId, capabilities: { [field]: input.joined ? [...new Set([...selected, entry.id])] : selected.filter(id => id !== entry.id), [mode]: 'allowlist' } }, settings.source.currentVersion);
      return receipt(id);
    });
  };
}
