import { serializeModelRoutes } from '@cindy/maker-shared/model-route';
import { parseRemoteBotModelChain, type BotModelRoute } from '../../../shared/botModelChain.js';
import type { ModelGroupsConfig } from '../../../shared/modelGroups.js';
import { COMPANION_DELETE_KEEP_PROJECT_PRIMITIVE } from '@cindy/device-link';
import { createHash, randomUUID } from 'node:crypto';
import type { RemoteActionDescriptor, RemoteActionInvokeRequest, RemoteActionInvokeResponse, RemoteLocalizedText, RemoteResource } from '@cindy/device-link';
import type { getBotRemoteSettingsSource } from './bots.js';
import { botRemoteResourceFromSource } from './botRemoteResourceProjection.js';
import { automationsTitle } from './botRemoteAutomations.js';
import { RemoteResourceRegistryError, type RemoteResourceHostContext } from '../../device-link/remoteResourceRegistry.js';
import { throwIpcError } from '../../utils/ipcValidate.js';

type Settings = Awaited<ReturnType<typeof getBotRemoteSettingsSource>>;
type Operation = 'profile' | 'models' | 'memory' | 'permissions' | 'restart' | 'delete' | 'resume';
type Grant = { owner: string; controller: string; botId: string; version: number; revision: string; operation: Operation; expires: number };
type BoundGrant = { owner: string; controller: string; ref: NonNullable<RemoteActionInvokeRequest['resourceRef']>; expires: number; check: () => Promise<void>; run: (request: RemoteActionInvokeRequest, assertAccess: () => void) => Promise<RemoteActionInvokeResponse> };
export interface BotRemoteSettingsDeps {
  owner(): string;
  assertOwner(owner: string): void;
  read(botId: string): Promise<Settings>;
  update(input: Record<string, unknown>, version: number): Promise<unknown>;
  lifecycle(
    botId: string,
    operation: 'restart' | 'delete' | 'resume',
    options: { confirmName?: string; keepLocalProject?: boolean } | undefined,
    guard: () => Promise<void>,
  ): Promise<{ warnings?: string[] }>;
  skills(botId: string): Promise<Array<{ slug: string; name: string; description: string; updatedAt: string | number }>>;
  directHistory?(botId: string): Promise<string>;
  modelGroups?(): ModelGroupsConfig;
  fillModelGroups?(chain: BotModelRoute[]): Promise<BotModelRoute[]>;
  now?: () => number;
}
const text = (fallback: string, cn: string, tw: string, ja: string, ko: string, additionalTranslations: Record<string, string> = {}): RemoteLocalizedText =>
  ({ fallback, translations: { 'zh-CN': cn, 'zh-TW': tw, ja, ko, ...additionalTranslations } });
const copy = {
  profile: text('Profile & Personality', '资料与性格', '資料與性格', 'プロフィールと性格', '프로필 및 성격', {"es":"Perfil y personalidad","fr":"Profil et personnalité","de":"Profil & Persönlichkeit","pt-PT":"Perfil e personalidade","pt-BR":"Perfil e personalidade","id":"Profil & kepribadian","zh-Hant-x-lzh":"資料與性情","zh-Hans-x-lzh":"资料与性情","it":"Profilo e personalità"}),
  name: text('Name', '名字', '名字', '名前', '이름', {"es":"Nombre","fr":"Nom","de":"Name","pt-PT":"Nome","pt-BR":"Nome","id":"Nama","zh-Hant-x-lzh":"名","zh-Hans-x-lzh":"名","it":"Nome"}),
  description: text('About', '简介', '簡介', '紹介', '소개', {"es":"Acerca de","fr":"À propos","de":"Über","pt-PT":"Sobre","pt-BR":"Sobre","id":"Tentang","zh-Hant-x-lzh":"簡介","zh-Hans-x-lzh":"简介","it":"Informazioni"}),
  identity: text('Personality', '性格', '性格', '性格', '성격', {"es":"Personalidad","fr":"Personnalité","de":"Persönlichkeit","pt-PT":"Personalidade","pt-BR":"Personalidade","id":"Kepribadian","zh-Hant-x-lzh":"性情","zh-Hans-x-lzh":"性情","it":"Personalità"}),
  models: text('Models', '模型', '模型', 'モデル', '모델', {"es":"Modelos","fr":"Modèles","de":"Modelle","pt-PT":"Modelos","pt-BR":"Modelos","id":"Model","zh-Hant-x-lzh":"模型","zh-Hans-x-lzh":"模型","it":"Modelli"}),
  followsDefault: text('Follow app default', '跟随应用默认', '跟隨應用預設', 'アプリのデフォルトに従う', '앱 기본값 사용', {"es":"Usar el predeterminado de la aplicación","fr":"Utiliser le réglage par défaut de l’application","de":"App-Standard verwenden","pt-PT":"Usar a predefinição da aplicação","pt-BR":"Seguir padrão do aplicativo","id":"Ikuti default aplikasi","zh-Hant-x-lzh":"從應用預設","zh-Hans-x-lzh":"从应用默认","it":"Usa il modello predefinito dell'app"}),
  memory: text('Memory', '记忆', '記憶', '記憶', '기억', {"es":"Memoria","fr":"Mémoire","de":"Gedächtnis","pt-PT":"Memória","pt-BR":"Memória","id":"Memori","zh-Hant-x-lzh":"記憶","zh-Hans-x-lzh":"记忆","it":"Memoria"}),
  memoryEnabled: text('Remember Things About Me', '记住与我有关的事', '記住與我有關的事', '私に関することを覚える', '나에 관한 내용 기억하기', {"es":"Recordar cosas sobre mí","fr":"Mémoriser des informations à mon sujet","de":"Dinge über mich merken","pt-PT":"Lembrar-se de coisas sobre mim","pt-BR":"Lembrar informações sobre mim","id":"Ingat hal tentang saya","zh-Hant-x-lzh":"記與吾相關之事","zh-Hans-x-lzh":"记与吾相关之事","it":"Ricorda le informazioni su di me"}),
  userContext: text('What You Know About Me', '关于我的记忆', '關於我的記憶', '私についての記憶', '나에 관한 기억', {"es":"Lo que sabes sobre mí","fr":"Ce que vous savez de moi","de":"Was du über mich weißt","pt-PT":"O que sabe sobre mim","pt-BR":"O que você sabe sobre mim","id":"Yang kamu ketahui tentang saya","zh-Hant-x-lzh":"關於吾之記憶","zh-Hans-x-lzh":"关于吾之记忆","it":"Cosa sai di me"}),
  permissions: text('Operation Permissions', '操作权限', '操作權限', '操作権限', '작업 권한', {"es":"Permisos de operaciones","fr":"Autorisations d’action","de":"Aktionsberechtigungen","pt-PT":"Permissões de operação","pt-BR":"Permissões de operação","id":"Izin operasi","zh-Hant-x-lzh":"操作權柄","zh-Hans-x-lzh":"操作权柄","it":"Autorizzazioni operative"}),
  ask: text('Ask Before Acting', '操作前询问', '操作前詢問', '操作前に確認', '작업 전 확인', {"es":"Preguntar antes de actuar","fr":"Demander avant d’agir","de":"Vor Aktionen fragen","pt-PT":"Perguntar antes de agir","pt-BR":"Perguntar antes de agir","id":"Tanya sebelum bertindak","zh-Hant-x-lzh":"行前先問","zh-Hans-x-lzh":"行前先问","it":"Chiedi prima di agire"}),
  auto: text('Auto Approval', '自动审批', '自動審批', '自動承認', '자동 승인', {"es":"Aprobación automática","fr":"Approbation automatique","de":"Automatisch genehmigen","pt-PT":"Aprovação automática","pt-BR":"Aprovação automática","id":"Persetujuan otomatis","zh-Hant-x-lzh":"自動審批","zh-Hans-x-lzh":"自动审批","it":"Approvazione automatica"}),
  trusted: text('Full Access', '完全访问', '完整存取', 'フルアクセス', '전체 액세스', {"es":"Acceso completo","fr":"Accès complet","de":"Vollzugriff","pt-PT":"Acesso total","pt-BR":"Acesso total","id":"Akses penuh","zh-Hant-x-lzh":"完全存取","zh-Hans-x-lzh":"完全访问","it":"Accesso completo"}),
  permissionWarning: text('Changing permissions affects future operations. Full Access allows commands and file changes without asking. Existing connection restrictions still apply.', '权限变更影响后续操作。完全访问允许执行命令和修改文件而不再询问，已有连接限制仍然有效。', '權限變更影響後續操作。完整存取允許執行命令和修改檔案而不再詢問，既有連接限制仍然有效。', '権限の変更は今後の操作に適用されます。フルアクセスでは確認なしでコマンド実行とファイル変更が可能です。既存の接続制限は維持されます。', '권한 변경은 이후 작업에 적용됩니다. 전체 액세스에서는 확인 없이 명령 실행과 파일 변경이 가능합니다. 기존 연결 제한은 유지됩니다.', {"es":"Cambiar los permisos afecta a las operaciones futuras. El acceso completo permite ejecutar comandos y modificar archivos sin preguntar. Las restricciones de conexión existentes siguen vigentes.","fr":"La modification des autorisations affecte les actions futures. L’accès complet autorise les commandes et les modifications de fichiers sans confirmation. Les restrictions de connexion existantes restent applicables.","de":"Änderungen der Berechtigungen gelten für zukünftige Aktionen. Vollzugriff erlaubt Befehle und Dateiänderungen ohne Rückfrage. Bestehende Verbindungsbeschränkungen gelten weiterhin.","pt-PT":"Alterar as permissões afeta as operações futuras. O acesso total permite executar comandos e alterar ficheiros sem pedir autorização. As restrições de ligação existentes continuam a aplicar-se.","pt-BR":"Alterar as permissões afeta operações futuras. O acesso total permite executar comandos e alterar arquivos sem perguntar. As restrições de conexão existentes continuam válidas.","id":"Perubahan izin memengaruhi operasi selanjutnya. Akses penuh mengizinkan perintah dan perubahan file tanpa menanyakan. Batasan koneksi yang ada tetap berlaku.","zh-Hant-x-lzh":"權柄變更，及於此後之操作。完全存取許其執行命令、修改卷而不復詢問；既有連接之限制仍然有效。","zh-Hans-x-lzh":"权柄变更，及于此后之操作。完全访问许其运行命令、修改卷而不复询问；既有连接之限制仍然有效。","it":"La modifica delle autorizzazioni influisce sulle operazioni future. L'accesso completo consente di eseguire comandi e modificare file senza chiedere conferma. Le restrizioni di connessione esistenti restano valide."}),
  restart: text('Restart Buddy', '重启伙伴', '重新啟動夥伴', '仲間を再起動', '동반자 다시 시작', {"es":"Reiniciar amigo","fr":"Redémarrer l’ami","de":"Freund neu starten","pt-PT":"Reiniciar amigo","pt-BR":"Reiniciar amigo","id":"Mulai ulang Buddy","zh-Hant-x-lzh":"重啟同伴","zh-Hans-x-lzh":"重启同伴","it":"Riavvia amico"}),
  restartBody: text('Stop current work and rebuild context on your next message. History, memory and files stay. Independent sessions continue; queued input stays paused.', '停止当前工作，下一条消息重建上下文。记录、记忆和文件保留，独立任务继续，排队输入保持暂停。', '停止目前工作，下一則訊息重建上下文。記錄、記憶和檔案保留，獨立任務繼續，排隊輸入保持暫停。', '現在の作業を停止し、次のメッセージでコンテキストを再構築します。履歴、記憶、ファイルは保持されます。独立したタスクは続行し、待機中の入力は一時停止します。', '현재 작업을 중지하고 다음 메시지에서 컨텍스트를 다시 구성합니다. 기록, 기억, 파일은 유지됩니다. 독립 작업은 계속 실행되며 대기 입력은 일시 중지됩니다.', {"es":"Detiene el trabajo actual y reconstruye el contexto con tu próximo mensaje. Se conservan el historial, la memoria y los archivos. Las tareas independientes continúan; las entradas en cola siguen en pausa.","fr":"Arrêter le travail en cours et reconstruire le contexte à votre prochain message. L’historique, la mémoire et les fichiers sont conservés. Les tâches indépendantes continuent ; les messages en attente restent en pause.","de":"Aktuelle Arbeit stoppen und den Kontext bei deiner nächsten Nachricht neu aufbauen. Verlauf, Gedächtnis und Dateien bleiben erhalten. Unabhängige Aufgaben laufen weiter; Eingaben in der Warteschlange bleiben pausiert.","pt-PT":"Interrompe o trabalho atual e reconstrói o contexto na sua próxima mensagem. O histórico, a memória e os ficheiros são mantidos. As tarefas independentes continuam; as entradas em fila permanecem em pausa.","pt-BR":"Interrompe o trabalho atual e reconstrói o contexto na sua próxima mensagem. O histórico, a memória e os arquivos são mantidos. Tarefas independentes continuam; as entradas na fila permanecem pausadas.","id":"Hentikan pekerjaan saat ini dan bangun ulang konteks pada pesan kamu berikutnya. Riwayat, memori, dan file tetap ada. Tugas independen tetap berjalan; input dalam antrean tetap dijeda.","zh-Hant-x-lzh":"止目前之工作，下一則訊至時重建上下文。記錄、記憶與卷皆存，獨立差事照行，排隊之輸入仍暫停。","zh-Hans-x-lzh":"止目前之工作，下一则讯至时重建上下文。记录、记忆与卷皆存，独立差事照行，排队之输入仍暂停。","it":"Interrompi il lavoro in corso e ricostruisci il contesto al tuo prossimo messaggio. Cronologia, memoria e file vengono conservati. Le sessioni indipendenti continuano; gli input in coda restano in pausa."}),
  delete: text('Delete Buddy', '删除伙伴', '刪除夥伴', '仲間を削除', '동반자 삭제', {"es":"Eliminar amigo","fr":"Supprimer l’ami","de":"Freund löschen","pt-PT":"Eliminar amigo","pt-BR":"Excluir amigo","id":"Hapus Buddy","zh-Hant-x-lzh":"刪同伴","zh-Hans-x-lzh":"删同伴","it":"Elimina amico"}),
  deleteBody: text('Removes this buddy, disconnects group chats and external IM channels, and clears its local folder, automations, chat history, and worktrees. Turn on the option below to keep the local project folder and automations as a regular project.', '将移除伙伴身份、断开群聊与外部 IM 通道，并清理本地伙伴目录、自动化、对话记录与关联 worktree。如需保留目录与自动化作为普通项目继续使用，请开启下方选项。', '將移除夥伴身分、中斷群聊與外部 IM 通道，並清理本機夥伴目錄、自動化、對話記錄與關聯 worktree。如需保留目錄與自動化作為普通專案繼續使用，請開啟下方選項。', '仲間を削除し、グループチャットや外部 IM 連携を解除して、ローカルフォルダ、自動化、チャット履歴、worktree を削除します。通常のプロジェクトとして残す場合は下のオプションをオンにしてください。', '동반자를 삭제하고 그룹 채팅과 외부 IM 연결을 해제하며 로컬 폴더, 자동화, 대화 기록 및 worktree를 정리합니다. 일반 프로젝트로 유지하려면 아래 옵션을 켜세요.', {"es":"Elimina este amigo, desconecta chats grupales y canales IM externos y limpia su carpeta local, automatizaciones, historial y worktrees. Activa la opción inferior para conservar la carpeta y las automatizaciones como proyecto normal.","fr":"Supprime cet ami, déconnecte les discussions de groupe et canaux IM externes, et efface son dossier local, ses automatisations, son historique et ses worktrees. Activez l’option ci-dessous pour conserver le dossier et les automatisations comme projet ordinaire.","de":"Entfernt diesen Freund, trennt Gruppenchats und externe IM-Kanäle und löscht den lokalen Ordner, Automatisierungen, Chatverlauf und Worktrees. Aktiviere die Option unten, um Ordner und Automatisierungen als reguläres Projekt zu behalten.","pt-PT":"Remove este amigo, desliga chats de grupo e canais IM externos e limpa a pasta local, automatizações, histórico e worktrees. Ative a opção abaixo para manter a pasta e as automatizações como projeto normal.","pt-BR":"Remove este amigo, desconecta chats em grupo e canais de IM externos e limpa a pasta local, automações, histórico e worktrees. Ative a opção abaixo para manter a pasta e as automações como projeto comum.","id":"Menghapus rekan ini, memutus obrolan grup dan saluran IM eksternal, serta membersihkan folder lokal, otomasi, riwayat obrolan, dan worktree. Aktifkan opsi di bawah untuk menyimpan folder lokal dan otomasi sebagai proyek biasa.","zh-Hant-x-lzh":"刪此同伴，斷群聊與外道，並盡除本機目錄、自運、對話與 worktree。若欲留目錄與自運為常務專案，請啟下項。","zh-Hans-x-lzh":"删此同伴，断群聊与外道，并尽除本机目录、自运、对话与 worktree。若欲留目录与自运为常务项目，请启下项。","it":"Rimuove questo amico, scollega le chat di gruppo e i canali di messaggistica esterni ed elimina la sua cartella locale, le automazioni, la cronologia delle chat e i worktree. Attiva l'opzione qui sotto per conservare la cartella del progetto locale e le automazioni come progetto normale."}),
  keepLocalProject: text('Keep local project folder and automations', '保留本地项目目录与自动化', '保留本機專案目錄與自動化', 'ローカルプロジェクトと自動化を残す', '로컬 프로젝트 폴더 및 자동화 유지', {"es":"Conservar la carpeta del proyecto local y las automatizaciones","fr":"Conserver le dossier du projet local et les automatisations","de":"Lokalen Projektordner und Automatisierungen behalten","pt-PT":"Manter pasta do projeto local e automatizações","pt-BR":"Manter pasta do projeto local e automações","id":"Simpan folder proyek lokal dan otomasi","zh-Hant-x-lzh":"保留本機專案目錄與自運","zh-Hans-x-lzh":"保留本机项目目录与自运","it":"Mantieni la cartella del progetto locale e le automazioni"}),
  resume: text('Resume Buddy', '恢复伙伴', '恢復夥伴', '仲間を再開', '동반자 재개', {"es":"Reanudar amigo","fr":"Réactiver l’ami","de":"Freund fortsetzen","pt-PT":"Retomar amigo","pt-BR":"Retomar amigo","id":"Lanjutkan Buddy","zh-Hant-x-lzh":"復起同伴","zh-Hans-x-lzh":"复起同伴","it":"Riattiva amico"}),
  resumeBody: text('Your buddy starts taking messages and background work again. History, memory and files are unchanged; automations you paused yourself stay paused.', '恢复后伙伴重新接收消息和后台工作。记录、记忆和文件不变，你手动暂停的自动化仍保持暂停。', '恢復後夥伴重新接收訊息和背景工作。記錄、記憶和檔案不變，你手動暫停的自動化仍保持暫停。', '再開すると、仲間はメッセージとバックグラウンド作業を再び受け付けます。履歴、記憶、ファイルは変わらず、手動で一時停止した自動化は一時停止のままです。', '재개하면 동반자가 메시지와 백그라운드 작업을 다시 받습니다. 기록, 기억, 파일은 그대로이며 직접 일시 중지한 자동화는 계속 일시 중지됩니다.', {"es":"Tu amigo vuelve a recibir mensajes y trabajo en segundo plano. El historial, la memoria y los archivos no cambian; las automatizaciones que pausaste manualmente siguen en pausa.","fr":"Votre ami recommence à recevoir des messages et à travailler en arrière-plan. L’historique, la mémoire et les fichiers restent inchangés ; les automatisations que vous avez vous-même mises en pause le restent.","de":"Dein Freund nimmt wieder Nachrichten und Hintergrundarbeiten an. Verlauf, Gedächtnis und Dateien bleiben unverändert; Automatisierungen, die du selbst pausiert hast, bleiben pausiert.","pt-PT":"O seu amigo volta a aceitar mensagens e trabalho em segundo plano. O histórico, a memória e os ficheiros permanecem inalterados; as automatizações que colocou em pausa manualmente continuam em pausa.","pt-BR":"Seu amigo volta a receber mensagens e tarefas em segundo plano. O histórico, a memória e os arquivos não mudam; as automações que você pausou manualmente permanecem pausadas.","id":"Buddy kamu kembali menerima pesan dan kerja di latar belakang. Riwayat, memori, dan file tidak berubah; Otomasi yang kamu jeda sendiri tetap dijeda.","zh-Hant-x-lzh":"復起之後，同伴重新受訊、行背景工作。記錄、記憶與卷不變；君手動暫停之自運仍暫停。","zh-Hans-x-lzh":"复起之后，同伴重新受讯、行背景工作。记录、记忆与卷不变；君手动暂停之自运仍暂停。","it":"Il tuo amico riprende a ricevere messaggi e a lavorare in background. Cronologia, memoria e file restano invariati; le automazioni che hai messo in pausa restano in pausa."}),
  save: text('Save Changes', '保存更改', '儲存變更', '変更を保存', '변경 사항 저장', {"es":"Guardar cambios","fr":"Enregistrer les modifications","de":"Änderungen speichern","pt-PT":"Guardar alterações","pt-BR":"Salvar alterações","id":"Simpan perubahan","zh-Hant-x-lzh":"存變更","zh-Hans-x-lzh":"存变更","it":"Salva modifiche"}),
  saved: text('Buddy settings saved', '伙伴设置已保存', '夥伴設定已儲存', '仲間の設定を保存しました', '동반자 설정을 저장했습니다', {"es":"Ajustes del amigo guardados","fr":"Paramètres de l’ami enregistrés","de":"Einstellungen des Freundes gespeichert","pt-PT":"Definições do amigo guardadas","pt-BR":"Configurações do amigo salvas","id":"Pengaturan Buddy disimpan","zh-Hant-x-lzh":"同伴規制已存","zh-Hans-x-lzh":"同伴规制已存","it":"Impostazioni dell’amico salvate"}),
  restarted: text('Buddy restarted; send a message to continue', '伙伴已重启，发送消息即可继续', '夥伴已重新啟動，傳送訊息即可繼續', '仲間を再起動しました。メッセージを送って続行できます', '동반자를 다시 시작했습니다. 메시지를 보내 계속하세요', {"es":"Amigo reiniciado; envía un mensaje para continuar","fr":"Ami redémarré ; envoyez un message pour continuer","de":"Freund neu gestartet; sende eine Nachricht, um fortzufahren","pt-PT":"Amigo reiniciado; envie uma mensagem para continuar","pt-BR":"Amigo reiniciado; envie uma mensagem para continuar","id":"Buddy dimulai ulang; kirim pesan untuk melanjutkan","zh-Hant-x-lzh":"同伴已重啟，遣訊即可續之","zh-Hans-x-lzh":"同伴已重启，遣讯即可续之","it":"Amico riavviato; invia un messaggio per continuare"}),
  deleted: text('Buddy deleted', '伙伴已删除', '夥伴已刪除', '仲間を削除しました', '동반자를 삭제했습니다', {"es":"Amigo eliminado","fr":"Ami supprimé","de":"Freund gelöscht","pt-PT":"Amigo eliminado","pt-BR":"Amigo excluído","id":"Buddy dihapus","zh-Hant-x-lzh":"同伴已刪","zh-Hans-x-lzh":"同伴已删","it":"Amico eliminato"}),
  warning: text('Operation completed with cleanup warnings. Check this buddy on your computer.', '操作已完成，但清理有待检查。请在电脑上检查此伙伴。', '操作已完成，但清理有待檢查。請在電腦上檢查此夥伴。', '操作は完了しましたが、クリーンアップの確認が必要です。パソコンでこの仲間を確認してください。', '작업은 완료되었지만 정리 내용을 확인해야 합니다. 컴퓨터에서 이 동반자를 확인하세요.', {"es":"Operación completada con advertencias de limpieza. Revisa este amigo en tu equipo.","fr":"Opération terminée avec des avertissements de nettoyage. Vérifiez cet ami sur votre ordinateur.","de":"Vorgang mit Warnungen bei der Bereinigung abgeschlossen. Überprüfe diesen Freund auf deinem Computer.","pt-PT":"Operação concluída com avisos de limpeza. Verifique este amigo no seu computador.","pt-BR":"Operação concluída com avisos de limpeza. Verifique este amigo no seu computador.","id":"Operasi selesai dengan peringatan pembersihan. Periksa buddy ini di komputer kamu.","zh-Hant-x-lzh":"操作已畢，然清理尚待察驗。請於機上察此同伴。","zh-Hans-x-lzh":"操作已毕，然清理尚待察验。请于机上察此同伴。","it":"Operazione completata con avvisi sulla pulizia. Controlla questo amico sul tuo computer."}),
};
const settingsRevision = ({ source, ...settings }: Settings) => createHash('sha256').update(JSON.stringify([
  source.currentVersion, source.name, source.description, source.avatar, source.status, settings,
])).digest('hex');

export function createBoundBotResourceActions(
  deps: Pick<BotRemoteSettingsDeps, 'owner' | 'assertOwner' | 'now'>,
  submitting = new Set<string>(),
) {
  const now = deps.now ?? Date.now;
  const bound = new Map<string, BoundGrant>();
  const bind = (context: RemoteResourceHostContext, resource: RemoteResource,
    check: BoundGrant['check'], run: BoundGrant['run']) => {
    const owner = deps.owner();
    deps.assertOwner(owner);
    const ids: Record<string, string> = {};
    const actions = (resource.actions ?? []).map(action => {
      for (const [id, grant] of bound) if (grant.expires <= now()) bound.delete(id);
      while (bound.size >= 2048) bound.delete(bound.keys().next().value!);
      const id = randomUUID(); ids[action.id] = id;
      bound.set(id, { owner, controller: context.controllerDeviceId, ref: resource.ref, expires: now() + 15 * 60_000, check,
        run: (request, assertAccess) => {
          if (action.disabled) throwIpcError('PRECONDITION_FAILED', 'Action unavailable');
          return run({ ...request, actionId: action.id }, assertAccess);
        } });
      return { ...action, id };
    });
    return { ...resource, actions, blocks: resource.blocks?.map(block => {
      const data = block.data && typeof block.data === 'object' ? block.data as Record<string, unknown> : {};
      return { ...block, data: { ...data, operationActions: ids,
        ...(typeof data.actionId === 'string' ? { actionId: ids[data.actionId] } : {}) } };
    }) };
  };
  const invoke = async (context: RemoteResourceHostContext, request: RemoteActionInvokeRequest, assertAccess = () => {}) => {
    const external = bound.get(request.actionId);
    if (!external) return;
    if (external.expires <= now() || external.controller !== context.controllerDeviceId
      || request.collectionId !== external.ref.collectionId || request.resourceRef?.collectionId !== external.ref.collectionId
      || request.resourceRef?.kind !== external.ref.kind || request.resourceRef?.id !== external.ref.id)
      throwIpcError('PRECONDITION_FAILED', 'Refresh before retrying');
    deps.assertOwner(external.owner);
    assertAccess();
    const lock = `${external.owner}:${external.ref.collectionId}:${external.ref.id}`;
    if (submitting.has(lock)) throwIpcError('PRECONDITION_FAILED', 'Resource is being updated');
    submitting.add(lock);
    try {
      await external.check();
      assertAccess();
      if (bound.get(request.actionId) !== external || external.expires <= now()) throwIpcError('PRECONDITION_FAILED', 'Action already submitted or expired');
      bound.delete(request.actionId);
      const response = await external.run(request, assertAccess);
      deps.assertOwner(external.owner);
      assertAccess();
      return response;
    } finally { submitting.delete(lock); }
  };
  return { bind, invoke };
}

export function botDeleteAction(id: string, clientPrimitives: readonly string[]) {
  return { id, label: copy.delete, tone: 'destructive',
    confirmation: { title: copy.delete, body: copy.deleteBody, confirmLabel: copy.delete },
    fields: clientPrimitives.includes(COMPANION_DELETE_KEEP_PROJECT_PRIMITIVE)
      ? [{ id: 'keepLocalProject', label: copy.keepLocalProject, kind: 'toggle' }]
      : [{ id: 'confirmName', label: copy.name, kind: 'text', required: true }] } satisfies RemoteActionDescriptor;
}

const botDeletionReceipts = new WeakMap<object, string>();

export function botDeleteResponse(botId: string, cleanupPending: boolean): RemoteActionInvokeResponse {
  const receipt: RemoteActionInvokeResponse = { effects: [
    { kind: 'refresh-collection', collectionId: 'teammates' },
    { kind: 'toast', message: cleanupPending ? copy.warning : copy.deleted },
  ] };
  botDeletionReceipts.set(receipt, botId);
  return receipt;
}

export function isBotDeletionReceipt(response: unknown, botId: string): boolean {
  return response !== null && typeof response === 'object' && botDeletionReceipts.get(response) === botId;
}

export function createBotRemoteSettingsResource(deps: BotRemoteSettingsDeps) {
  const grants = new Map<string, Grant>();
  const now = deps.now ?? Date.now;
  const submitting = new Set<string>();
  const bound = createBoundBotResourceActions(deps, submitting);
  const bindResource = async (context: RemoteResourceHostContext, resource: RemoteResource,
    readRevision: () => Promise<string>, run: (request: RemoteActionInvokeRequest) => Promise<RemoteActionInvokeResponse>) => {
    const owner = deps.owner();
    deps.assertOwner(owner);
    const revision = resource.revision;
    if (await readRevision() !== revision) throwIpcError('PRECONDITION_FAILED', 'Resource changed while reading');
    deps.assertOwner(owner);
    return bound.bind(context, resource, async () => {
      deps.assertOwner(owner);
      if (await readRevision() !== revision) throwIpcError('PRECONDITION_FAILED', 'Resource changed; refresh before retrying');
      deps.assertOwner(owner);
    }, request => run(request));
  };
  const issue = (context: RemoteResourceHostContext, owner: string, settings: Settings, operation: Operation): string => {
    const { source } = settings;
    for (const [id, grant] of grants) if (grant.expires <= now()) grants.delete(id);
    while (grants.size >= 1024) grants.delete(grants.keys().next().value!);
    const id = randomUUID();
    grants.set(id, { owner, controller: context.controllerDeviceId, botId: source.id, version: source.currentVersion, revision: settingsRevision(settings), operation, expires: now() + 15 * 60_000 });
    return id;
  };
  const get = async (context: RemoteResourceHostContext, botId: string, clientPrimitives: readonly string[]): Promise<RemoteResource> => {
    const owner = deps.owner();
    deps.assertOwner(owner);
    const settings = await deps.read(botId);
    deps.assertOwner(owner);
    const { source } = settings;
    const resource = botRemoteResourceFromSource(source);
    resource.revision = settingsRevision(settings);
    const actions: RemoteActionDescriptor[] = [];
    const modelGroupsData = () => {
      const groups = deps.modelGroups?.();
      return groups?.routes.length ? { modelGroups: groups } : {};
    };
    const form = (operation: Operation, fields: RemoteActionDescriptor['fields'], values: Record<string, unknown>) => {
      if (Object.values(values).some(value => typeof value === 'string' && value.length > 12_000)) {
        return { id: operation, primitive: 'markdown', title: copy[operation], fallbackMarkdown: Object.values(values).filter(value => typeof value === 'string').join('\n\n').slice(0, 60_000) };
      }
      const id = issue(context, owner, settings, operation);
      const preparing = source.invitation && source.invitation.stage !== 'ready'
        && !(source.invitation.stage === 'avatar' && source.canonicalSessionId);
      actions.push({ id, label: copy[operation], fields,
        ...(operation === 'profile' && preparing ? { disabled: true } : {}),
        ...(operation === 'permissions' ? { confirmation: { title: copy.permissions, body: copy.permissionWarning, confirmLabel: copy.save } } : {}) });
      return { id: operation, primitive: 'form', title: copy[operation], fallbackMarkdown: operation === 'models' ? settings.modelChain.map(route => [route.model, route.providerId, route.harness, route.effort, `Fast: ${route.fastMode}`].filter(Boolean).join(' · ')).join('\n') : copy[operation].fallback, data: { actionId: id, values, ...(operation === 'models' ? { acceptsModelSelection: true, ...modelGroupsData() } : {}) } };
    };
    resource.blocks = [
      form('profile', [{ id: 'name', kind: 'text', label: copy.name, required: true }, { id: 'description', kind: 'multiline', label: copy.description }, { id: 'identity', kind: 'multiline', label: copy.identity }], { name: source.name, description: source.description, identity: settings.identity }),
      form('memory', [{ id: 'memory', kind: 'toggle', label: copy.memoryEnabled }, { id: 'userContext', kind: 'multiline', label: copy.userContext }], { memory: settings.memory, userContext: settings.userContext }),
      form('permissions', [{ id: 'permissions', kind: 'select', label: copy.permissions, options: ['ask', 'auto', 'trusted'].map(value => ({ value, label: copy[value as 'ask' | 'auto' | 'trusted'] })) }], { permissions: settings.permissions }),
      form('models', [{ id: 'followsDefault', label: copy.followsDefault, kind: 'toggle' }, { id: 'modelChain', label: copy.models, kind: 'multiline' }],
        { followsDefault: settings.followsDefault, modelChain: serializeModelRoutes(settings.modelChain) }),
      ...(settings.projectMode ? [] : [{ id: 'connections', primitive: 'markdown' as const, fallbackMarkdown: [...settings.skills, ...settings.connections, ...settings.toolsets].join('\n') }]),
      ...(settings.projectMode ? [{ id: 'automations', primitive: 'list', fallbackMarkdown: '',
        data: { entries: [{ id: 'automations', title: automationsTitle, resourceId: `settings:${source.id}/automations` }] } }] : []),
    ];
    try {
      const skills = await deps.skills(botId);
      deps.assertOwner(owner);
      resource.blocks.push({ id: 'skills', primitive: 'markdown', fallbackMarkdown: skills.map(skill => `${skill.name}\n${skill.description}`).join('\n\n') });
    } catch { deps.assertOwner(owner); }
    if (deps.directHistory) {
      try {
        const history = await deps.directHistory(botId);
        deps.assertOwner(owner);
        resource.blocks.push({ id: 'direct', primitive: 'markdown', fallbackMarkdown: history });
      } catch { deps.assertOwner(owner); }
    }
    for (const operation of (source.status === 'paused' ? ['resume', 'delete'] : ['restart', 'delete']) as Array<'restart' | 'delete' | 'resume'>) {
      const id = issue(context, owner, settings, operation);
      actions.push(operation === 'delete' ? botDeleteAction(id, clientPrimitives) : {
        id, label: copy[operation], tone: 'neutral',
        confirmation: { title: copy[operation], body: operation === 'resume' ? copy.resumeBody : copy.restartBody, confirmLabel: copy[operation] },
      });
      resource.blocks.push({ id: operation, primitive: 'action', fallbackMarkdown: copy[operation].fallback, data: { actionId: actions.at(-1)!.id } });
    }
    resource.actions = actions;
    deps.assertOwner(owner);
    return resource;
  };
  const invoke = async (context: RemoteResourceHostContext, request: RemoteActionInvokeRequest): Promise<RemoteActionInvokeResponse> => {
    const response = await bound.invoke(context, request);
    if (response) return response;
    const grant = grants.get(request.actionId);
    if (!grant || grant.expires <= now() || grant.controller !== context.controllerDeviceId || grant.botId !== request.resourceRef?.id
      || request.collectionId !== 'teammates' || request.resourceRef?.collectionId !== 'teammates' || request.resourceRef?.kind !== 'bot')
      throwIpcError('PRECONDITION_FAILED', 'Refresh buddy settings before retrying');
    deps.assertOwner(grant.owner);
    const lock = `${grant.owner}:teammates:${grant.botId}`;
    if (submitting.has(lock)) throwIpcError('PRECONDITION_FAILED', 'Buddy is being updated');
    submitting.add(lock);
    try {
    const guard = async () => {
      deps.assertOwner(grant.owner);
      const current = await deps.read(grant.botId);
      deps.assertOwner(grant.owner);
      if (settingsRevision(current) !== grant.revision) throwIpcError('PRECONDITION_FAILED', 'Buddy settings changed; refresh before retrying');
    };
    await guard();
    const input = request.input ?? {};
    const allowed: readonly string[] = { models: ['followsDefault', 'modelChain', 'taskFollowsPrimary', 'taskModel'], profile: ['name', 'description', 'identity'], memory: ['memory', 'userContext'], permissions: ['permissions'], restart: [], resume: [], delete: ['keepLocalProject', 'confirmName'] }[grant.operation];
    if (Object.keys(input).some(key => !allowed.includes(key))) throwIpcError('INVALID_PARAMS', 'Unknown buddy field');
    const string = (key: string, max = 12_000) => {
      const value = input[key];
      if (typeof value !== 'string' || value.length > max) throwIpcError('INVALID_PARAMS', 'Invalid buddy field');
      return value;
    };
    let patch: Record<string, unknown> | null = null;
    if (grant.operation === 'profile') patch = {
      ...('name' in input ? { name: string('name', 200) } : {}),
      ...('description' in input ? { description: string('description') } : {}),
      ...('identity' in input ? { identitySource: string('identity') } : {}),
    };
    if (grant.operation === 'memory') {
      if ('memory' in input && typeof input.memory !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid memory setting');
      patch = {
        ...('userContext' in input ? { userContextSource: string('userContext') } : {}),
        ...('memory' in input ? { capabilities: { memory: input.memory } } : {}),
      };
    }
    if (grant.operation === 'models') {
      const settings = await deps.read(grant.botId); deps.assertOwner(grant.owner);
      if ('followsDefault' in input && typeof input.followsDefault !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid model preference');
      const followsDefault = input.followsDefault ?? settings.followsDefault;
      let chain = settings.modelChain;
      if ('modelChain' in input) {
        let value: unknown;
        try { value = JSON.parse(string('modelChain')); } catch { throwIpcError('INVALID_PARAMS', 'Invalid model chain'); }
        const submitted = parseRemoteBotModelChain(value);
        if (!submitted) throwIpcError('INVALID_PARAMS', 'Invalid model chain');
        chain = submitted;
        if (deps.fillModelGroups) { chain = await deps.fillModelGroups(chain); deps.assertOwner(grant.owner); }
      }
      const acceptsModelSelection = 'followsDefault' in input || 'modelChain' in input;
      patch = acceptsModelSelection ? {
        capabilities: { modelChainOverride: followsDefault ? null : chain, modelOverride: null },
        acceptSavedModelSelectionVersion: grant.version,
      } : {};
    }
    if (patch && !Object.keys(patch).length) throwIpcError('INVALID_PARAMS', 'No changed buddy fields');
    if (grant.operation === 'permissions') {
      if (!['ask', 'auto', 'trusted'].includes(String(input.permissions))) throwIpcError('INVALID_PARAMS', 'Invalid permissions');
      patch = { capabilities: { permissions: input.permissions } };
    }
    if (grant.operation === 'delete') {
      if ('keepLocalProject' in input && typeof input.keepLocalProject !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'Invalid delete option');
      }
      if ('confirmName' in input) string('confirmName', 200);
    }
    if (grants.get(request.actionId) !== grant)
      throwIpcError('PRECONDITION_FAILED', 'Action already submitted; refresh buddy settings');
    grants.delete(request.actionId);
    let warnings: string[] | undefined;
    if (patch) await deps.update({ id: grant.botId, ...patch }, grant.version);
    else if (grant.operation === 'restart' || grant.operation === 'delete' || grant.operation === 'resume')
      ({ warnings } = await deps.lifecycle(
        grant.botId,
        grant.operation,
        grant.operation === 'delete'
          ? {
              ...(typeof input.confirmName === 'string' ? { confirmName: input.confirmName } : {}),
              keepLocalProject: input.keepLocalProject === true,
            }
          : undefined,
        guard,
      ));
    else throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Action unavailable');
    deps.assertOwner(grant.owner);
    if (grant.operation === 'delete') return botDeleteResponse(grant.botId, !!warnings?.length);
    return { effects: [
      { kind: 'refresh-collection', collectionId: request.collectionId },
      { kind: 'refresh-resource', ref: request.resourceRef! },
      { kind: 'toast', message: warnings?.length ? copy.warning : grant.operation === 'restart' ? copy.restarted : copy.saved },
    ] };
    } finally { submitting.delete(lock); }
  };
  return { get, invoke, bindResource };
}
