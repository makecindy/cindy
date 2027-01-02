use std::cell::Cell;
use std::io::{self, Read, Write};
use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};
use windows_sys::core::w;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows_sys::Win32::Globalization::GetUserDefaultUILanguage;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Shell::*;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

const TITLE: &str = "Cindy Remote Desktop";
const TRAY: u32 = WM_APP + 1;
const UPDATE: u32 = WM_APP + 2;
const STOP: usize = 1;

thread_local! {
    static MODE: Cell<Option<usize>> = const { Cell::new(None) };
    static TASKBAR_CREATED: u32 = unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) };
    static LABELS: [&'static str; 5] = labels(unsafe { GetUserDefaultUILanguage() });
}

fn labels(language: u16) -> [&'static str; 5] {
    match language {
        0x0404 | 0x0c04 | 0x1404 => ["等待連線", "線上", "正在分享螢幕", "正在被遠端控制", "關閉遠端桌面"],
        0x0416 => ["Aguardando conexão", "Online", "Compartilhando tela", "Controle remoto ativo", "Desativar a área de trabalho remota"],
        _ => match language & 0x3ff {
            0x04 => ["等待连接", "在线", "正在共享屏幕", "正在被远程控制", "关闭远程桌面"],
            0x11 => ["接続待ち", "オンライン", "画面を共有中", "リモート操作中", "リモートデスクトップをオフにする"],
            0x12 => ["연결 대기 중", "온라인", "화면 공유 중", "원격 제어 중", "원격 데스크톱 끄기"],
            0x07 => ["Warten auf Verbindung", "Online", "Bildschirm wird geteilt", "Fernsteuerung aktiv", "Remotedesktop ausschalten"],
            0x0c => ["En attente de connexion", "En ligne", "Écran partagé", "Contrôle à distance actif", "Désactiver le bureau à distance"],
            0x0a => ["Esperando conexión", "En línea", "Compartiendo pantalla", "Control remoto activo", "Desactivar escritorio remoto"],
            0x16 => ["A aguardar ligação", "Online", "Ecrã partilhado", "Controlo remoto ativo", "Desativar ambiente de trabalho remoto"],
            0x21 => ["Menunggu koneksi", "Online", "Layar sedang dibagikan", "Sedang dikontrol dari jarak jauh", "Matikan Desktop Jarak Jauh"],
            _ => ["Waiting for a connection", "Online", "Screen being viewed", "Being controlled", "Turn Off Remote Desktop"],
        }
    }
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}

unsafe fn icon(hwnd: HWND) -> NOTIFYICONDATAW {
    let mut data: NOTIFYICONDATAW = zeroed();
    data.cbSize = size_of::<NOTIFYICONDATAW>() as u32;
    data.hWnd = hwnd;
    data.uID = 1;
    data
}

unsafe fn refresh(hwnd: HWND, mode: usize) {
    let mut data = icon(hwnd);
    data.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
    data.uCallbackMessage = TRAY;
    let tip = LABELS.with(|s| format!("{TITLE} · {}", s[mode]));
    for (dest, ch) in data.szTip.iter_mut().zip(tip.encode_utf16()) {
        *dest = ch;
    }
    let mut stock: SHSTOCKICONINFO = zeroed();
    stock.cbSize = size_of::<SHSTOCKICONINFO>() as u32;
    let id = if mode >= 2 { SIID_NETWORKCONNECT } else { SIID_DESKTOPPC };
    if SHGetStockIconInfo(id, SHGSI_ICON | SHGSI_SMALLICON, &mut stock) >= 0 {
        data.hIcon = stock.hIcon;
    } else {
        data.hIcon = LoadIconW(null_mut(), IDI_APPLICATION);
    }
    if Shell_NotifyIconW(NIM_MODIFY, &data) == 0 && Shell_NotifyIconW(NIM_ADD, &data) == 0 {
        SetTimer(hwnd, 1, 3000, None);
    } else {
        KillTimer(hwnd, 1);
    }
    if !stock.hIcon.is_null() {
        DestroyIcon(stock.hIcon);
    }
}

unsafe fn popup(hwnd: HWND, mode: usize) {
    let menu = CreatePopupMenu();
    if menu.is_null() { return; }
    let labels = LABELS.with(|s| *s);
    AppendMenuW(menu, MF_GRAYED, 0, wide(TITLE).as_ptr());
    AppendMenuW(menu, MF_GRAYED, 0, wide(labels[mode]).as_ptr());
    AppendMenuW(menu, MF_SEPARATOR, 0, null());
    AppendMenuW(menu, MF_STRING, STOP, wide(labels[4]).as_ptr());
    let mut pos: POINT = zeroed();
    GetCursorPos(&mut pos);
    SetForegroundWindow(hwnd);
    let command = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
        pos.x, pos.y, 0, hwnd, null());
    DestroyMenu(menu);
    PostMessageW(hwnd, WM_NULL, 0, 0);
    if command == STOP as i32 && IsWindow(hwnd) != 0 {
        let _ = io::stdout().write_all(b"stop\n");
        DestroyWindow(hwnd);
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        UPDATE if w <= 3 => {
            MODE.set(Some(w));
            refresh(hwnd, w);
        }
        TRAY if matches!(l as u32, WM_RBUTTONUP | WM_LBUTTONUP | WM_CONTEXTMENU | NIN_SELECT) => {
            if let Some(mode) = MODE.get() { popup(hwnd, mode); }
        }
        WM_DESTROY => {
            Shell_NotifyIconW(NIM_DELETE, &icon(hwnd));
            PostQuitMessage(0);
        }
        _ if msg == WM_TIMER || (msg != 0 && TASKBAR_CREATED.with(|id| *id == msg)) => {
            if let Some(mode) = MODE.get() { refresh(hwnd, mode); }
        }
        _ => return DefWindowProcW(hwnd, msg, w, l),
    }
    0
}

pub fn run() {
    unsafe {
        let mut class: WNDCLASSW = zeroed();
        class.lpszClassName = w!("CindyRemoteDesktopMenu");
        class.hInstance = GetModuleHandleW(null());
        class.lpfnWndProc = Some(window_proc);
        if RegisterClassW(&class) == 0 { return; }
        let hwnd = CreateWindowExW(WS_EX_TOOLWINDOW, class.lpszClassName, wide(TITLE).as_ptr(),
            WS_POPUP, 0, 0, 0, 0, null_mut(), null_mut(), class.hInstance, null());
        if hwnd.is_null() { return; }
        let handle = hwnd as usize;
        std::thread::spawn(move || {
            let mut input = io::stdin().lock();
            let mut byte = [0];
            while input.read_exact(&mut byte).is_ok() {
                if PostMessageW(handle as HWND, UPDATE, byte[0].into(), 0) == 0 { return; }
            }
            PostMessageW(handle as HWND, WM_CLOSE, 0, 0);
        });
        let mut message = zeroed();
        while GetMessageW(&mut message, null_mut(), 0, 0) > 0 {
            DispatchMessageW(&message);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chooses_the_ui_language_and_falls_back_to_english() {
        assert_eq!(labels(0x0804)[4], "关闭远程桌面");
        assert_eq!(labels(0x0c04)[4], "關閉遠端桌面");
        assert_ne!(labels(0x0416), labels(0x0816));
        assert_eq!(labels(0xffff)[4], "Turn Off Remote Desktop");
    }
}
