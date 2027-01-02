import AppKit
import ApplicationServices
import Foundation

private let systemSettingsBundleIdentifier = "com.apple.systempreferences"
private let sidebarOutlineIdentifier = "com.apple.settings.sidebar.collectionView"
private let cardWidth: CGFloat = 360
private let remoteCardWidth: CGFloat = 392
private let cardGap: CGFloat = 10
private let remoteDesktopBundle = "CindyRemoteDaemon.app"
private let trackingInterval: TimeInterval = 0.16
private let listProbeInterval: TimeInterval = 0.45
private let listProbeDragInterval: TimeInterval = 0.2
private let settingsPaneSettleInterval: TimeInterval = 3
private let enabledRowGrace: TimeInterval = 8
private let pickerSelectionGrace: TimeInterval = 8
private let recentDropWindow: TimeInterval = 45
private let motionFast: TimeInterval = 0.15
private let motionBase: TimeInterval = 0.2
private let completeHold: TimeInterval = 1.1

private enum GuideLocale: String, CaseIterable {
    case zhCN = "zh-CN"
    case zhTW = "zh-TW"
    case en
    case ja
    case ko
    case es
    case fr
    case de
    case ptPT = "pt-PT"
    case ptBR = "pt-BR"
    case id
    case lzh = "zh-Hant-x-lzh"
    case lzhHans = "zh-Hans-x-lzh"
}

private struct RemoteGuidePlacement {
    enum Direction: String {
        case left, right, up, down
    }
    let frame: NSRect
    let direction: Direction

    init(size: NSSize, settings: NSRect, visible: NSRect) {
        let bounds = visible.insetBy(dx: 8, dy: 8)
        let gap = cardGap
        let left = settings.minX - gap - size.width
        let right = settings.maxX + gap
        let top = settings.maxY - 76 - size.height
        let listX = settings.maxX - size.width
        let origin: NSPoint
        if right + size.width <= bounds.maxX {
            origin = NSPoint(x: right, y: top)
            direction = .left
        } else if left >= bounds.minX {
            origin = NSPoint(x: left, y: top)
            direction = .right
        } else if bounds.minX + size.width <= settings.minX + 180 {
            origin = NSPoint(x: bounds.minX, y: top)
            direction = .right
        } else if settings.minY - size.height - gap >= bounds.minY {
            origin = NSPoint(x: listX, y: settings.minY - size.height - gap)
            direction = .up
        } else if settings.maxY + size.height + gap <= bounds.maxY {
            origin = NSPoint(x: listX, y: settings.maxY + gap)
            direction = .down
        } else {
            origin = NSPoint(x: bounds.minX, y: bounds.minY)
            direction = .right
        }
        frame = NSRect(
            x: max(bounds.minX, min(origin.x, bounds.maxX - size.width)),
            y: max(bounds.minY, min(origin.y, bounds.maxY - size.height)),
            width: size.width, height: size.height
        )
    }
}

private struct GuideCopy {
    static let recordingWithAudio = "录屏与系统录音"

    let close: String
    let accessibility: String
    let screenRecording: String
    let protectionOverride: String
    let stepOf: String
    let pickerTitle: String
    let pickerDropTitle: String
    let pickerRetry: String
    let pickerSelection: String
    let pickerOpen: String
    let pickerAdd: String
    let remoteDragTitle: String
    let controlAddTitle: String
    let reviewControl: String
    let copyPath: String
    let manualAdd: String
    let pathCopied: String
    let dragHint: String
    let waiting: String
    let dragTitle: String
    let dragSubtitle: String
    let dropTitle: String
    let dropHere: String
    let confirmTitle: String
    let confirmSubtitle: String
    let turnOnTitle: String
    let turnOnFound: String
    let turnOnSearch: String
    let turnThisOn: String
    let verifyingTitle: String
    let verifyingSubtitle: String
    let staleTitle: String
    let staleSubtitle: String
    let doneTitle: String
    let readyTitle: String
    let wholeMac: String

    func app(_ template: String, _ app: String) -> String {
        template.replacingOccurrences(of: "{{app}}", with: app)
    }

    func permission(_ template: String, _ permission: String) -> String {
        template.replacingOccurrences(of: "{{permission}}", with: permission)
    }

    func picker(_ template: String, adding: Bool) -> String {
        template.replacingOccurrences(of: "{{button}}", with: adding ? pickerAdd : pickerOpen)
    }

    func step(_ index: Int, of total: Int) -> String {
        stepOf.replacingOccurrences(of: "{{n}}", with: String(index))
            .replacingOccurrences(of: "{{total}}", with: String(total))
    }

    static func resolve(_ locale: GuideLocale) -> GuideCopy {
        switch locale {
        case .zhCN:
            return GuideCopy(
                close: "关闭", accessibility: "辅助功能", screenRecording: "屏幕录制",
                protectionOverride: "系统与App保护覆盖",
                stepOf: "第 {{n}} 步，共 {{total}} 步",
                pickerTitle: "点「录屏与系统录音」列表下的「＋」，再把下方 App 拖进文件选择窗口",
                pickerDropTitle: "把下方 App 拖进文件选择窗口，再点「{{button}}」",
                pickerRetry: "若仍未生效，选中 App 点「−」移除，再点「＋」重新添加",
                pickerSelection: "核对选中的 App，点「{{button}}」后按系统提示授权",
                pickerOpen: "打开", pickerAdd: "添加",
                remoteDragTitle: "列表里没有？将下方 App 拖入列表，再打开开关",
                controlAddTitle: "点「＋」选择下方 App。已在列表里？点它右侧的 ⓘ", reviewControl: "点 App 旁的 ⓘ，核对权限后允许整机控制",
                copyPath: "复制 App 路径", manualAdd: "仍没出现？复制 App 路径，再点列表下方的「＋」",
                pathCopied: "路径已复制。点列表下方的「＋」，按 ⇧⌘G，粘贴路径并回车。",
                dragHint: "按住拖动", waiting: "等待你开启",
                dragTitle: "拖到上方列表里", dragSubtitle: "松手后按系统提示确认即可",
                dropTitle: "松手放进列表任意位置", dropHere: "松手放这里",
                confirmTitle: "在系统弹窗里确认", confirmSubtitle: "用触控 ID 或输入这台 Mac 的登录密码",
                turnOnTitle: "打开「{{app}}」的开关", turnOnFound: "已在上方列表中圈出",
                turnOnSearch: "在上方列表里找到它，打开右侧开关", turnThisOn: "打开这个开关",
                verifyingTitle: "已打开，正在生效", verifyingSubtitle: "稍等几秒，不用其他操作",
                staleTitle: "开关已打开，但还没生效",
                staleSubtitle: "选中它按列表下方的「−」移除，再把图标拖进来",
                doneTitle: "{{permission}}已开启", readyTitle: "Computer Use 已就绪",
                wholeMac: "远程键鼠需要控制整台 Mac，确认后再允许"
            )
        case .zhTW:
            return GuideCopy(
                close: "關閉", accessibility: "輔助使用", screenRecording: "螢幕錄製",
                protectionOverride: "覆蓋系統與App防護",
                stepOf: "第 {{n}} 步，共 {{total}} 步",
                pickerTitle: "按錄影列表下方的「＋」，再將下方 App 拖至檔案選擇視窗",
                pickerDropTitle: "將下方 App 拖到檔案選擇視窗，再按「{{button}}」",
                pickerRetry: "若仍未生效，選取 App 按「−」移除，再按「＋」重新加入",
                pickerSelection: "確認所選 App，按「{{button}}」並依系統提示授權",
                pickerOpen: "打開", pickerAdd: "加入",
                remoteDragTitle: "列表中沒有？將下方 App 拖入列表，再開啟開關",
                controlAddTitle: "按「＋」選擇下方 App。已在列表中？按右側的 ⓘ", reviewControl: "按一下 App 旁的 ⓘ，確認權限後允許控制整台 Mac",
                copyPath: "拷貝 App 路徑", manualAdd: "仍未出現？拷貝 App 路徑，再按列表下方的「＋」",
                pathCopied: "已拷貝路徑。按列表下方的「＋」，按 ⇧⌘G，貼上路徑並按 Return。",
                dragHint: "按住拖曳", waiting: "等待你開啟",
                dragTitle: "拖到上方列表中", dragSubtitle: "放開後依系統提示確認即可",
                dropTitle: "放到列表中任何位置", dropHere: "放在這裡",
                confirmTitle: "在系統視窗中確認", confirmSubtitle: "使用 Touch ID 或輸入這台 Mac 的登入密碼",
                turnOnTitle: "開啟「{{app}}」的開關", turnOnFound: "已在上方列表中標出",
                turnOnSearch: "在上方列表中找到它，開啟右側開關", turnThisOn: "開啟這個開關",
                verifyingTitle: "已開啟，正在生效", verifyingSubtitle: "請稍候幾秒，不需其他操作",
                staleTitle: "開關已開啟，但尚未生效",
                staleSubtitle: "選取它並按列表下方的「−」移除，再把圖像拖進來",
                doneTitle: "{{permission}}已開啟", readyTitle: "Computer Use 已準備就緒",
                wholeMac: "遠端鍵鼠需要控制整台 Mac，確認後再允許"
            )
        case .ja:
            return GuideCopy(
                close: "閉じる", accessibility: "アクセシビリティ", screenRecording: "画面収録",
                protectionOverride: "システムとアプリの保護の上書き",
                stepOf: "ステップ {{n}}/{{total}}",
                pickerTitle: "画面収録リスト下の「＋」を押し、下のアプリをファイル選択画面にドラッグ",
                pickerDropTitle: "下のアプリをファイル選択画面にドラッグし、「{{button}}」をクリックします。",
                pickerRetry: "反映されない場合はアプリを選択し、「−」で削除して「＋」で再追加します。",
                pickerSelection: "選択したアプリを確認し、「{{button}}」を押して許可します",
                pickerOpen: "開く", pickerAdd: "追加",
                remoteDragTitle: "一覧にない場合は下のアプリをドラッグし、オンにします",
                controlAddTitle: "「＋」で下のアプリを選択します。一覧にある場合は右の ⓘ をクリックします。", reviewControl: "アプリの横の ⓘ で Mac 全体の制御権限を確認します",
                copyPath: "パスをコピー", manualAdd: "表示されない場合はパスをコピーし、リストの「＋」をクリック",
                pathCopied: "コピーしました。「＋」をクリックし、⇧⌘G でパスを貼り付けて Return を押します。",
                dragHint: "ドラッグ", waiting: "操作待ち",
                dragTitle: "上のリストにドラッグ", dragSubtitle: "その後、macOS の確認に応じてください",
                dropTitle: "リストのどこにでもドロップ", dropHere: "ここにドロップ",
                confirmTitle: "システムのダイアログで確認", confirmSubtitle: "Touch ID またはこの Mac のログインパスワードを使用",
                turnOnTitle: "{{app}} をオンにする", turnOnFound: "上のリストで囲んで示しています",
                turnOnSearch: "上のリストで見つけて、右のスイッチをオンにします", turnThisOn: "このスイッチをオン",
                verifyingTitle: "オンにしました。反映中", verifyingSubtitle: "数秒お待ちください",
                staleTitle: "オンですが、まだ有効になっていません",
                staleSubtitle: "選択してリスト下の「−」で削除し、アイコンをもう一度ドラッグ",
                doneTitle: "{{permission}}がオンになりました", readyTitle: "Computer Use の準備ができました",
                wholeMac: "リモート操作には Mac 全体の制御が必要です。確認してから許可してください"
            )
        case .ko:
            return GuideCopy(
                close: "닫기", accessibility: "손쉬운 사용", screenRecording: "화면 기록",
                protectionOverride: "시스템 및 앱 보호 기능 오버라이드",
                stepOf: "{{total}}단계 중 {{n}}단계",
                pickerTitle: "화면 기록 목록 아래 +를 클릭한 뒤 아래 앱을 파일 선택 창으로 드래그하세요.",
                pickerDropTitle: "아래 앱을 파일 선택 창으로 드래그하고 {{button}}를 누르세요.",
                pickerRetry: "계속 안 되면 앱을 선택해 −로 제거한 뒤 +로 다시 추가하세요.",
                pickerSelection: "선택한 앱을 확인하고 {{button}}를 클릭한 뒤 안내에 따라 허용하세요.",
                pickerOpen: "열기", pickerAdd: "추가",
                remoteDragTitle: "목록에 없으면 아래 앱을 목록으로 드래그하고 켜세요",
                controlAddTitle: "+를 눌러 아래 앱을 선택하세요. 이미 목록에 있으면 옆에 있는 ⓘ를 누르세요.", reviewControl: "앱 옆의 ⓘ에서 Mac 전체 제어 권한을 확인하세요",
                copyPath: "경로 복사", manualAdd: "목록에 없으면 경로를 복사하고 목록 아래의 +를 클릭하세요.",
                pathCopied: "복사했습니다. +를 클릭하고 ⇧⌘G를 누른 뒤 경로를 붙여넣고 Return을 누르세요.",
                dragHint: "드래그", waiting: "켜기 대기",
                dragTitle: "위 목록으로 드래그하세요", dragSubtitle: "그다음 macOS 안내에 따라 확인하세요",
                dropTitle: "목록 아무 곳에나 놓으세요", dropHere: "여기에 놓기",
                confirmTitle: "시스템 창에서 확인하세요", confirmSubtitle: "Touch ID 또는 이 Mac의 로그인 암호를 사용하세요",
                turnOnTitle: "{{app}} 켜기", turnOnFound: "위 목록에 표시해 두었습니다",
                turnOnSearch: "위 목록에서 찾아 오른쪽 스위치를 켜세요", turnThisOn: "이 스위치 켜기",
                verifyingTitle: "켜짐, 적용 중", verifyingSubtitle: "몇 초만 기다려 주세요",
                staleTitle: "켜져 있지만 아직 적용되지 않았습니다",
                staleSubtitle: "선택한 뒤 목록 아래 − 로 제거하고, 아이콘을 다시 드래그하세요",
                doneTitle: "{{permission}} 켜짐", readyTitle: "Computer Use 준비 완료",
                wholeMac: "원격 제어에는 Mac 전체 제어 권한이 필요합니다. 확인 후 허용하세요"
            )
        case .es:
            return GuideCopy(
                close: "Cerrar", accessibility: "Accesibilidad", screenRecording: "Grabación de pantalla",
                protectionOverride: "Anulación de las protecciones del sistema y las apps",
                stepOf: "Paso {{n}} de {{total}}",
                pickerTitle: "Pulsa + bajo la lista de grabación y arrastra la app al selector de archivos.",
                pickerDropTitle: "Arrastra la app al selector de archivos y pulsa {{button}}.",
                pickerRetry: "Si sigue sin funcionar, selecciona la app, pulsa − y vuelve a añadirla con +.",
                pickerSelection: "Comprueba la app, pulsa {{button}} y sigue las indicaciones.",
                pickerOpen: "Abrir", pickerAdd: "Añadir",
                remoteDragTitle: "Si falta la app, arrástrala a la lista y actívala.",
                controlAddTitle: "Pulsa + y elige la app de abajo. Si ya aparece, pulsa ⓘ a su lado.", reviewControl: "Pulsa ⓘ y revisa el control de todo el Mac.",
                copyPath: "Copiar ruta", manualAdd: "¿No aparece? Copia la ruta y pulsa + bajo la lista.",
                pathCopied: "Ruta copiada. Pulsa +, luego ⇧⌘G, pega la ruta y pulsa Intro.",
                dragHint: "Arrastrar", waiting: "En espera",
                dragTitle: "Arrastra esto a la lista de arriba", dragSubtitle: "Después, confirma cuando macOS lo pida",
                dropTitle: "Suéltalo en cualquier parte de la lista", dropHere: "Suelta aquí",
                confirmTitle: "Confirma en el aviso del sistema", confirmSubtitle: "Usa Touch ID o la contraseña de tu Mac",
                turnOnTitle: "Activa {{app}}", turnOnFound: "Está resaltado en la lista de arriba",
                turnOnSearch: "Búscalo en la lista de arriba y activa su interruptor", turnThisOn: "Activa esto",
                verifyingTitle: "Activado, aplicando", verifyingSubtitle: "Tarda unos segundos",
                staleTitle: "Está activado, pero aún no funciona",
                staleSubtitle: "Selecciónalo, pulsa − bajo la lista y vuelve a arrastrar el icono",
                doneTitle: "{{permission}} activado", readyTitle: "Computer Use está listo",
                wholeMac: "El control remoto necesita todo tu Mac. Revísalo antes de permitirlo."
            )
        case .fr:
            return GuideCopy(
                close: "Fermer", accessibility: "Accessibilité", screenRecording: "Enregistrement de l’écran",
                protectionOverride: "Ignorer les protections du système et des apps",
                stepOf: "Étape {{n}} sur {{total}}",
                pickerTitle: "Cliquez sur + sous la liste de capture et glissez l’app dans le sélecteur de fichiers.",
                pickerDropTitle: "Glissez l’app dans le sélecteur de fichiers puis cliquez sur {{button}}.",
                pickerRetry: "Si nécessaire, sélectionnez l’app, retirez-la avec − puis rajoutez-la avec +.",
                pickerSelection: "Vérifiez l’app, cliquez sur {{button}} et suivez les instructions.",
                pickerOpen: "Ouvrir", pickerAdd: "Ajouter",
                remoteDragTitle: "App absente ? Glissez-la dans la liste et activez-la.",
                controlAddTitle: "Cliquez sur + et choisissez l’app ci-dessous. Déjà dans la liste ? Cliquez sur ⓘ.", reviewControl: "Cliquez sur ⓘ et vérifiez le contrôle de tout le Mac.",
                copyPath: "Copier le chemin", manualAdd: "App absente ? Copiez le chemin et cliquez sur + sous la liste.",
                pathCopied: "Chemin copié. Cliquez sur +, tapez ⇧⌘G, collez le chemin et validez.",
                dragHint: "Faire glisser", waiting: "En attente",
                dragTitle: "Faites glisser ceci dans la liste", dragSubtitle: "Puis confirmez quand macOS le demande",
                dropTitle: "Déposez-le n’importe où dans la liste", dropHere: "Déposez ici",
                confirmTitle: "Confirmez dans la fenêtre du système", confirmSubtitle: "Utilisez Touch ID ou le mot de passe de votre Mac",
                turnOnTitle: "Activez {{app}}", turnOnFound: "Il est mis en évidence dans la liste",
                turnOnSearch: "Trouvez-le dans la liste et activez son interrupteur", turnThisOn: "Activer ceci",
                verifyingTitle: "Activé, application en cours", verifyingSubtitle: "Cela prend quelques secondes",
                staleTitle: "Activé, mais pas encore effectif",
                staleSubtitle: "Sélectionnez-le, cliquez sur − sous la liste, puis refaites glisser l’icône",
                doneTitle: "{{permission}} activé", readyTitle: "Computer Use est prêt",
                wholeMac: "Le contrôle à distance nécessite tout votre Mac. Vérifiez avant d’autoriser."
            )
        case .de:
            return GuideCopy(
                close: "Schließen", accessibility: "Bedienungshilfen", screenRecording: "Bildschirmaufnahme",
                protectionOverride: "Umgehen von Schutzfunktionen für System und Apps",
                stepOf: "Schritt {{n}} von {{total}}",
                pickerTitle: "Klicke unter der Aufnahmeliste auf + und ziehe die App in die Dateiauswahl.",
                pickerDropTitle: "Ziehe die App in die Dateiauswahl und klicke auf „{{button}}“.",
                pickerRetry: "Bei Bedarf die App auswählen, mit − entfernen und mit + neu hinzufügen.",
                pickerSelection: "Prüfe die App, klicke auf „{{button}}“ und folge den Anweisungen.",
                pickerOpen: "Öffnen", pickerAdd: "Hinzufügen",
                remoteDragTitle: "App fehlt? Ziehe sie in die Liste und aktiviere sie.",
                controlAddTitle: "Klicke auf + und wähle die App unten. Schon gelistet? Klicke daneben auf ⓘ.", reviewControl: "Prüfe unter ⓘ den Zugriff auf den gesamten Mac.",
                copyPath: "Pfad kopieren", manualAdd: "App fehlt? Kopiere den Pfad und klicke unter der Liste auf +.",
                pathCopied: "Pfad kopiert. Klicke auf +, drücke ⇧⌘G, füge den Pfad ein und drücke Return.",
                dragHint: "Ziehen", waiting: "Warten",
                dragTitle: "In die Liste oben ziehen", dragSubtitle: "Dann bestätigen, wenn macOS fragt",
                dropTitle: "Irgendwo in der Liste ablegen", dropHere: "Hier ablegen",
                confirmTitle: "Im Systemdialog bestätigen", confirmSubtitle: "Mit Touch ID oder dem Mac-Anmeldepasswort",
                turnOnTitle: "{{app}} aktivieren", turnOnFound: "In der Liste oben markiert",
                turnOnSearch: "In der Liste oben suchen und den Schalter aktivieren", turnThisOn: "Hier aktivieren",
                verifyingTitle: "Aktiviert, wird übernommen", verifyingSubtitle: "Das dauert ein paar Sekunden",
                staleTitle: "Aktiviert, aber noch nicht wirksam",
                staleSubtitle: "Auswählen, unter der Liste auf − klicken und das Symbol erneut hineinziehen",
                doneTitle: "{{permission}} aktiviert", readyTitle: "Computer Use ist bereit",
                wholeMac: "Fernsteuerung braucht deinen ganzen Mac. Vor dem Erlauben prüfen."
            )
        case .ptPT:
            return GuideCopy(
                close: "Fechar", accessibility: "Acessibilidade", screenRecording: "Gravação do ecrã",
                protectionOverride: "Anulação das proteções do sistema e das aplicações",
                stepOf: "Passo {{n}} de {{total}}",
                pickerTitle: "Clique em + sob a lista de gravação e arraste a app para o seletor de ficheiros.",
                pickerDropTitle: "Arraste a app para o seletor de ficheiros e clique em {{button}}.",
                pickerRetry: "Se necessário, selecione a app, remova-a com − e volte a adicioná-la com +.",
                pickerSelection: "Verifique a app, clique em {{button}} e siga as instruções.",
                pickerOpen: "Abrir", pickerAdd: "Adicionar",
                remoteDragTitle: "Não aparece? Arraste para a lista e ative.",
                controlAddTitle: "Clique em + e escolha a app abaixo. Se já constar da lista, clique em ⓘ.", reviewControl: "Clique em ⓘ e reveja o acesso a todo o Mac.",
                copyPath: "Copiar caminho", manualAdd: "Não aparece? Copie o caminho e clique em + sob a lista.",
                pathCopied: "Caminho copiado. Clique em +, prima ⇧⌘G, cole o caminho e prima Return.",
                dragHint: "Arrastar", waiting: "A aguardar",
                dragTitle: "Arraste isto para a lista acima", dragSubtitle: "Depois confirme quando o macOS pedir",
                dropTitle: "Largue-o em qualquer ponto da lista", dropHere: "Largue aqui",
                confirmTitle: "Confirme no aviso do sistema", confirmSubtitle: "Use o Touch ID ou a palavra-passe do Mac",
                turnOnTitle: "Ative o {{app}}", turnOnFound: "Está destacado na lista acima",
                turnOnSearch: "Encontre-o na lista acima e ative o interruptor", turnThisOn: "Ative isto",
                verifyingTitle: "Ativado, a aplicar", verifyingSubtitle: "Demora alguns segundos",
                staleTitle: "Está ativado, mas ainda não funciona",
                staleSubtitle: "Selecione-o, clique em − por baixo da lista e volte a arrastar o ícone",
                doneTitle: "{{permission}} ativada", readyTitle: "Computer Use está pronto",
                wholeMac: "O controlo remoto precisa de todo o Mac. Reveja antes de permitir."
            )
        case .ptBR:
            return GuideCopy(
                close: "Fechar", accessibility: "Acessibilidade", screenRecording: "Gravação de Tela",
                protectionOverride: "Ignorar Proteção do Sistema e dos Apps",
                stepOf: "Etapa {{n}} de {{total}}",
                pickerTitle: "Clique em + abaixo da lista de gravação e arraste o app para o seletor de arquivos.",
                pickerDropTitle: "Arraste o app para o seletor de arquivos e clique em {{button}}.",
                pickerRetry: "Se necessário, selecione o app, remova com − e adicione novamente com +.",
                pickerSelection: "Confira o app, clique em {{button}} e siga as instruções.",
                pickerOpen: "Abrir", pickerAdd: "Adicionar",
                remoteDragTitle: "Não aparece? Arraste para a lista e ative.",
                controlAddTitle: "Clique em + e escolha o app abaixo. Se já estiver na lista, clique em ⓘ.", reviewControl: "Clique em ⓘ e reveja o acesso a todo o Mac.",
                copyPath: "Copiar caminho", manualAdd: "Não aparece? Copie o caminho e clique em + abaixo da lista.",
                pathCopied: "Caminho copiado. Clique em +, pressione ⇧⌘G, cole o caminho e pressione Enter.",
                dragHint: "Arrastar", waiting: "Aguardando",
                dragTitle: "Arraste isto para a lista acima", dragSubtitle: "Depois confirme quando o macOS pedir",
                dropTitle: "Solte em qualquer lugar da lista", dropHere: "Solte aqui",
                confirmTitle: "Confirme no aviso do sistema", confirmSubtitle: "Use o Touch ID ou a senha do Mac",
                turnOnTitle: "Ative o {{app}}", turnOnFound: "Está destacado na lista acima",
                turnOnSearch: "Encontre-o na lista acima e ative a chave", turnThisOn: "Ative isto",
                verifyingTitle: "Ativado, aplicando", verifyingSubtitle: "Leva alguns segundos",
                staleTitle: "Está ativado, mas ainda não funciona",
                staleSubtitle: "Selecione-o, clique em − abaixo da lista e arraste o ícone de novo",
                doneTitle: "{{permission}} ativada", readyTitle: "Computer Use está pronto",
                wholeMac: "O controle remoto precisa do Mac inteiro. Revise antes de permitir."
            )
        case .lzh:
            return GuideCopy(
                close: "闔", accessibility: "輔助使用", screenRecording: "螢幕錄製",
                protectionOverride: "覆蓋系統與App防護",
                stepOf: "第 {{n}} 步，凡 {{total}} 步",
                pickerTitle: "按錄影列下「＋」，再拖下方 App 至選檔窗",
                pickerDropTitle: "曳下方應用至選檔窗，按「{{button}}」。",
                pickerRetry: "若仍未效，選之，按「−」移除，再按「＋」加入。",
                pickerSelection: "核對所選 App，按「{{button}}」，依提示授權",
                pickerOpen: "打開", pickerAdd: "加入",
                remoteDragTitle: "列表中沒有？將下方 App 拖入列表，再開啟開關",
                controlAddTitle: "按「＋」選下方應用。若已在列，按右側 ⓘ。", reviewControl: "按一下 App 旁的 ⓘ，確認權限後允許控制整台 Mac",
                copyPath: "拷貝 App 路徑", manualAdd: "仍未出現？拷貝 App 路徑，再按列表下方的「＋」",
                pathCopied: "已拷貝路徑。按列表下方的「＋」，按 ⇧⌘G，貼上路徑並按 Return。",
                dragHint: "按住拖曳", waiting: "待君開啟",
                dragTitle: "曳之入上列", dragSubtitle: "釋之，依系統所示確認",
                dropTitle: "釋於列中任處", dropHere: "釋於此",
                confirmTitle: "於系統之窗確認", confirmSubtitle: "以 Touch ID 或此 Mac 之登入密碼",
                turnOnTitle: "啟「{{app}}」之開關", turnOnFound: "已於上列標之",
                turnOnSearch: "於上列尋之，啟其右開關", turnThisOn: "啟此開關",
                verifyingTitle: "已啟，生效中", verifyingSubtitle: "稍候數息",
                staleTitle: "開關已啟，然未生效",
                staleSubtitle: "擇之，按列下「−」去之，復曳圖入列",
                doneTitle: "{{permission}}已啟", readyTitle: "Computer Use 已備",
                wholeMac: "遠端鍵鼠須御全機，察而後許"
            )
        case .lzhHans:
            return GuideCopy(
                close: "阖", accessibility: "辅助功能", screenRecording: "屏幕录制",
                protectionOverride: "系统与App保护覆盖",
                stepOf: "第 {{n}} 步，凡 {{total}} 步",
                pickerTitle: "点录屏列下「＋」，再拖下方 App 至选档窗",
                pickerDropTitle: "曳下方应用至选档窗，点「{{button}}」。",
                pickerRetry: "若仍未效，选之，点「−」移除，再点「＋」添加。",
                pickerSelection: "核对所选 App，点「{{button}}」，依提示授权",
                pickerOpen: "打开", pickerAdd: "添加",
                remoteDragTitle: "列表里没有？将下方 App 拖入列表，再打开开关",
                controlAddTitle: "点「＋」选下方应用。若已在列，点右侧 ⓘ。", reviewControl: "点 App 旁的 ⓘ，核对权限后允许整机控制",
                copyPath: "复制 App 路径", manualAdd: "仍没出现？复制 App 路径，再点列表下方的「＋」",
                pathCopied: "路径已复制。点列表下方的「＋」，按 ⇧⌘G，粘贴路径并回车。",
                dragHint: "按住拖动", waiting: "待君打开",
                dragTitle: "曳之入上列", dragSubtitle: "释之，依系统所示确认",
                dropTitle: "释于列中任处", dropHere: "释于此",
                confirmTitle: "于系统之窗确认", confirmSubtitle: "以触控 ID 或此 Mac 之登录密码",
                turnOnTitle: "启「{{app}}」之开关", turnOnFound: "已于上列标之",
                turnOnSearch: "于上列寻之，启其右开关", turnThisOn: "启此开关",
                verifyingTitle: "已启，生效中", verifyingSubtitle: "稍候数息",
                staleTitle: "开关已启，然未生效",
                staleSubtitle: "择之，按列下「−」去之，复曳图入列",
                doneTitle: "{{permission}}已启", readyTitle: "Computer Use 已备",
                wholeMac: "远程键鼠须御全机，察而后许"
            )
        case .id:
            return GuideCopy(
                close: "Tutup", accessibility: "Aksesibilitas", screenRecording: "Perekaman Layar",
                protectionOverride: "Pengabaian Perlindungan Sistem & App",
                stepOf: "Langkah {{n}} dari {{total}}",
                pickerTitle: "Klik + di bawah daftar rekaman layar, lalu seret app ke pemilih file.",
                pickerDropTitle: "Seret app ke pemilih file, lalu klik {{button}}.",
                pickerRetry: "Jika belum berfungsi, pilih app, hapus dengan − dan tambahkan lagi dengan +.",
                pickerSelection: "Periksa app, klik {{button}}, lalu ikuti petunjuk sistem.",
                pickerOpen: "Buka", pickerAdd: "Tambah",
                remoteDragTitle: "Belum ada? Seret app ke daftar, lalu nyalakan.",
                controlAddTitle: "Klik + dan pilih app di bawah. Jika sudah tercantum, klik ⓘ di sebelahnya.", reviewControl: "Klik ⓘ untuk meninjau izin mengontrol seluruh Mac.",
                copyPath: "Salin jalur", manualAdd: "Belum muncul? Salin jalur dan klik + di bawah daftar.",
                pathCopied: "Jalur disalin. Klik +, tekan ⇧⌘G, tempel jalur, lalu tekan Return.",
                dragHint: "Seret", waiting: "Menunggu",
                dragTitle: "Seret ke daftar di atas", dragSubtitle: "Lalu konfirmasikan saat diminta macOS",
                dropTitle: "Lepaskan di dalam daftar", dropHere: "Lepaskan di sini",
                confirmTitle: "Konfirmasi di dialog sistem", confirmSubtitle: "Gunakan Touch ID atau kata sandi masuk Mac ini",
                turnOnTitle: "Aktifkan {{app}}", turnOnFound: "App ditandai di daftar",
                turnOnSearch: "Cari app di daftar dan aktifkan sakelarnya", turnThisOn: "Aktifkan ini",
                verifyingTitle: "Sudah aktif, menunggu izin", verifyingSubtitle: "Tunggu beberapa detik",
                staleTitle: "Izin belum berlaku",
                staleSubtitle: "Pilih app, klik − di bawah daftar, lalu seret kembali ikonnya",
                doneTitle: "{{permission}} aktif", readyTitle: "Computer Use siap",
                wholeMac: "Periksa izin kontrol seluruh Mac sebelum mengizinkan akses jarak jauh."
            )
        case .en:
            return GuideCopy(
                close: "Close", accessibility: "Accessibility", screenRecording: "Screen Recording",
                protectionOverride: "System & App Protection Override",
                stepOf: "Step {{n}} of {{total}}",
                pickerTitle: "Click + below the screen recording list, then drag this app into the file picker.",
                pickerDropTitle: "Drag the app below into the file picker, then click {{button}}.",
                pickerRetry: "If it still fails, select the app, remove it with −, then add it again with +.",
                pickerSelection: "Check the selected app, click {{button}} and follow the system prompts.",
                pickerOpen: "Open", pickerAdd: "Add",
                remoteDragTitle: "Not listed? Drag the app below into the list, then turn it on.",
                controlAddTitle: "Click + and choose the app below. Already listed? Click ⓘ next to it.", reviewControl: "Click ⓘ to review control of your entire Mac.",
                copyPath: "Copy app path", manualAdd: "Still missing? Copy the app path and click + below the list.",
                pathCopied: "Path copied. Click + below the list, press ⇧⌘G, paste the path and press Return.",
                dragHint: "Drag", waiting: "Waiting",
                dragTitle: "Drag this into the list above", dragSubtitle: "Then confirm when macOS asks",
                dropTitle: "Drop it anywhere in the list", dropHere: "Drop here",
                confirmTitle: "Confirm in the system prompt", confirmSubtitle: "Use Touch ID or your Mac login password",
                turnOnTitle: "Turn on {{app}}", turnOnFound: "It’s highlighted in the list above",
                turnOnSearch: "Find it in the list above and turn on its switch", turnThisOn: "Turn this on",
                verifyingTitle: "Turned on, applying", verifyingSubtitle: "This takes a few seconds",
                staleTitle: "It’s on, but not working yet",
                staleSubtitle: "Select it, click − below the list, then drag the icon back in",
                doneTitle: "{{permission}} is on", readyTitle: "Computer Use is ready",
                wholeMac: "Remote control needs your entire Mac. Review before allowing."
            )
        }
    }
}

private func emit(_ payload: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(payload),
          let data = try? JSONSerialization.data(withJSONObject: payload),
          var line = String(data: data, encoding: .utf8) else { return }
    line.append("\n")
    FileHandle.standardOutput.write(Data(line.utf8))
}

private struct PermissionUpdate: Decodable {
    let type: String
    let accessibilityGranted: Bool?
    let screenRecordingGranted: Bool?
    let draggedAccessibility: Bool?
    let draggedScreenRecording: Bool?
    let switchTargetX: Double?
    let switchTargetY: Double?
    let switchWindowWidth: Double?
    let switchWindowHeight: Double?
    let step: Int?
    let stepCount: Int?
}

private var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

private func applicationNameCandidates(appURL: URL, extra: [String]) -> [String] {
    var names = extra
    let bundle = Bundle(url: appURL)
    let keys = ["CFBundleDisplayName", "CFBundleName"]
    if let bundle {
        for dictionary in [bundle.localizedInfoDictionary, bundle.infoDictionary] {
            for key in keys {
                if let value = dictionary?[key] as? String { names.append(value) }
            }
        }
        for localization in bundle.localizations {
            guard let path = bundle.path(forResource: "InfoPlist", ofType: "strings", inDirectory: nil, forLocalization: localization),
                  let strings = NSDictionary(contentsOfFile: path) as? [String: String] else { continue }
            for key in keys {
                if let value = strings[key] { names.append(value) }
            }
        }
        if let executable = bundle.executableURL?.lastPathComponent { names.append(executable) }
    }
    names.append(FileManager.default.displayName(atPath: appURL.path))
    names.append(appURL.deletingPathExtension().lastPathComponent)
    var seen = Set<String>()
    return names.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty && seen.insert($0).inserted }
}

private final class PermissionAccessoryPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class PassthroughHostView: NSView {
    weak var interactiveView: NSView?

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let interactiveView, !interactiveView.isHidden else { return nil }
        let localPoint = interactiveView.convert(point, from: superview)
        guard interactiveView.bounds.contains(localPoint) else { return nil }
        let parentPoint = interactiveView.convert(localPoint, to: interactiveView.superview)
        return interactiveView.hitTest(parentPoint)
    }
}

private final class NonactivatingButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        NSApp.preventWindowOrdering()
        super.mouseDown(with: event)
    }
}

private final class DraggableApplicationView: NSView, NSDraggingSource {
    private let appURL: URL
    private let appIcon: NSImage
    private let iconView = NSImageView()
    private let nameLabel = NSTextField(labelWithString: "")
    private let trailingView = NSImageView()
    private let hintPill = NSView()
    private let remoteHint = NSTextField(labelWithString: "")
    private let remoteCopy: GuideCopy?
    private var direction = RemoteGuidePlacement.Direction.right
    private(set) var emphasizesDrag = false
    private var mouseDownEvent: NSEvent?
    private var didBeginDrag = false
    var dragEnabled = true {
        didSet { updateTrailing() }
    }
    var completed = false {
        didSet { updateTrailing() }
    }
    var onDragBegan: (() -> Void)?
    var onDragEnded: ((NSDragOperation) -> Void)?

    var name: String {
        get { nameLabel.stringValue }
        set {
            nameLabel.stringValue = newValue
            setAccessibilityLabel(newValue)
        }
    }

    init(appURL: URL, appIcon: NSImage, remoteCopy: GuideCopy? = nil) {
        self.remoteCopy = remoteCopy
        let remote = remoteCopy != nil
        self.appURL = appURL
        self.appIcon = appIcon
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = remote ? 12 : 8
        layer?.cornerCurve = .continuous
        layer?.borderWidth = 1
        layer?.shadowOpacity = 1
        layer?.shadowRadius = 6
        layer?.shadowOffset = NSSize(width: 0, height: -2)
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel("CuaDriver")

        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconView.image = appIcon
        iconView.imageScaling = .scaleProportionallyUpOrDown
        addSubview(iconView)

        nameLabel.translatesAutoresizingMaskIntoConstraints = false
        nameLabel.font = .systemFont(ofSize: remote ? 15 : 13, weight: .semibold)
        nameLabel.textColor = .labelColor
        nameLabel.lineBreakMode = .byTruncatingMiddle
        nameLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        addSubview(nameLabel)

        trailingView.translatesAutoresizingMaskIntoConstraints = false
        trailingView.imageScaling = .scaleProportionallyDown
        addSubview(trailingView)

        if remote {
            remoteHint.translatesAutoresizingMaskIntoConstraints = false
            hintPill.translatesAutoresizingMaskIntoConstraints = false
            hintPill.wantsLayer = true
            hintPill.layer?.cornerRadius = 13
            hintPill.layer?.masksToBounds = true
            remoteHint.font = .systemFont(ofSize: 12, weight: .semibold)
            remoteHint.alignment = .center
            remoteHint.maximumNumberOfLines = 1
            addSubview(hintPill)
            hintPill.addSubview(remoteHint)
            NSLayoutConstraint.activate([
                hintPill.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10),
                hintPill.centerYAnchor.constraint(equalTo: centerYAnchor),
                hintPill.widthAnchor.constraint(equalToConstant: 80),
                hintPill.heightAnchor.constraint(equalToConstant: 26),
                remoteHint.centerXAnchor.constraint(equalTo: hintPill.centerXAnchor),
                remoteHint.centerYAnchor.constraint(equalTo: hintPill.centerYAnchor),
                trailingView.trailingAnchor.constraint(equalTo: hintPill.leadingAnchor, constant: -8),
            ])
        } else {
            trailingView.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -12).isActive = true
        }
        NSLayoutConstraint.activate([
            heightAnchor.constraint(equalToConstant: remote ? 64 : 44),
            iconView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: remote ? 12 : 8),
            iconView.centerYAnchor.constraint(equalTo: centerYAnchor),
            iconView.widthAnchor.constraint(equalToConstant: remote ? 40 : 28),
            iconView.heightAnchor.constraint(equalToConstant: remote ? 40 : 28),
            nameLabel.leadingAnchor.constraint(equalTo: iconView.trailingAnchor, constant: 8),
            nameLabel.centerYAnchor.constraint(equalTo: centerYAnchor),
            trailingView.leadingAnchor.constraint(equalTo: nameLabel.trailingAnchor, constant: 12),
            trailingView.centerYAnchor.constraint(equalTo: centerYAnchor),
            trailingView.widthAnchor.constraint(equalToConstant: remote ? 24 : 14),
            trailingView.heightAnchor.constraint(equalToConstant: remote ? 24 : 14),
        ])
        updateTrailing()
        updateLayerColors()
    }

    required init?(coder: NSCoder) { nil }

    override var acceptsFirstResponder: Bool { false }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func resetCursorRects() {
        if dragEnabled && !completed { addCursorRect(bounds, cursor: .openHand) }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateLayerColors()
    }

    override func layout() {
        super.layout()
        layer?.shadowPath = CGPath(roundedRect: bounds, cornerWidth: 8, cornerHeight: 8, transform: nil)
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hit = super.hitTest(point) else { return nil }
        return remoteCopy != nil && dragEnabled && !completed ? self : hit
    }

    func pointTowardList(_ next: RemoteGuidePlacement.Direction) {
        guard remoteCopy != nil, direction != next else { return }
        direction = next
        updateTrailing()
    }

    func showRemoteHint(for mode: CardMode, highlightDrag: Bool, help: String?) {
        guard let copy = remoteCopy else { return }
        emphasizesDrag = highlightDrag && (mode == .drag || mode == .stale)
        let waiting: Bool
        if case .turnOn = mode { waiting = true } else { waiting = false }
        remoteHint.isHidden = !emphasizesDrag && !waiting
        remoteHint.stringValue = emphasizesDrag ? copy.dragHint : copy.waiting
        remoteHint.textColor = emphasizesDrag ? .labelColor : .secondaryLabelColor
        setAccessibilityHelp(help)
        updateTrailing()
        updateLayerColors()
    }

    private func updateTrailing() {
        if remoteCopy != nil {
            let symbol = completed ? "checkmark.circle.fill" : "arrow.\(direction.rawValue).circle.fill"
            trailingView.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
            trailingView.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 20, weight: .semibold)
            trailingView.contentTintColor = completed ? .systemGreen : .controlAccentColor
            trailingView.isHidden = !completed && !emphasizesDrag
            window?.invalidateCursorRects(for: self)
            return
        }
        let symbol = completed ? "checkmark.circle.fill" : "line.3.horizontal"
        trailingView.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
        trailingView.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: completed ? 14 : 12, weight: .semibold)
        trailingView.contentTintColor = completed ? .systemGreen : .tertiaryLabelColor
        window?.invalidateCursorRects(for: self)
    }

    private func updateLayerColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            layer?.backgroundColor = (dark
                ? NSColor.white.withAlphaComponent(0.1)
                : NSColor.white).cgColor
            layer?.borderColor = NSColor.separatorColor.cgColor
            if remoteCopy != nil {
                layer?.borderWidth = emphasizesDrag ? 2.5 : 1
                if emphasizesDrag {
                    layer?.borderColor = NSColor.controlAccentColor.cgColor
                    layer?.backgroundColor = NSColor.controlBackgroundColor.blended(
                        withFraction: dark ? 0.22 : 0.10, of: .controlAccentColor
                    )?.cgColor
                }
                hintPill.layer?.backgroundColor = emphasizesDrag ? NSColor.windowBackgroundColor.cgColor : nil
            }
            layer?.shadowColor = NSColor.black.withAlphaComponent(dark ? 0.32 : 0.1).cgColor
        }
    }

    override func mouseDown(with event: NSEvent) {
        guard dragEnabled, !completed else { return }
        NSApp.preventWindowOrdering()
        mouseDownEvent = event
        didBeginDrag = false
        NSCursor.closedHand.push()
        NSAnimationContext.runAnimationGroup { context in
            context.duration = motionFast
            animator().alphaValue = 0.82
        }
    }

    override func mouseDragged(with event: NSEvent) {
        guard dragEnabled, !completed, !didBeginDrag, let mouseDownEvent else { return }
        let dx = event.locationInWindow.x - mouseDownEvent.locationInWindow.x
        let dy = event.locationInWindow.y - mouseDownEvent.locationInWindow.y
        guard hypot(dx, dy) >= 3 else { return }
        didBeginDrag = true
        NSCursor.pop()

        if NSWorkspace.shared.frontmostApplication?.bundleIdentifier != systemSettingsBundleIdentifier {
            NSRunningApplication.runningApplications(withBundleIdentifier: systemSettingsBundleIdentifier).first?.activate()
        }

        let item = NSDraggingItem(pasteboardWriter: appURL as NSURL)
        let local = convert(mouseDownEvent.locationInWindow, from: nil)
        let imageSize = NSSize(width: 64, height: 64)
        item.setDraggingFrame(
            NSRect(
                x: local.x - imageSize.width / 2,
                y: local.y - imageSize.height / 2,
                width: imageSize.width,
                height: imageSize.height
            ),
            contents: appIcon
        )
        onDragBegan?()
        beginDraggingSession(with: [item], event: mouseDownEvent, source: self)
    }

    override func mouseUp(with event: NSEvent) {
        if !didBeginDrag {
            if mouseDownEvent != nil { NSCursor.pop() }
            NSAnimationContext.runAnimationGroup { context in
                context.duration = motionFast
                animator().alphaValue = 1
            }
        }
        mouseDownEvent = nil
    }

    func draggingSession(
        _ session: NSDraggingSession,
        sourceOperationMaskFor context: NSDraggingContext
    ) -> NSDragOperation {
        .copy
    }

    func ignoreModifierKeys(for session: NSDraggingSession) -> Bool { true }

    func draggingSession(
        _ session: NSDraggingSession,
        endedAt screenPoint: NSPoint,
        operation: NSDragOperation
    ) {
        mouseDownEvent = nil
        didBeginDrag = false
        alphaValue = 1
        onDragEnded?(operation)
    }
}

private enum CardMode: Equatable {
    case drag
    case dropping
    case pickerSelection
    case confirming
    case turnOn(located: Bool)
    case verifying
    case stale
    case complete
}

private struct ListRowObservation: Equatable {
    let enabled: Bool?
    let enabledSince: Date?
}

private func resolveCardMode(
    complete: Bool,
    dragging: Bool,
    confirming: Bool,
    dragged: Bool,
    listReadable: Bool,
    row: ListRowObservation?,
    switchHint: Bool,
    pickerSelection: Bool = false,
    now: Date = Date()
) -> CardMode {
    if complete { return .complete }
    if dragging { return .dropping }
    if confirming { return .confirming }
    if let row {
        guard row.enabled == true else { return .turnOn(located: true) }
        if let since = row.enabledSince, now.timeIntervalSince(since) >= enabledRowGrace { return .stale }
        return .verifying
    }
    if pickerSelection { return .pickerSelection }
    if listReadable { return .drag }
    return dragged ? .turnOn(located: switchHint) : .drag
}

private final class PermissionCardController: NSViewController {
    enum Permission: String {
        case accessibility
        case screenRecording
        case complete
    }

    private let appURL: URL
    private let copy: GuideCopy
    private let locale: GuideLocale
    private let remoteDesktop: Bool
    private let protectionOverride: Bool
    private let fallbackName: String
    private let materialView = NSVisualEffectView()
    private let eyebrowLabel = NSTextField(labelWithString: "")
    private let titleLabel = NSTextField(wrappingLabelWithString: "")
    private let subtitleLabel = NSTextField(wrappingLabelWithString: "")
    private let closeButton = NonactivatingButton()
    let pathButton = NonactivatingButton()
    private let pathPasteboard: NSPasteboard
    private var attemptedDrop = false
    private var copiedPath = false
    private var pickerVisible = false
    let appRow: DraggableApplicationView
    private var widthConstraint: NSLayoutConstraint?
    private(set) var permission: Permission = .accessibility
    private(set) var mode: CardMode = .drag
    private(set) var hasBeenDragged = false
    private var lastCompletedPermission: Permission = .accessibility
    private var step: (index: Int, total: Int)?
    private var listName: String?
    var livePaneTitle: String? {
        didSet {
            if permission == .complete {
                livePaneTitle = oldValue
                return
            }
            if oldValue != livePaneTitle { render() }
        }
    }
    private var closeTimer: Timer?
    var onClose: (() -> Void)?
    var onComplete: (() -> Void)?
    var onDragBegan: ((Permission) -> Void)?
    var onDragEnded: ((Permission, NSDragOperation) -> Void)?
    var onLayoutChanged: (() -> Void)?

    var requestedPane: SettingsTarget.Pane? {
        switch permission {
        case .accessibility: return protectionOverride ? .protectionOverride : .accessibility
        case .screenRecording: return .screenRecording
        case .complete: return nil
        }
    }

    var usesAppPicker: Bool { remoteDesktop && protectionOverride && permission != .complete }
    var displayName: String { listName ?? fallbackName }
    var preferredWidth: CGFloat { remoteDesktop ? remoteCardWidth : cardWidth }

    init(appURL: URL, locale: GuideLocale, remoteName: String? = nil,
         protectionOverride: Bool = CommandLine.arguments.contains("--protection-override"),
         pathPasteboard: NSPasteboard = .general) {
        self.pathPasteboard = pathPasteboard
        self.protectionOverride = protectionOverride
        self.remoteDesktop = remoteName != nil
        self.locale = locale
        self.appURL = appURL
        self.copy = GuideCopy.resolve(locale)
        self.fallbackName = remoteName ?? appURL.deletingPathExtension().lastPathComponent
        let remoteIcon = remoteName.flatMap { _ in
            NSImage(contentsOf: appURL.appendingPathComponent("Contents/Resources/RemoteDesktop.icns"))
        }
        let icon = remoteIcon ?? NSWorkspace.shared.icon(forFile: appURL.path)
        icon.size = NSSize(width: 64, height: 64)
        self.appRow = DraggableApplicationView(appURL: appURL, appIcon: icon, remoteCopy: remoteName == nil ? nil : copy)
        super.init(nibName: nil, bundle: nil)
        appRow.name = fallbackName
    }

    required init?(coder: NSCoder) { nil }

    override func loadView() {
        let cardWidth = preferredWidth
        let root = NSView(frame: NSRect(x: 0, y: 0, width: cardWidth, height: 160))
        root.wantsLayer = true
        view = root

        materialView.translatesAutoresizingMaskIntoConstraints = false
        materialView.material = .popover
        materialView.blendingMode = .behindWindow
        materialView.state = .active
        materialView.wantsLayer = true
        materialView.layer?.cornerRadius = 12
        materialView.layer?.cornerCurve = .continuous
        materialView.layer?.masksToBounds = true
        root.addSubview(materialView)

        eyebrowLabel.translatesAutoresizingMaskIntoConstraints = false
        eyebrowLabel.font = .systemFont(ofSize: 11, weight: .medium)
        eyebrowLabel.textColor = .secondaryLabelColor
        eyebrowLabel.lineBreakMode = .byTruncatingTail
        materialView.addSubview(eyebrowLabel)

        closeButton.translatesAutoresizingMaskIntoConstraints = false
        closeButton.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: copy.close)
        closeButton.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 10, weight: .semibold)
        closeButton.contentTintColor = .secondaryLabelColor
        closeButton.isBordered = false
        closeButton.setAccessibilityLabel(copy.close)
        closeButton.toolTip = copy.close
        closeButton.target = self
        closeButton.action = #selector(closeRequested)
        materialView.addSubview(closeButton)

        if remoteDesktop {
            pathButton.translatesAutoresizingMaskIntoConstraints = false
            pathButton.title = copy.copyPath
            pathButton.font = .systemFont(ofSize: 11, weight: .medium)
            pathButton.isBordered = false
            pathButton.contentTintColor = .linkColor
            pathButton.target = self
            pathButton.action = #selector(copyAppPath)
            pathButton.setContentCompressionResistancePriority(.required, for: .horizontal)
            materialView.addSubview(pathButton)
            NSLayoutConstraint.activate([
                pathButton.trailingAnchor.constraint(equalTo: closeButton.leadingAnchor, constant: -8),
                pathButton.centerYAnchor.constraint(equalTo: closeButton.centerYAnchor),
                pathButton.heightAnchor.constraint(equalToConstant: 24),
                eyebrowLabel.trailingAnchor.constraint(lessThanOrEqualTo: pathButton.leadingAnchor, constant: -6),
            ])
        }

        appRow.translatesAutoresizingMaskIntoConstraints = false
        materialView.addSubview(appRow)

        for label in [titleLabel, subtitleLabel] {
            label.translatesAutoresizingMaskIntoConstraints = false
            label.alignment = remoteDesktop ? .left : .center
            label.maximumNumberOfLines = 2
            label.lineBreakMode = .byWordWrapping
            label.preferredMaxLayoutWidth = cardWidth - (remoteDesktop ? 32 : 40)
            label.setContentCompressionResistancePriority(.required, for: .vertical)
            materialView.addSubview(label)
        }
        titleLabel.font = .systemFont(ofSize: 15, weight: .semibold)
        titleLabel.textColor = .labelColor
        subtitleLabel.font = .systemFont(ofSize: 12, weight: .regular)
        subtitleLabel.textColor = .secondaryLabelColor

        let inset: CGFloat = remoteDesktop ? 16 : 20
        let width = root.widthAnchor.constraint(equalToConstant: cardWidth)
        widthConstraint = width
        NSLayoutConstraint.activate([
            width,
            materialView.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            materialView.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            materialView.topAnchor.constraint(equalTo: root.topAnchor),
            materialView.bottomAnchor.constraint(equalTo: root.bottomAnchor),

            eyebrowLabel.leadingAnchor.constraint(equalTo: materialView.leadingAnchor, constant: 16),
            eyebrowLabel.trailingAnchor.constraint(lessThanOrEqualTo: closeButton.leadingAnchor, constant: -8),
            eyebrowLabel.centerYAnchor.constraint(equalTo: closeButton.centerYAnchor),

            closeButton.topAnchor.constraint(equalTo: materialView.topAnchor, constant: 8),
            closeButton.trailingAnchor.constraint(equalTo: materialView.trailingAnchor, constant: -8),
            closeButton.widthAnchor.constraint(equalToConstant: 24),
            closeButton.heightAnchor.constraint(equalToConstant: 24),

            appRow.centerXAnchor.constraint(equalTo: materialView.centerXAnchor),
            titleLabel.leadingAnchor.constraint(equalTo: materialView.leadingAnchor, constant: inset),
            titleLabel.trailingAnchor.constraint(equalTo: materialView.trailingAnchor, constant: -inset),
            subtitleLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 4),
            subtitleLabel.leadingAnchor.constraint(equalTo: materialView.leadingAnchor, constant: inset),
            subtitleLabel.trailingAnchor.constraint(equalTo: materialView.trailingAnchor, constant: -inset),
        ])
        if remoteDesktop {
            NSLayoutConstraint.activate([
                titleLabel.topAnchor.constraint(equalTo: closeButton.bottomAnchor),
                appRow.topAnchor.constraint(greaterThanOrEqualTo: subtitleLabel.bottomAnchor, constant: 8),
                appRow.widthAnchor.constraint(equalTo: materialView.widthAnchor, constant: -2 * inset),
                appRow.bottomAnchor.constraint(equalTo: materialView.bottomAnchor, constant: -16),
                root.heightAnchor.constraint(greaterThanOrEqualToConstant: 164),
            ])
        } else {
            NSLayoutConstraint.activate([
                appRow.topAnchor.constraint(equalTo: closeButton.bottomAnchor, constant: 8),
                appRow.widthAnchor.constraint(greaterThanOrEqualToConstant: 200),
                appRow.widthAnchor.constraint(lessThanOrEqualTo: materialView.widthAnchor, constant: -40),
                titleLabel.topAnchor.constraint(equalTo: appRow.bottomAnchor, constant: 14),
                subtitleLabel.bottomAnchor.constraint(equalTo: materialView.bottomAnchor, constant: -16),
            ])
        }

        appRow.onDragBegan = { [weak self] in
            guard let self else { return }
            onDragBegan?(permission)
        }
        appRow.onDragEnded = { [weak self] operation in
            guard let self else { return }
            attemptedDrop = true
            copiedPath = false
            if operation.contains(.copy) { hasBeenDragged = true }
            if remoteDesktop && mode != .dropping { render() }
            onDragEnded?(permission, operation)
        }
        render()
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        render()
    }

    func update(
        accessibilityGranted: Bool,
        screenRecordingGranted: Bool,
        draggedAccessibility: Bool,
        draggedScreenRecording: Bool,
        step: Int? = nil,
        stepCount: Int? = nil
    ) {
        let previous = permission
        if let step, let stepCount, stepCount > 1, (1...stepCount).contains(step) {
            self.step = (step, stepCount)
        } else {
            self.step = nil
        }
        if !accessibilityGranted {
            permission = .accessibility
            hasBeenDragged = draggedAccessibility
        } else if !screenRecordingGranted {
            permission = .screenRecording
            hasBeenDragged = draggedScreenRecording
        } else {
            permission = .complete
            hasBeenDragged = true
        }
        if previous != permission {
            mode = .drag
            pickerVisible = false
            attemptedDrop = false
            copiedPath = false
        }
        if previous != permission && previous != .complete {
            lastCompletedPermission = previous
            listName = nil
        }
        if permission == .complete {
            mode = .complete
            if closeTimer == nil {
                closeTimer = Timer.scheduledTimer(withTimeInterval: completeHold, repeats: false) { [weak self] _ in
                    self?.onComplete?()
                }
            }
        } else {
            closeTimer?.invalidate()
            closeTimer = nil
        }
        render()
    }

    func present(_ next: CardMode, listName: String?, pickerVisible: Bool = false) {
        guard permission != .complete else { return }
        let nameChanged = listName != nil && listName != self.listName
        if let listName { self.listName = listName }
        guard next != mode || nameChanged || self.pickerVisible != pickerVisible else { return }
        self.pickerVisible = pickerVisible
        mode = next
        render()
    }

    private var permissionName: String {
        let target = permission == .complete ? lastCompletedPermission : permission
        switch target {
        case .accessibility, .complete:
            if let livePaneTitle, !livePaneTitle.isEmpty,
               protectionOverride || SettingsTarget.controlTitles.contains(livePaneTitle) {
                return livePaneTitle
            }
            return protectionOverride ? copy.protectionOverride : copy.accessibility
        case .screenRecording:
            if remoteDesktop && (locale == .zhCN || locale == .lzhHans) && ProcessInfo.processInfo.operatingSystemVersion.majorVersion >= 15 {
                return GuideCopy.recordingWithAudio
            }
            return copy.screenRecording
        }
    }

    private func render() {
        guard isViewLoaded else { return }
        let name = displayName
        appRow.name = name
        let pane = permissionName
        if let step {
            eyebrowLabel.stringValue = "\(copy.step(step.index, of: step.total)) · \(pane)"
        } else {
            eyebrowLabel.stringValue = pane
        }
        let wholeMacNote = usesAppPicker && permission == .accessibility
        let recordingTitle = pickerVisible ? copy.picker(copy.pickerDropTitle, adding: wholeMacNote) : copy.pickerTitle
        let addTitle = wholeMacNote && !pickerVisible ? copy.controlAddTitle : recordingTitle
        let title: String
        let subtitle: String
        switch mode {
        case .drag:
            title = usesAppPicker ? addTitle : (remoteDesktop ? copy.remoteDragTitle : copy.dragTitle)
            subtitle = wholeMacNote ? copy.wholeMac : (remoteDesktop ? "" : copy.dragSubtitle)
        case .dropping:
            title = usesAppPicker ? addTitle : copy.dropTitle
            subtitle = usesAppPicker ? "" : copy.dragSubtitle
        case .pickerSelection:
            title = copy.picker(copy.pickerSelection, adding: wholeMacNote)
            subtitle = wholeMacNote ? copy.wholeMac : ""
        case .confirming:
            title = copy.confirmTitle
            subtitle = copy.confirmSubtitle
        case .turnOn(let located):
            if wholeMacNote {
                title = located ? copy.reviewControl : copy.controlAddTitle
                subtitle = copy.wholeMac
            } else {
                title = copy.app(copy.turnOnTitle, name)
                let location = located ? copy.turnOnFound : copy.turnOnSearch
                subtitle = remoteDesktop ? "" : location
            }
        case .verifying:
            title = copy.verifyingTitle
            subtitle = copy.verifyingSubtitle
        case .stale:
            title = wholeMacNote ? copy.reviewControl : copy.staleTitle
            subtitle = wholeMacNote ? copy.wholeMac : (usesAppPicker ? copy.pickerRetry : copy.staleSubtitle)
        case .complete:
            title = remoteDesktop ? copy.permission(copy.doneTitle, pane) : copy.readyTitle
            subtitle = ""
        }
        let canAdd = remoteDesktop && (mode == .drag || mode == .turnOn(located: false))
        pathButton.isHidden = !canAdd
        if canAdd && copiedPath {
            titleLabel.stringValue = copy.pathCopied
        } else if canAdd && attemptedDrop && mode == .drag && !pickerVisible {
            titleLabel.stringValue = copy.manualAdd
        } else {
            titleLabel.stringValue = title
        }
        let showAlternative = canAdd && attemptedDrop && !copiedPath && mode == .turnOn(located: false) && subtitle.isEmpty
        subtitleLabel.stringValue = showAlternative ? copy.manualAdd : subtitle
        subtitleLabel.isHidden = subtitleLabel.stringValue.isEmpty
        appRow.completed = mode == .complete
        appRow.dragEnabled = mode != .complete
        appRow.showRemoteHint(for: mode, highlightDrag: !usesAppPicker || (pickerVisible && !copiedPath),
                              help: mode == .complete ? nil : titleLabel.stringValue)
        appRow.alphaValue = mode == .dropping ? 0.4 : 1
        updateTokenMotion()
        view.needsLayout = true
        view.layoutSubtreeIfNeeded()
        onLayoutChanged?()
    }

    private func updateTokenMotion() {
        appRow.layer?.removeAnimation(forKey: "lift")
        guard mode == .drag || mode == .stale, !reduceMotion,
              !remoteDesktop || appRow.emphasizesDrag else { return }
        let lift = CAKeyframeAnimation(keyPath: "transform.translation.y")
        lift.values = [0, 3, 0, 0]
        lift.keyTimes = [0, 0.18, 0.4, 1]
        lift.duration = 2.4
        lift.repeatCount = remoteDesktop ? 3 : .infinity
        lift.timingFunctions = [
            CAMediaTimingFunction(name: .easeOut),
            CAMediaTimingFunction(name: .easeInEaseOut),
            CAMediaTimingFunction(name: .linear),
        ]
        appRow.layer?.add(lift, forKey: "lift")
    }

    func prepareForDismissal() {
        closeTimer?.invalidate()
        closeTimer = nil
        appRow.layer?.removeAllAnimations()
    }

    @objc private func copyAppPath() {
        guard remoteDesktop, !pathButton.isHidden else { return }
        pathPasteboard.clearContents()
        copiedPath = pathPasteboard.setString(appURL.path, forType: .string)
        if !copiedPath { NSSound.beep() }
        render()
    }

    @objc private func closeRequested() { onClose?() }
}

private final class GuideOverlayView: NSView {
    private let zoneLayer = CAShapeLayer()
    private let ringLayer = CAShapeLayer()
    private let zoneBadge = BadgeLayer()
    private let pointerBadge = BadgeLayer()
    private(set) var zoneRect: NSRect?
    private(set) var ringRect: NSRect?
    private(set) var pointerAnchor: NSPoint?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.masksToBounds = false
        for shape in [zoneLayer, ringLayer] {
            shape.lineWidth = 2
            shape.opacity = 0
            layer?.addSublayer(shape)
        }
        zoneLayer.lineDashPattern = [6, 4]
        for badge in [zoneBadge, pointerBadge] {
            badge.opacity = 0
            layer?.addSublayer(badge)
        }
        updateColors()
    }

    required init?(coder: NSCoder) { nil }

    override var isFlipped: Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateColors()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        let scale = window?.backingScaleFactor ?? 2
        for badge in [zoneBadge, pointerBadge] { badge.setScale(scale) }
    }

    private func updateColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let accent = NSColor.controlAccentColor
            zoneLayer.strokeColor = accent.cgColor
            zoneLayer.fillColor = accent.withAlphaComponent(0.1).cgColor
            ringLayer.strokeColor = accent.cgColor
            ringLayer.fillColor = accent.withAlphaComponent(0.08).cgColor
            zoneBadge.tint = accent
            pointerBadge.tint = accent
        }
    }

    func show(zone: NSRect?, label: String) {
        zoneRect = zone
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if let zone {
            let inset = zone.insetBy(dx: 4, dy: 4)
            zoneLayer.path = CGPath(roundedRect: inset, cornerWidth: 8, cornerHeight: 8, transform: nil)
            zoneBadge.text = label
            zoneBadge.symbol = "arrow.down"
            let size = zoneBadge.preferredSize
            zoneBadge.frame = NSRect(
                x: (inset.midX - size.width / 2).rounded(),
                y: (inset.midY - size.height / 2).rounded(),
                width: size.width, height: size.height
            )
        }
        CATransaction.commit()
        fade(zoneLayer, visible: zone != nil)
        fade(zoneBadge, visible: zone != nil)
    }

    func show(ring: NSRect?, pointer: NSPoint?, label: String) {
        ringRect = ring
        pointerAnchor = pointer
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if let ring {
            ringLayer.path = CGPath(roundedRect: ring.insetBy(dx: 2, dy: 1), cornerWidth: 8, cornerHeight: 8, transform: nil)
        }
        if let pointer {
            pointerBadge.text = label
            pointerBadge.symbol = "arrow.right"
            pointerBadge.symbolTrailing = true
            let size = pointerBadge.preferredSize
            pointerBadge.frame = NSRect(
                x: (pointer.x - 10 - size.width).rounded(),
                y: (pointer.y - size.height / 2).rounded(),
                width: size.width, height: size.height
            )
        }
        CATransaction.commit()
        fade(ringLayer, visible: ring != nil)
        fade(pointerBadge, visible: pointer != nil)
        if pointer == nil || reduceMotion {
            pointerBadge.removeAnimation(forKey: "nudge")
        } else if pointerBadge.animation(forKey: "nudge") == nil {
            let nudge = CAKeyframeAnimation(keyPath: "transform.translation.x")
            nudge.values = [0, 4, 0, 0]
            nudge.keyTimes = [0, 0.2, 0.45, 1]
            nudge.duration = 1.4
            nudge.repeatCount = .infinity
            nudge.timingFunctions = [
                CAMediaTimingFunction(name: .easeOut),
                CAMediaTimingFunction(name: .easeInEaseOut),
                CAMediaTimingFunction(name: .linear),
            ]
            pointerBadge.add(nudge, forKey: "nudge")
        }
    }

    var isShowingAnything: Bool { zoneRect != nil || ringRect != nil || pointerAnchor != nil }

    private func fade(_ target: CALayer, visible: Bool) {
        let value: Float = visible ? 1 : 0
        guard target.opacity != value else { return }
        let animation = CABasicAnimation(keyPath: "opacity")
        animation.fromValue = target.presentation()?.opacity ?? target.opacity
        animation.toValue = value
        animation.duration = visible ? motionFast : motionBase
        animation.timingFunction = CAMediaTimingFunction(name: .easeOut)
        target.opacity = value
        target.add(animation, forKey: "fade")
    }
}

private final class BadgeLayer: CALayer {
    private let textLayer = CATextLayer()
    private let iconLayer = CALayer()
    private let font = NSFont.systemFont(ofSize: 12, weight: .semibold)
    var symbolTrailing = false
    var tint: NSColor = .controlAccentColor {
        didSet { backgroundColor = tint.cgColor }
    }
    var text: String = "" {
        didSet { textLayer.string = text; setNeedsLayout() }
    }
    var symbol: String = "" {
        didSet {
            let configuration = NSImage.SymbolConfiguration(pointSize: 10, weight: .bold)
                .applying(.init(paletteColors: [.white]))
            let image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?
                .withSymbolConfiguration(configuration)
            iconLayer.contents = image
            setNeedsLayout()
        }
    }

    override init() {
        super.init()
        masksToBounds = false
        shadowColor = NSColor.black.cgColor
        shadowOpacity = 0.18
        shadowRadius = 4
        shadowOffset = CGSize(width: 0, height: 2)
        textLayer.font = font
        textLayer.fontSize = font.pointSize
        textLayer.foregroundColor = NSColor.white.cgColor
        textLayer.alignmentMode = .center
        textLayer.truncationMode = .end
        iconLayer.contentsGravity = .resizeAspect
        addSublayer(textLayer)
        addSublayer(iconLayer)
    }

    override init(layer: Any) { super.init(layer: layer) }

    required init?(coder: NSCoder) { nil }

    func setScale(_ scale: CGFloat) {
        contentsScale = scale
        textLayer.contentsScale = scale
        iconLayer.contentsScale = scale
    }

    private var textWidth: CGFloat {
        ceil((text as NSString).size(withAttributes: [.font: font]).width)
    }

    var preferredSize: CGSize { CGSize(width: textWidth + 12 + 6 + 10 + 12, height: 26) }

    override func layoutSublayers() {
        super.layoutSublayers()
        cornerRadius = bounds.height / 2
        let lineHeight = ceil(font.ascender - font.descender)
        let textY = ((bounds.height - lineHeight) / 2).rounded()
        if symbolTrailing {
            textLayer.frame = CGRect(x: 12, y: textY, width: textWidth, height: lineHeight)
            iconLayer.frame = CGRect(x: 12 + textWidth + 6, y: (bounds.height - 10) / 2, width: 10, height: 10)
        } else {
            iconLayer.frame = CGRect(x: 12, y: (bounds.height - 10) / 2, width: 10, height: 10)
            textLayer.frame = CGRect(x: 12 + 10 + 6, y: textY, width: textWidth, height: lineHeight)
        }
    }
}

private struct SettingsListRow {
    let title: String
    let rowFrame: CGRect
    let toggleFrame: CGRect?
    let enabled: Bool?
}

private struct SettingsListSnapshot {
    let visibleFrame: CGRect
    let documentFrame: CGRect?
    let row: SettingsListRow?
    fileprivate let scrollBar: AXUIElement?
}

private func axAttribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

private func axString(_ element: AXUIElement, _ name: String) -> String? {
    axAttribute(element, name) as? String
}

private func axChildren(_ element: AXUIElement) -> [AXUIElement] {
    (axAttribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

private func axFrame(_ element: AXUIElement) -> CGRect? {
    guard let positionValue = axAttribute(element, kAXPositionAttribute),
          let sizeValue = axAttribute(element, kAXSizeAttribute),
          CFGetTypeID(positionValue) == AXValueGetTypeID(),
          CFGetTypeID(sizeValue) == AXValueGetTypeID() else { return nil }
    var position = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(positionValue as! AXValue, .cgPoint, &position),
          AXValueGetValue(sizeValue as! AXValue, .cgSize, &size),
          size.width > 0, size.height > 0 else { return nil }
    return CGRect(origin: position, size: size)
}

private func axBool(_ element: AXUIElement) -> Bool? {
    switch axAttribute(element, kAXValueAttribute) {
    case let number as NSNumber: return number.boolValue
    case let text as String: return text == "1" || text.lowercased() == "true"
    default: return nil
    }
}

private func stripAppBundleExtension(_ name: String) -> String {
    name.suffix(4).lowercased() == ".app" ? String(name.dropLast(4)) : name
}

private func matchListName(_ title: String, candidates: [String]) -> Int? {
    if let exact = candidates.firstIndex(of: title) { return exact }
    let stripped = stripAppBundleExtension(title)
    if let exact = candidates.firstIndex(where: { stripAppBundleExtension($0) == stripped }) {
        return candidates.count + exact
    }
    func fold(_ name: String) -> String {
        name.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
    }
    let folded = fold(title)
    if let match = candidates.firstIndex(where: { fold($0) == folded }) {
        return 2 * candidates.count + match
    }
    let strippedFolded = stripAppBundleExtension(folded)
    return candidates.firstIndex { stripAppBundleExtension(fold($0)) == strippedFolded }
        .map { 3 * candidates.count + $0 }
}

private final class SettingsListProbe {
    private let candidates: [String]
    private var lastProbe = Date.distantPast
    private(set) var latest: SettingsListSnapshot?
    private(set) var readable = false

    init(candidates: [String]) {
        self.candidates = candidates
    }

    func refresh(pid: pid_t, interval: TimeInterval, now: Date = Date()) -> SettingsListSnapshot? {
        guard now.timeIntervalSince(lastProbe) >= interval else { return latest }
        lastProbe = now
        guard AXIsProcessTrusted() else {
            readable = false
            latest = nil
            return nil
        }
        let application = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(application, 0.3)
        let window = (axAttribute(application, kAXFocusedWindowAttribute)).map { $0 as! AXUIElement }
            ?? ((axAttribute(application, kAXWindowsAttribute) as? [AXUIElement])?.first)
        guard let window else {
            latest = nil
            return nil
        }
        latest = scan(window: window)
        readable = latest != nil
        return latest
    }

    func invalidate() {
        lastProbe = .distantPast
    }

    private func scan(window: AXUIElement) -> SettingsListSnapshot? {
        var visited = 0
        var best: (outline: AXUIElement, scrollArea: AXUIElement?)?
        func walk(_ element: AXUIElement, depth: Int, scrollArea: AXUIElement?) {
            guard best == nil, visited < 2400, depth < 16 else { return }
            visited += 1
            let role = axString(element, kAXRoleAttribute)
            if role == "AXOutline" || role == "AXTable" {
                if axString(element, "AXIdentifier") == sidebarOutlineIdentifier { return }
                if outlineHasToggles(element) {
                    best = (element, scrollArea)
                    return
                }
            }
            var nextScrollArea = scrollArea
            if role == "AXScrollArea", axAttribute(element, kAXVerticalScrollBarAttribute) != nil {
                nextScrollArea = element
            }
            for child in axChildren(element) { walk(child, depth: depth + 1, scrollArea: nextScrollArea) }
        }
        walk(window, depth: 0, scrollArea: nil)
        guard let best, let outlineFrame = axFrame(best.outline) else { return nil }
        var visible = outlineFrame
        var document: CGRect?
        var scrollBar: AXUIElement?
        if let scrollArea = best.scrollArea, let clip = axFrame(scrollArea) {
            visible = outlineFrame.intersection(clip)
            document = axChildren(scrollArea).compactMap(axFrame).max { $0.height < $1.height }
            scrollBar = axAttribute(scrollArea, kAXVerticalScrollBarAttribute).map { $0 as! AXUIElement }
        }
        if let windowFrame = axFrame(window) { visible = visible.intersection(windowFrame) }
        guard !visible.isNull, visible.height > 24 else { return nil }
        return SettingsListSnapshot(
            visibleFrame: visible,
            documentFrame: document,
            row: matchingRow(in: best.outline),
            scrollBar: scrollBar
        )
    }

    private func outlineHasToggles(_ outline: AXUIElement) -> Bool {
        let rows = axChildren(outline).filter { axString($0, kAXRoleAttribute) == "AXRow" }
        for row in rows.prefix(4) {
            for cell in axChildren(row) {
                for item in axChildren(cell) where (axString(item, "AXIdentifier") ?? "").hasSuffix("_Toggle") {
                    return true
                }
            }
        }
        return rows.contains { row in
            axChildren(row).contains { cell in axChildren(cell).contains { axString($0, kAXRoleAttribute) == "AXCheckBox" } }
        }
    }

    private func matchingRow(in outline: AXUIElement) -> SettingsListRow? {
        var best: (rank: Int, row: SettingsListRow)?
        for row in axChildren(outline) where axString(row, kAXRoleAttribute) == "AXRow" {
            for cell in axChildren(row) {
                let items = axChildren(cell)
                var title: String?
                var toggle: AXUIElement?
                for item in items {
                    let identifier = axString(item, "AXIdentifier") ?? ""
                    let role = axString(item, kAXRoleAttribute)
                    if role == "AXStaticText", title == nil {
                        title = axString(item, kAXValueAttribute)
                            ?? (identifier.hasSuffix("_Title") ? String(identifier.dropLast(6)) : nil)
                    } else if role == "AXCheckBox" {
                        toggle = item
                        if title == nil, identifier.hasSuffix("_Toggle") { title = String(identifier.dropLast(7)) }
                    }
                }
                guard let title, let rank = matchListName(title, candidates: candidates),
                      best == nil || rank < best!.rank,
                      let frame = axFrame(cell) ?? axFrame(row) else { continue }
                best = (rank, SettingsListRow(
                    title: title,
                    rowFrame: frame,
                    toggleFrame: toggle.flatMap(axFrame),
                    enabled: toggle.flatMap(axBool)
                ))
            }
        }
        return best?.row
    }

    func needsReveal(_ snapshot: SettingsListSnapshot) -> Bool {
        guard let row = snapshot.row else { return false }
        let clip = snapshot.visibleFrame.insetBy(dx: 0, dy: 6)
        return row.rowFrame.minY < clip.minY || row.rowFrame.maxY > clip.maxY
    }

    @discardableResult
    func reveal(_ snapshot: SettingsListSnapshot) -> Bool {
        guard needsReveal(snapshot), let row = snapshot.row, let document = snapshot.documentFrame,
              let scrollBar = snapshot.scrollBar else { return false }
        let estimate = max(document.height - snapshot.visibleFrame.height, 1)
        let current = (axAttribute(scrollBar, kAXValueAttribute) as? NSNumber)?.doubleValue ?? 0
        let delta = row.rowFrame.midY - snapshot.visibleFrame.midY
        let next = min(max(current + Double(delta / estimate), 0), 1)
        guard abs(next - current) > 0.001 else { return false }
        let result = AXUIElementSetAttributeValue(scrollBar, kAXValueAttribute as CFString, next as CFNumber)
        lastProbe = .distantPast
        return result == .success
    }
}

private func guideCardFrame(size: NSSize, settingsFrame: NSRect, visibleFrame: NSRect?) -> NSRect {
    let below = NSRect(
        x: (settingsFrame.midX - size.width / 2).rounded(),
        y: (settingsFrame.minY - cardGap - size.height).rounded(),
        width: size.width,
        height: size.height
    )
    guard let visible = visibleFrame else { return below }
    func clampedX(_ rect: NSRect) -> NSRect {
        var result = rect
        result.origin.x = min(max(result.minX, visible.minX + 8), visible.maxX - 8 - size.width)
        return result
    }
    func clampedY(_ rect: NSRect) -> NSRect {
        var result = rect
        result.origin.y = min(max(result.minY, visible.minY + 8), visible.maxY - 8 - size.height)
        return result
    }
    if below.minY >= visible.minY + 8 { return clampedX(below) }
    let sideY = settingsFrame.minY + 24
    let right = NSRect(x: settingsFrame.maxX + cardGap, y: sideY, width: size.width, height: size.height)
    if right.maxX <= visible.maxX - 8 { return clampedY(right) }
    let left = NSRect(x: settingsFrame.minX - cardGap - size.width, y: sideY, width: size.width, height: size.height)
    if left.minX >= visible.minX + 8 { return clampedY(left) }
    return clampedY(clampedX(below))
}

private final class PermissionGuideCoordinator {
    private let panel: PermissionAccessoryPanel
    private let overlayPanel: PermissionAccessoryPanel
    private let hostView: PassthroughHostView
    private let overlayView: GuideOverlayView
    private let cardController: PermissionCardController
    private let probe: SettingsListProbe
    private let copy: GuideCopy
    private let remoteDesktop: Bool
    private var timer: Timer?
    private var hasState = false
    private var hasActivatedSettings = false
    private var settingsMissingSince: Date?
    private var didNotifySettingsClosed = false
    private var isDragging = false
    private var lastDropAt: Date?
    private var pickerDropAt: Date?
    private var target = SettingsTarget()
    private var switchTarget: NSPoint?
    private var switchWindowSize: NSSize?
    private var authSheetVisible = false
    private var didEstablishFallbackWindowBaseline = false
    private var knownFallbackWindowIDs = Set<CGWindowID>()
    private var fallbackModalWindowIDs = Set<CGWindowID>()
    private var observedRowTitle: String?
    private var rowEnabledSince: Date?
    private var revealAttempts = 0
    private var revealPermission: PermissionCardController.Permission?

    init(appURL: URL, locale: GuideLocale, remoteName: String?) {
        remoteDesktop = remoteName != nil
        copy = GuideCopy.resolve(locale)
        probe = SettingsListProbe(candidates: applicationNameCandidates(
            appURL: appURL,
            extra: remoteName.map { [$0] } ?? ["CuaDriver"]
        ))
        let initialWidth = remoteName == nil ? cardWidth : remoteCardWidth
        panel = PermissionAccessoryPanel(
            contentRect: NSRect(x: 0, y: 0, width: initialWidth, height: 160),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        overlayPanel = PermissionAccessoryPanel(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 300),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        hostView = PassthroughHostView(frame: NSRect(x: 0, y: 0, width: initialWidth, height: 160))
        overlayView = GuideOverlayView(frame: NSRect(x: 0, y: 0, width: 400, height: 300))
        cardController = PermissionCardController(appURL: appURL, locale: locale, remoteName: remoteName)

        for accessory in [panel, overlayPanel] {
            accessory.isOpaque = false
            accessory.backgroundColor = .clear
            accessory.level = .normal
            accessory.isFloatingPanel = false
            accessory.hidesOnDeactivate = false
            accessory.becomesKeyOnlyIfNeeded = true
            accessory.worksWhenModal = true
            accessory.animationBehavior = .none
            accessory.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
        }
        panel.hasShadow = true
        panel.contentView = hostView
        overlayPanel.hasShadow = false
        overlayPanel.ignoresMouseEvents = true
        overlayPanel.contentView = overlayView

        let card = cardController.view
        card.frame = hostView.bounds
        card.autoresizingMask = [.width, .height]
        hostView.addSubview(card)
        hostView.interactiveView = card

        cardController.onClose = { [weak self] in
            self?.dismiss(reason: "close-requested")
            emit(["type": "close-requested"])
        }
        cardController.onComplete = { [weak self] in
            self?.dismiss(reason: "permissions-complete")
            emit(["type": "completed"])
            NSApp.terminate(nil)
        }
        cardController.onDragBegan = { [weak self] permission in
            guard let self else { return }
            isDragging = true
            pickerDropAt = nil
            probe.invalidate()
            emit(["type": "drag-began", "permission": permission.rawValue])
            refreshAttachment()
        }
        cardController.onDragEnded = { [weak self] permission, operation in
            guard let self else { return }
            isDragging = false
            if cardController.usesAppPicker && operation == .generic {
                pickerDropAt = Date()
            } else if operation.contains(.copy) {
                lastDropAt = Date()
                revealAttempts = 0
            }
            probe.invalidate()
            emit([
                "type": "drag-ended",
                "permission": permission.rawValue,
                "operation": operation.rawValue,
            ])
            refreshAttachment()
        }
        cardController.onLayoutChanged = { [weak self] in
            self?.panel.invalidateShadow()
        }
    }

    func start() {
        refreshAttachment()
        timer = Timer.scheduledTimer(withTimeInterval: trackingInterval, repeats: true) { [weak self] _ in
            self?.refreshAttachment()
        }
    }

    func apply(_ update: PermissionUpdate) {
        if let x = update.switchTargetX, let y = update.switchTargetY,
           x.isFinite, y.isFinite, x >= 0, y >= 0 {
            switchTarget = NSPoint(x: x, y: y)
        } else {
            switchTarget = nil
        }
        if let width = update.switchWindowWidth, let height = update.switchWindowHeight,
           width.isFinite, height.isFinite, width > 0, height > 0 {
            switchWindowSize = NSSize(width: width, height: height)
        } else {
            switchWindowSize = nil
        }
        hasState = true
        cardController.update(
            accessibilityGranted: update.accessibilityGranted == true,
            screenRecordingGranted: update.screenRecordingGranted == true,
            draggedAccessibility: update.draggedAccessibility == true,
            draggedScreenRecording: update.draggedScreenRecording == true,
            step: update.step,
            stepCount: update.stepCount
        )
        if revealPermission != cardController.permission {
            revealPermission = cardController.permission
            pickerDropAt = nil
            revealAttempts = 0
            observedRowTitle = nil
            rowEnabledSince = nil
            probe.invalidate()
        }
        refreshAttachment()
    }

    func dismiss(reason: String) {
        timer?.invalidate()
        timer = nil
        cardController.prepareForDismissal()
        panel.orderOut(nil)
        overlayPanel.orderOut(nil)
        emit(["type": "dismissed", "reason": reason])
    }

    private func hideAll() {
        panel.orderOut(nil)
        overlayPanel.orderOut(nil)
    }

    private func refreshAttachment() {
        let apps = NSRunningApplication.runningApplications(withBundleIdentifier: systemSettingsBundleIdentifier)
        guard let settingsApp = apps.first(where: { $0.isActive }) ?? apps.first,
              let settingsInfo = systemSettingsWindowInfo(
                  pid: settingsApp.processIdentifier,
                  pickerParentWindow: cardController.usesAppPicker ? target.number : nil,
                  inferPickerParent: cardController.usesAppPicker && target.number == nil
              )
        else {
            if !isDragging {
                didEstablishFallbackWindowBaseline = false
                knownFallbackWindowIDs.removeAll()
                fallbackModalWindowIDs.removeAll()
                if settingsMissingSince == nil {
                    settingsMissingSince = Date()
                }
                if hasActivatedSettings,
                   !didNotifySettingsClosed,
                   let missingSince = settingsMissingSince,
                   Date().timeIntervalSince(missingSince) >= 0.6 {
                    didNotifySettingsClosed = true
                    emit(["type": "close-requested"])
                    NSApp.terminate(nil)
                    return
                }
                hideAll()
            }
            return
        }
        let settingsFrame = settingsInfo.frame
        settingsMissingSince = nil
        didNotifySettingsClosed = false
        let hasModalSheet = resolveModalSheetState(settingsInfo)

        if !hasActivatedSettings {
            hasActivatedSettings = true
            if !remoteDesktop { settingsApp.activate() }
        }

        let frontmostBundle = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        guard isDragging || frontmostBundle == systemSettingsBundleIdentifier else {
            hideAll()
            return
        }

        if authSheetVisible && !hasModalSheet {
            authSheetVisible = false
            pickerDropAt = nil
            probe.invalidate()
            emit(["type": "auth-sheet-dismissed"])
        } else if !authSheetVisible && hasModalSheet {
            authSheetVisible = true
        }

        guard hasState else {
            hideAll()
            return
        }

        if remoteDesktop && !isDragging && cardController.permission != .complete &&
            !target.accepts(pid: settingsApp.processIdentifier, window: settingsInfo.windowNumber,
                            title: settingsInfo.title, requested: cardController.requestedPane) {
            hideAll()
            return
        }

        let complete = cardController.permission == .complete
        let snapshot = complete || hasModalSheet
            ? nil
            : probe.refresh(
                pid: settingsApp.processIdentifier,
                interval: isDragging ? listProbeDragInterval : listProbeInterval
            )
        let row = snapshot?.row
        if row?.title != observedRowTitle {
            observedRowTitle = row?.title
            rowEnabledSince = nil
        }
        if row?.enabled == true {
            if rowEnabledSince == nil { rowEnabledSince = Date() }
        } else {
            rowEnabledSince = nil
        }
        let confirming = hasModalSheet && (lastDropAt.map { Date().timeIntervalSince($0) < recentDropWindow } ?? false)
        let mode = resolveCardMode(
            complete: complete,
            dragging: isDragging,
            confirming: confirming,
            dragged: cardController.hasBeenDragged,
            listReadable: probe.readable,
            row: row.map { ListRowObservation(enabled: $0.enabled, enabledSince: rowEnabledSince) },
            switchHint: switchTarget != nil,
            pickerSelection: pickerDropAt.map { hasModalSheet || Date().timeIntervalSince($0) < pickerSelectionGrace } ?? false
        )
        if let snapshot, mode == .turnOn(located: true) || mode == .stale,
           revealAttempts < 4, probe.needsReveal(snapshot), probe.reveal(snapshot) {
            revealAttempts += 1
        }
        if !complete, let title = settingsInfo.title, !title.isEmpty { cardController.livePaneTitle = title }
        cardController.present(mode, listName: row?.title, pickerVisible: settingsInfo.pickerVisible)

        placeCard(settingsFrame: settingsFrame, settingsWindow: settingsInfo.windowNumber)
        placeOverlay(
            settingsFrame: settingsFrame,
            settingsWindow: settingsInfo.windowNumber,
            hidden: hasModalSheet || complete || (isDragging && cardController.usesAppPicker)
                || cardController.requestedPane == .protectionOverride,
            snapshot: snapshot,
            mode: mode
        )
    }

    private func placeCard(settingsFrame: NSRect, settingsWindow: Int) {
        let card = cardController.view
        card.layoutSubtreeIfNeeded()
        let size = NSSize(width: cardController.preferredWidth, height: ceil(card.fittingSize.height))
        let screen = NSScreen.screens.max { first, second in
            let a = first.frame.intersection(settingsFrame)
            let b = second.frame.intersection(settingsFrame)
            return a.width * a.height < b.width * b.height
        }
        let desiredFrame: NSRect
        if remoteDesktop {
            let placement = RemoteGuidePlacement(size: size, settings: settingsFrame, visible: screen?.visibleFrame ?? settingsFrame)
            cardController.appRow.pointTowardList(placement.direction)
            desiredFrame = placement.frame
        } else {
            desiredFrame = guideCardFrame(size: size, settingsFrame: settingsFrame, visibleFrame: screen?.visibleFrame)
        }
        if !NSEqualRects(panel.frame, desiredFrame) {
            panel.setFrame(desiredFrame, display: panel.isVisible, animate: false)
            panel.invalidateShadow()
        }
        if !panel.isVisible && !isDragging {
            emit([
                "type": "attached",
                "systemX": settingsFrame.origin.x,
                "systemY": settingsFrame.origin.y,
                "systemWidth": settingsFrame.width,
                "systemHeight": settingsFrame.height,
                "panelX": desiredFrame.origin.x,
                "panelY": desiredFrame.origin.y,
            ])
            panel.alphaValue = reduceMotion ? 1 : 0
            panel.order(.above, relativeTo: settingsWindow)
            if !reduceMotion {
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = motionBase
                    context.timingFunction = CAMediaTimingFunction(name: .easeOut)
                    panel.animator().alphaValue = 1
                }
            }
        } else if !isDragging {
            panel.order(.above, relativeTo: settingsWindow)
        }
    }

    private func placeOverlay(
        settingsFrame: NSRect,
        settingsWindow: Int,
        hidden: Bool,
        snapshot: SettingsListSnapshot?,
        mode: CardMode
    ) {
        if !NSEqualRects(overlayPanel.frame, settingsFrame) {
            overlayPanel.setFrame(settingsFrame, display: overlayPanel.isVisible, animate: false)
        }
        let primaryTop = NSScreen.screens.first?.frame.maxY ?? 0
        let windowTop = primaryTop - settingsFrame.maxY
        func local(_ rect: CGRect) -> NSRect {
            NSRect(x: rect.minX - settingsFrame.minX, y: rect.minY - windowTop, width: rect.width, height: rect.height)
        }
        var zone: NSRect?
        var ring: NSRect?
        var pointer: NSPoint?
        if !hidden {
            if isDragging, let snapshot {
                zone = local(snapshot.visibleFrame)
            } else if let row = snapshot?.row, let visible = snapshot?.visibleFrame,
                      mode == .turnOn(located: true) || mode == .stale {
                let rowRect = local(row.rowFrame)
                let clip = local(visible)
                if rowRect.minY >= clip.minY - 2 && rowRect.maxY <= clip.maxY + 2 {
                    ring = rowRect
                    if mode != .stale, let toggle = row.toggleFrame {
                        let toggleRect = local(toggle)
                        pointer = NSPoint(x: toggleRect.minX, y: toggleRect.midY)
                    }
                }
            } else if snapshot == nil, mode == .turnOn(located: true), let switchTarget {
                let scaleX = coordinateScale(external: switchWindowSize?.width, native: settingsFrame.width)
                let scaleY = coordinateScale(external: switchWindowSize?.height, native: settingsFrame.height)
                pointer = NSPoint(x: switchTarget.x / scaleX - 20, y: switchTarget.y / scaleY)
            }
        }
        overlayView.show(zone: zone, label: copy.dropHere)
        overlayView.show(ring: ring, pointer: pointer, label: copy.turnThisOn)
        if overlayView.isShowingAnything {
            if !overlayPanel.isVisible || !isDragging {
                overlayPanel.order(.above, relativeTo: settingsWindow)
            }
        } else if overlayPanel.isVisible {
            DispatchQueue.main.asyncAfter(deadline: .now() + motionBase) { [weak self] in
                guard let self, !overlayView.isShowingAnything else { return }
                overlayPanel.orderOut(nil)
            }
        }
    }

    private func resolveModalSheetState(_ info: SystemSettingsWindowInfo) -> Bool {
        if let hasModalSheet = info.axHasModalSheet {
            didEstablishFallbackWindowBaseline = true
            if hasModalSheet {
                fallbackModalWindowIDs = info.attachedSheetCandidateWindowIDs
                knownFallbackWindowIDs.formUnion(
                    info.layerZeroWindowIDs.subtracting(fallbackModalWindowIDs)
                )
            } else {
                knownFallbackWindowIDs.formUnion(info.layerZeroWindowIDs)
                fallbackModalWindowIDs.removeAll()
            }
            return hasModalSheet
        }
        if authSheetVisible {
            let hadTrackedFallbackModal = !fallbackModalWindowIDs.isEmpty
            if !hadTrackedFallbackModal {
                fallbackModalWindowIDs = info.attachedSheetCandidateWindowIDs
            }
            fallbackModalWindowIDs.formIntersection(info.layerZeroWindowIDs)
            if !hadTrackedFallbackModal && fallbackModalWindowIDs.isEmpty {
                return true
            }
            return !fallbackModalWindowIDs.isEmpty
        }
        if !didEstablishFallbackWindowBaseline {
            didEstablishFallbackWindowBaseline = true
            knownFallbackWindowIDs = info.layerZeroWindowIDs
            fallbackModalWindowIDs.removeAll()
            return false
        }
        guard lastDropAt != nil || cardController.hasBeenDragged, !isDragging else {
            knownFallbackWindowIDs.formUnion(info.layerZeroWindowIDs)
            fallbackModalWindowIDs.removeAll()
            return false
        }
        fallbackModalWindowIDs.formUnion(
            info.attachedSheetCandidateWindowIDs.subtracting(knownFallbackWindowIDs)
        )
        fallbackModalWindowIDs.formIntersection(info.layerZeroWindowIDs)
        if fallbackModalWindowIDs.isEmpty {
            knownFallbackWindowIDs.formUnion(info.layerZeroWindowIDs)
        }
        return !fallbackModalWindowIDs.isEmpty
    }

    private func coordinateScale(external: CGFloat?, native: CGFloat) -> CGFloat {
        guard let external, native > 0 else { return 1 }
        let ratio = external / native
        return ratio > 1.25 ? ratio : 1
    }
}

private struct SettingsTarget {
    enum Pane {
        case screenRecording, accessibility, protectionOverride
    }

    private static let recordingTitles = Set(GuideLocale.allCases.map { GuideCopy.resolve($0).screenRecording })
        .union([GuideCopy.recordingWithAudio, "Screen & System Audio Recording", "Screen and System Audio Recording"])
    private static let accessibilityTitles = Set(GuideLocale.allCases.map { GuideCopy.resolve($0).accessibility })
    static let controlTitles = Set(GuideLocale.allCases.map { GuideCopy.resolve($0).protectionOverride }).union([
        "系統與App保護覆蓋", "Anular protección del sistema y de las apps", "Contournement des protections système et des apps",
        "设备控制和数据访问", "裝置控制與資料取用",
        "Device Control & Data Access", "Device Control and Data Access",
    ])

    private var process: pid_t?
    private(set) var number: Int?
    private var page: String?
    private var startedAt: Date?

    private func matchesRequest(_ title: String, requested: Pane?) -> Bool {
        switch requested {
        case .screenRecording: return Self.recordingTitles.contains(title)
        case .accessibility: return Self.accessibilityTitles.contains(title) || Self.controlTitles.contains(title)
        case .protectionOverride: return Self.controlTitles.contains(title)
        case nil: return false
        }
    }

    mutating func accepts(pid: pid_t, window: Int, title: String?,
                          requested: Pane?, at now: Date = Date()) -> Bool {
        if let process, process != pid || number != window { return false }
        if process == nil {
            process = pid
            number = window
            startedAt = now
        }
        guard let title else { return true }
        if let page, page != title {
            guard !matchesRequest(page, requested: requested),
                  let startedAt, now.timeIntervalSince(startedAt) < settingsPaneSettleInterval else {
                return false
            }
        }
        if !title.isEmpty { page = title }
        return true
    }
}

private struct SystemSettingsWindowInfo {
    let title: String?
    let frame: NSRect
    let windowNumber: Int
    let axHasModalSheet: Bool?
    let pickerVisible: Bool
    let layerZeroWindowIDs: Set<CGWindowID>
    let attachedSheetCandidateWindowIDs: Set<CGWindowID>
}

private func accessibilityElements(
    of element: AXUIElement,
    attribute: CFString
) -> [AXUIElement]? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute, &value) == .success,
          let elements = value as? [AXUIElement] else { return nil }
    return elements
}

private func accessibilityRole(of element: AXUIElement) -> String? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(
        element,
        kAXRoleAttribute as CFString,
        &value
    ) == .success else { return nil }
    return value as? String
}

private func systemSettingsHasModalPresentation(pid: pid_t) -> Bool? {
    guard AXIsProcessTrusted() else { return nil }
    let application = AXUIElementCreateApplication(pid)
    guard let windows = accessibilityElements(
        of: application,
        attribute: kAXWindowsAttribute as CFString
    ) else { return nil }
    var didEncounterUnavailableAttribute = false
    for window in windows {
        if let role = accessibilityRole(of: window) {
            if role == kAXSheetRole as String {
                return true
            }
        } else {
            didEncounterUnavailableAttribute = true
        }
        if let children = accessibilityElements(
            of: window,
            attribute: kAXChildrenAttribute as CFString
        ) {
            for child in children {
                guard let role = accessibilityRole(of: child) else {
                    didEncounterUnavailableAttribute = true
                    continue
                }
                if role == kAXSheetRole as String {
                    return true
                }
            }
        } else {
            didEncounterUnavailableAttribute = true
        }
        var modalValue: CFTypeRef?
        if AXUIElementCopyAttributeValue(
            window,
            kAXModalAttribute as CFString,
            &modalValue
        ) == .success,
           let isModal = modalValue as? Bool {
            if isModal {
                return true
            }
        } else {
            didEncounterUnavailableAttribute = true
        }
    }
    return didEncounterUnavailableAttribute ? nil : false
}

private func systemSettingsAttachedSheetCandidates(
    windows: [(id: CGWindowID, frame: CGRect)],
    mainWindowID: CGWindowID,
    mainFrame: CGRect
) -> Set<CGWindowID> {
    let mainArea = mainFrame.width * mainFrame.height
    guard mainArea > 0 else { return [] }
    return Set(windows.compactMap { candidate -> CGWindowID? in
        guard candidate.id != mainWindowID else { return nil }
        let frame = candidate.frame
        let area = frame.width * frame.height
        guard frame.width >= 180,
              frame.height >= 100,
              area < mainArea * 0.9 else { return nil }
        let intersection = frame.intersection(mainFrame)
        guard !intersection.isNull else { return nil }
        let intersectionArea = intersection.width * intersection.height
        let center = CGPoint(x: frame.midX, y: frame.midY)
        let topAttachmentLimit = mainFrame.minY + min(140, mainFrame.height * 0.25)
        guard mainFrame.contains(center),
              intersectionArea >= area * 0.9,
              abs(frame.midX - mainFrame.midX) <= mainFrame.width * 0.18,
              frame.minY >= mainFrame.minY - 8,
              frame.minY <= topAttachmentLimit else { return nil }
        return candidate.id
    })
}

private func attachedAppPicker(
    windows: [(id: CGWindowID, frame: CGRect)], parentID: CGWindowID
) -> (id: CGWindowID, frame: CGRect)? {
    guard let index = windows.firstIndex(where: { $0.id == parentID }) else { return nil }
    let parent = windows[index].frame
    return windows[..<index].first { candidate in
        let frame = candidate.frame
        let topOffset = frame.minY - parent.minY
        let centered = abs(frame.midX - parent.midX) <= 3 && (0...96).contains(topOffset)
        let spansParent = frame.minX <= parent.minX && frame.maxX >= parent.maxX &&
            (0...parent.height / 2).contains(topOffset)
        return frame.width > 360 && frame.height > 260 && (centered || spansParent)
    }
}

private func inferredPickerParent(
    windows: [(id: CGWindowID, frame: CGRect)], pickerID: CGWindowID
) -> CGWindowID? {
    windows.first { candidate in
        candidate.id != pickerID &&
            attachedAppPicker(windows: windows, parentID: candidate.id)?.id == pickerID
    }?.id
}

private func systemSettingsWindowInfo(
    pid: pid_t, pickerParentWindow: Int?, inferPickerParent: Bool = false
) -> SystemSettingsWindowInfo? {
    guard let rawList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] else { return nil }
    var windowTitles: [CGWindowID: String?] = [:]
    var bestTitle: String?
    var bestArea: CGFloat = 0
    var bestRect: CGRect?
    var bestWindowID: CGWindowID = 0
    var layerZeroWindows: [(id: CGWindowID, frame: CGRect)] = []
    for info in rawList {
        guard let ownerPID = info[kCGWindowOwnerPID as String] as? NSNumber,
              ownerPID.int32Value == pid,
              let layer = info[kCGWindowLayer as String] as? NSNumber,
              layer.intValue == 0,
              let bounds = info[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
              let windowID = info[kCGWindowNumber as String] as? NSNumber else { continue }
        let cgWindowID = CGWindowID(windowID.intValue)
        layerZeroWindows.append((id: cgWindowID, frame: rect))
        windowTitles[cgWindowID] = info[kCGWindowName as String] as? String
        guard rect.width > 360, rect.height > 260 else { continue }
        let area = rect.width * rect.height
        guard area > bestArea else { continue }
        bestArea = area
        bestTitle = info[kCGWindowName as String] as? String
        bestRect = rect
        bestWindowID = cgWindowID
    }
    guard var cgFrame = bestRect else { return nil }
    var modal = systemSettingsHasModalPresentation(pid: pid)
    var pickerID: CGWindowID?
    var pickerParentWindow = pickerParentWindow
    if pickerParentWindow == nil, inferPickerParent,
       let parentID = inferredPickerParent(windows: layerZeroWindows, pickerID: bestWindowID) {
        pickerParentWindow = Int(parentID)
    }
    if let pickerParentWindow, let parentID = CGWindowID(exactly: pickerParentWindow),
       let parent = layerZeroWindows.first(where: { $0.id == parentID }),
       let picker = attachedAppPicker(windows: layerZeroWindows, parentID: parentID),
       bestWindowID == parentID || bestWindowID == picker.id {
        bestWindowID = parentID
        bestTitle = windowTitles[parentID] ?? nil
        cgFrame = parent.frame.union(picker.frame)
        pickerID = picker.id
        modal = true
    }
    var attachedSheets = systemSettingsAttachedSheetCandidates(
        windows: layerZeroWindows, mainWindowID: bestWindowID, mainFrame: cgFrame
    )
    if let pickerID { attachedSheets.insert(pickerID) }
    return SystemSettingsWindowInfo(
        title: bestTitle,
        frame: appKitRect(fromQuartz: cgFrame),
        windowNumber: Int(bestWindowID),
        axHasModalSheet: modal,
        pickerVisible: pickerID != nil,
        layerZeroWindowIDs: Set(layerZeroWindows.map(\.id)),
        attachedSheetCandidateWindowIDs: attachedSheets
    )
}

private func appKitRect(fromQuartz quartzRect: CGRect) -> NSRect {
    for screen in NSScreen.screens {
        guard let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")]
            as? NSNumber else { continue }
        let displayBounds = CGDisplayBounds(CGDirectDisplayID(number.uint32Value))
        guard displayBounds.intersects(quartzRect) else { continue }
        let scale = max(
            1,
            min(
                screen.backingScaleFactor,
                displayBounds.width / max(screen.frame.width, 1)
            )
        )
        return NSRect(
            x: screen.frame.minX + (quartzRect.minX - displayBounds.minX) / scale,
            y: screen.frame.maxY - (quartzRect.minY - displayBounds.minY) / scale
                - quartzRect.height / scale,
            width: quartzRect.width / scale,
            height: quartzRect.height / scale
        )
    }
    let desktopTop = NSScreen.screens.map(\.frame.maxY).max() ?? 0
    return NSRect(
        x: quartzRect.minX,
        y: desktopTop - quartzRect.maxY,
        width: quartzRect.width,
        height: quartzRect.height
    )
}

private final class PermissionGuideApplicationDelegate: NSObject, NSApplicationDelegate {
    private var coordinator: PermissionGuideCoordinator?
    private var inputBuffer = Data()

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        guard CommandLine.arguments.count >= 2 else {
            emit(["type": "error", "message": "Missing Computer Use.app path."])
            NSApp.terminate(nil)
            return
        }
        let appURL = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let locale = CommandLine.arguments.count >= 3
            ? GuideLocale(rawValue: CommandLine.arguments[2]) ?? .en
            : .en
        guard FileManager.default.fileExists(atPath: appURL.path) else {
            emit(["type": "error", "message": "Computer Use.app is unavailable."])
            NSApp.terminate(nil)
            return
        }
        let remoteName = appURL.lastPathComponent == remoteDesktopBundle ? CommandLine.arguments.dropFirst(3).first : nil
        if remoteName != nil {
            guard let bundle = Bundle(url: appURL),
                  bundle.bundleIdentifier?.hasSuffix(".remote-daemon") == true,
                  bundle.executableURL?.lastPathComponent == "CindyRemoteDaemon" else {
                emit(["type": "error", "message": "Remote desktop app unavailable."])
                NSApp.terminate(nil)
                return
            }
        }
        let coordinator = PermissionGuideCoordinator(appURL: appURL, locale: locale, remoteName: remoteName)
        self.coordinator = coordinator
        coordinator.start()
        beginReadingCommands()
        emit(["type": "ready"])
    }

    func applicationWillTerminate(_ notification: Notification) {
        FileHandle.standardInput.readabilityHandler = nil
        coordinator?.dismiss(reason: "terminated")
    }

    private func beginReadingCommands() {
        FileHandle.standardInput.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                DispatchQueue.main.async { NSApp.terminate(nil) }
                return
            }
            DispatchQueue.main.async { self?.consume(data) }
        }
    }

    private func consume(_ data: Data) {
        inputBuffer.append(data)
        while let newline = inputBuffer.firstIndex(of: 0x0A) {
            let line = inputBuffer.prefix(upTo: newline)
            inputBuffer.removeSubrange(...newline)
            guard !line.isEmpty,
                  let update = try? JSONDecoder().decode(PermissionUpdate.self, from: line) else { continue }
            if update.type == "dismiss" {
                coordinator?.dismiss(reason: "electron-dismissed")
                NSApp.terminate(nil)
            } else if update.type == "update" {
                coordinator?.apply(update)
            }
        }
    }
}

#if !COMPUTER_PERMISSION_GUIDE_TEST
private let application = NSApplication.shared
private let delegate = PermissionGuideApplicationDelegate()
application.delegate = delegate
application.setActivationPolicy(.accessory)
application.finishLaunching()
application.run()
#endif
