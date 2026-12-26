import AppKit

final class DesktopMenu: NSObject {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    let status = NSMenuItem()
    let labels: [String]

    override init() {
        let translations = [
            "en": ["Waiting for a connection", "Online", "Screen being viewed", "Being controlled", "Turn Off Remote Desktop"],
            "zh-Hans": ["等待连接", "在线", "正在共享屏幕", "正在被远程控制", "关闭远程桌面"],
            "zh-Hant": ["等待連線", "線上", "正在分享螢幕", "正在被遠端控制", "關閉遠端桌面"],
            "ja": ["接続待ち", "オンライン", "画面を共有中", "リモート操作中", "リモートデスクトップをオフにする"],
            "ko": ["연결 대기 중", "온라인", "화면 공유 중", "원격 제어 중", "원격 데스크톱 끄기"],
            "de": ["Warten auf Verbindung", "Online", "Bildschirm wird geteilt", "Fernsteuerung aktiv", "Remotedesktop ausschalten"],
            "fr": ["En attente de connexion", "En ligne", "Écran partagé", "Contrôle à distance actif", "Désactiver le bureau à distance"],
            "es": ["Esperando conexión", "En línea", "Compartiendo pantalla", "Control remoto activo", "Desactivar escritorio remoto"],
            "pt": ["A aguardar ligação", "Online", "Ecrã partilhado", "Controlo remoto ativo", "Desativar ambiente de trabalho remoto"],
            "pt-BR": ["Aguardando conexão", "Online", "Compartilhando tela", "Controle remoto ativo", "Desativar a área de trabalho remota"],
            "id": ["Menunggu koneksi", "Online", "Layar sedang dibagikan", "Sedang dikontrol dari jarak jauh", "Matikan Desktop Jarak Jauh"]
        ]
        let language = Bundle.preferredLocalizations(from: Array(translations.keys).sorted()).first ?? "en"
        labels = translations[language] ?? translations["en"]!
        super.init()
        let menu = NSMenu()
        menu.addItem(withTitle: "Cindy Remote Desktop", action: nil, keyEquivalent: "")
        menu.addItem(status)
        menu.addItem(.separator())
        menu.addItem(withTitle: labels[4], action: #selector(stop), keyEquivalent: "").target = self
        item.menu = menu
        update(0)
    }

    func update(_ mode: Int) {
        guard (0...3).contains(mode) else { return }
        status.title = labels[mode]
        let title = "Cindy Remote Desktop · " + status.title
        item.button?.toolTip = title
        item.button?.image = NSImage(systemSymbolName: mode >= 2 ? "rectangle.on.rectangle.fill" : "desktopcomputer",
                                     accessibilityDescription: title)
    }

    @objc func stop() {
        FileHandle.standardOutput.write(Data("stop\n".utf8))
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let desktopMenu = DesktopMenu()
FileHandle.standardInput.readabilityHandler = { stream in
    let data = stream.availableData
    DispatchQueue.main.async {
        if let mode = data.last { desktopMenu.update(Int(mode)) }
        else { app.terminate(nil) }
    }
}
app.run()
