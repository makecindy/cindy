; NSIS runs before Electron/i18next. Match the client language switch used in
; installer-directory-messages.nsh, with English fallback for other languages.
Var cindyHostMessage

!macro cindyHostMessage KEY
  ${Switch} $LANGUAGE
    ${Case} 2052 ; zh-CN
      StrCpy $cindyHostMessage "${${KEY}_zh_CN}"
      ${Break}
    ${Case} 1028 ; zh-TW
      StrCpy $cindyHostMessage "${${KEY}_zh_TW}"
      ${Break}
    ${Case} 1041 ; ja
      StrCpy $cindyHostMessage "${${KEY}_ja}"
      ${Break}
    ${Case} 1042 ; ko
      StrCpy $cindyHostMessage "${${KEY}_ko}"
      ${Break}
    ${Case} 1034 ; es
    ${Case} 3082 ; es-ES modern sort
    ${Case} 2058 ; es-MX
      StrCpy $cindyHostMessage "${${KEY}_es}"
      ${Break}
    ${Case} 1036 ; fr
      StrCpy $cindyHostMessage "${${KEY}_fr}"
      ${Break}
    ${Case} 1031 ; de
      StrCpy $cindyHostMessage "${${KEY}_de}"
      ${Break}
    ${Case} 2070 ; pt-PT
      StrCpy $cindyHostMessage "${${KEY}_pt_PT}"
      ${Break}
    ${Case} 1046 ; pt-BR
      StrCpy $cindyHostMessage "${${KEY}_pt_BR}"
      ${Break}
    ${Case} 1057 ; id
      StrCpy $cindyHostMessage "${${KEY}_id}"
      ${Break}
    ${Default}
      StrCpy $cindyHostMessage "${${KEY}_en}"
      ${Break}
  ${EndSwitch}
!macroend

!define cindyHostWaitingCheck_en "Checking ${PRODUCT_FILENAME} background service (up to 30 seconds)..."
!define cindyHostWaitingCheck_zh_CN "正在检查 ${PRODUCT_FILENAME} 后台服务，最多约 30 秒，请稍候..."
!define cindyHostWaitingCheck_zh_TW "正在檢查 ${PRODUCT_FILENAME} 背景服務，最多約 30 秒，請稍候..."
!define cindyHostWaitingCheck_ja "${PRODUCT_FILENAME} のバックグラウンドサービスを確認しています（最大約 30 秒）..."
!define cindyHostWaitingCheck_ko "${PRODUCT_FILENAME} 백그라운드 서비스를 확인하는 중입니다(최대 약 30초)..."
!define cindyHostWaitingCheck_es "Comprobando el servicio en segundo plano de ${PRODUCT_FILENAME} (hasta 30 segundos)..."
!define cindyHostWaitingCheck_fr "Vérification du service en arrière-plan de ${PRODUCT_FILENAME} (jusqu’à 30 secondes)..."
!define cindyHostWaitingCheck_de "Hintergrunddienst von ${PRODUCT_FILENAME} wird geprüft (bis zu 30 Sekunden)..."
!define cindyHostWaitingCheck_pt_PT "A verificar o serviço em segundo plano de ${PRODUCT_FILENAME} (até 30 segundos)..."
!define cindyHostWaitingCheck_pt_BR "Verificando o serviço em segundo plano de ${PRODUCT_FILENAME} (até 30 segundos)..."
!define cindyHostWaitingCheck_id "Memeriksa layanan latar belakang ${PRODUCT_FILENAME} (hingga 30 detik)..."

!define cindyHostWaitingStop_en "Stopping ${PRODUCT_FILENAME} background service safely (up to about 3 minutes)..."
!define cindyHostWaitingStop_zh_CN "正在安全停止 ${PRODUCT_FILENAME} 后台服务，最多约 3 分钟，请稍候..."
!define cindyHostWaitingStop_zh_TW "正在安全停止 ${PRODUCT_FILENAME} 背景服務，最多約 3 分鐘，請稍候..."
!define cindyHostWaitingStop_ja "${PRODUCT_FILENAME} のバックグラウンドサービスを安全に停止しています（最大約 3 分）..."
!define cindyHostWaitingStop_ko "${PRODUCT_FILENAME} 백그라운드 서비스를 안전하게 중지하는 중입니다(최대 약 3분)..."
!define cindyHostWaitingStop_es "Deteniendo de forma segura el servicio en segundo plano de ${PRODUCT_FILENAME} (hasta unos 3 minutos)..."
!define cindyHostWaitingStop_fr "Arrêt sécurisé du service en arrière-plan de ${PRODUCT_FILENAME} (jusqu’à environ 3 minutes)..."
!define cindyHostWaitingStop_de "Hintergrunddienst von ${PRODUCT_FILENAME} wird sicher beendet (bis zu ca. 3 Minuten)..."
!define cindyHostWaitingStop_pt_PT "A parar em segurança o serviço em segundo plano de ${PRODUCT_FILENAME} (até cerca de 3 minutos)..."
!define cindyHostWaitingStop_pt_BR "Parando com segurança o serviço em segundo plano de ${PRODUCT_FILENAME} (até cerca de 3 minutos)..."
!define cindyHostWaitingStop_id "Menghentikan layanan latar belakang ${PRODUCT_FILENAME} dengan aman (hingga sekitar 3 menit)..."

!define cindyHostConfirmIdle_en "${PRODUCT_FILENAME} is running. Please close it before continuing.$\n$\nClick OK to close it safely and continue."
!define cindyHostConfirmIdle_zh_CN "${PRODUCT_FILENAME} 正在运行，请先关闭后再继续。$\n$\n点击「确定」将在安全关闭后继续。"
!define cindyHostConfirmIdle_zh_TW "${PRODUCT_FILENAME} 正在執行，請先關閉後再繼續。$\n$\n點擊「確定」將在安全關閉後繼續。"
!define cindyHostConfirmIdle_ja "${PRODUCT_FILENAME} が実行中です。続行する前に終了してください。$\n$\n「OK」をクリックすると安全に終了して続行します。"
!define cindyHostConfirmIdle_ko "${PRODUCT_FILENAME}이(가) 실행 중입니다. 계속하기 전에 종료해 주세요.$\n$\n확인을 클릭하면 안전하게 종료한 후 계속합니다."
!define cindyHostConfirmIdle_es "${PRODUCT_FILENAME} se está ejecutando. Ciérralo antes de continuar.$\n$\nHaz clic en Aceptar para cerrarlo de forma segura y continuar."
!define cindyHostConfirmIdle_fr "${PRODUCT_FILENAME} est en cours d’exécution. Veuillez le fermer avant de continuer.$\n$\nCliquez sur OK pour le fermer en toute sécurité et continuer."
!define cindyHostConfirmIdle_de "${PRODUCT_FILENAME} wird ausgeführt. Bitte schließe die App, bevor du fortfährst.$\n$\nKlicke auf OK, um sie sicher zu beenden und fortzufahren."
!define cindyHostConfirmIdle_pt_PT "${PRODUCT_FILENAME} está em execução. Feche-o antes de continuar.$\n$\nClique em OK para o fechar em segurança e continuar."
!define cindyHostConfirmIdle_pt_BR "${PRODUCT_FILENAME} está em execução. Feche-o antes de continuar.$\n$\nClique em OK para fechá-lo com segurança e continuar."
!define cindyHostConfirmIdle_id "${PRODUCT_FILENAME} sedang berjalan. Tutup terlebih dahulu sebelum melanjutkan.$\n$\nKlik OK untuk menutupnya dengan aman dan melanjutkan."

!define cindyHostBusyConfirm_en "Tasks are still running in ${PRODUCT_FILENAME}, and continuing will interrupt them.$\n$\nClick OK to close ${PRODUCT_FILENAME} and stop its background service safely."
!define cindyHostBusyConfirm_zh_CN "${PRODUCT_FILENAME} 后台仍有任务正在运行，继续操作会中断当前任务。$\n$\n点击「确定」将关闭应用并安全停止后台服务后继续。"
!define cindyHostBusyConfirm_zh_TW "${PRODUCT_FILENAME} 背景仍有任務正在執行，繼續操作會中斷目前任務。$\n$\n點擊「確定」將關閉應用程式並安全停止背景服務後繼續。"
!define cindyHostBusyConfirm_ja "${PRODUCT_FILENAME} のバックグラウンドでタスクが実行中です。続行すると現在のタスクが中断されます。$\n$\n「OK」をクリックするとアプリを閉じてバックグラウンドサービスを安全に停止し、続行します。"
!define cindyHostBusyConfirm_ko "${PRODUCT_FILENAME} 백그라운드에서 작업이 실행 중이며, 계속하면 현재 작업이 중단됩니다.$\n$\n확인을 클릭하면 앱을 닫고 백그라운드 서비스를 안전하게 중지한 후 계속합니다."
!define cindyHostBusyConfirm_es "Todavía hay tareas ejecutándose en ${PRODUCT_FILENAME} y continuar las interrumpirá.$\n$\nHaz clic en Aceptar para cerrar ${PRODUCT_FILENAME} y detener su servicio en segundo plano de forma segura."
!define cindyHostBusyConfirm_fr "Des tâches sont encore en cours dans ${PRODUCT_FILENAME}, et continuer les interrompra.$\n$\nCliquez sur OK pour fermer ${PRODUCT_FILENAME} et arrêter son service en arrière-plan en toute sécurité."
!define cindyHostBusyConfirm_de "In ${PRODUCT_FILENAME} laufen noch Aufgaben, die beim Fortfahren unterbrochen werden.$\n$\nKlicke auf OK, um ${PRODUCT_FILENAME} zu schließen und den Hintergrunddienst sicher zu beenden."
!define cindyHostBusyConfirm_pt_PT "Ainda existem tarefas em execução em ${PRODUCT_FILENAME} e continuar irá interrompê-las.$\n$\nClique em OK para fechar ${PRODUCT_FILENAME} e parar o serviço em segundo plano em segurança."
!define cindyHostBusyConfirm_pt_BR "Ainda há tarefas em execução em ${PRODUCT_FILENAME} e continuar irá interrompê-las.$\n$\nClique em OK para fechar ${PRODUCT_FILENAME} e parar o serviço em segundo plano com segurança."
!define cindyHostBusyConfirm_id "Masih ada tugas yang berjalan di ${PRODUCT_FILENAME}, dan melanjutkan akan menghentikannya.$\n$\nKlik OK untuk menutup ${PRODUCT_FILENAME} dan menghentikan layanan latar belakangnya dengan aman."

!define cindyHostOtherUser_en "Another Windows user is running ${PRODUCT_FILENAME} from this folder. No installation files were changed.$\n$\nAsk that user to quit ${PRODUCT_FILENAME}, then try again."
!define cindyHostOtherUser_zh_CN "另一位 Windows 用户正在运行此目录下的 ${PRODUCT_FILENAME} 后台服务，操作已中止，未修改任何安装文件。$\n$\n请该用户先退出 ${PRODUCT_FILENAME} 后重试。"
!define cindyHostOtherUser_zh_TW "另一位 Windows 使用者正在執行此目錄下的 ${PRODUCT_FILENAME} 背景服務，操作已中止，未修改任何安裝檔案。$\n$\n請該使用者先退出 ${PRODUCT_FILENAME} 後重試。"
!define cindyHostOtherUser_ja "別の Windows ユーザーがこのフォルダーの ${PRODUCT_FILENAME} バックグラウンドサービスを実行中のため中止しました。インストールファイルは変更されていません。$\n$\nそのユーザーに ${PRODUCT_FILENAME} を終了してもらってから再試行してください。"
!define cindyHostOtherUser_ko "다른 Windows 사용자가 이 폴더에서 ${PRODUCT_FILENAME} 백그라운드 서비스를 실행 중이어서 작업을 중단했습니다. 설치 파일은 변경되지 않았습니다.$\n$\n해당 사용자가 ${PRODUCT_FILENAME}을(를) 종료한 후 다시 시도하세요."
!define cindyHostOtherUser_es "Otro usuario de Windows está ejecutando ${PRODUCT_FILENAME} desde esta carpeta. No se modificó ningún archivo de instalación.$\n$\nPídele que salga de ${PRODUCT_FILENAME} y vuelve a intentarlo."
!define cindyHostOtherUser_fr "Un autre utilisateur Windows exécute ${PRODUCT_FILENAME} depuis ce dossier. Aucun fichier d’installation n’a été modifié.$\n$\nDemandez-lui de quitter ${PRODUCT_FILENAME}, puis réessayez."
!define cindyHostOtherUser_de "Ein anderer Windows-Benutzer führt ${PRODUCT_FILENAME} aus diesem Ordner aus. Es wurden keine Installationsdateien geändert.$\n$\nBitte diesen Benutzer, ${PRODUCT_FILENAME} zu beenden, und versuche es erneut."
!define cindyHostOtherUser_pt_PT "Outro utilizador do Windows está a executar ${PRODUCT_FILENAME} a partir desta pasta. Nenhum ficheiro de instalação foi alterado.$\n$\nPeça a esse utilizador para sair de ${PRODUCT_FILENAME} e tente novamente."
!define cindyHostOtherUser_pt_BR "Outro usuário do Windows está executando ${PRODUCT_FILENAME} a partir desta pasta. Nenhum arquivo de instalação foi alterado.$\n$\nPeça a esse usuário para sair de ${PRODUCT_FILENAME} e tente novamente."
!define cindyHostOtherUser_id "Pengguna Windows lain sedang menjalankan ${PRODUCT_FILENAME} dari folder ini. Tidak ada berkas pemasangan yang diubah.$\n$\nMinta pengguna tersebut keluar dari ${PRODUCT_FILENAME}, lalu coba lagi."

!define cindyHostNotStarted_en "${PRODUCT_FILENAME} could not start stopping its background service because it is busy or still open. No installation files were changed.$\n$\nClose all ${PRODUCT_FILENAME} windows or wait for tasks to finish, then try again."
!define cindyHostNotStarted_zh_CN "${PRODUCT_FILENAME} 后台服务当前正忙或仍有窗口占用资料，未能开始停机，操作已中止，未修改任何安装文件。$\n$\n请等待任务完成、关闭所有 ${PRODUCT_FILENAME} 窗口后稍后重试。"
!define cindyHostNotStarted_zh_TW "${PRODUCT_FILENAME} 背景服務目前正忙或仍有視窗占用資料，未能開始停機，操作已中止，未修改任何安裝檔案。$\n$\n請等待任務完成、關閉所有 ${PRODUCT_FILENAME} 視窗後稍後重試。"
!define cindyHostNotStarted_ja "${PRODUCT_FILENAME} のバックグラウンドサービスが使用中またはウィンドウが開いているため停止を開始できず、中止しました。インストールファイルは変更されていません。$\n$\nタスクの完了を待つか ${PRODUCT_FILENAME} のウィンドウをすべて閉じてから再試行してください。"
!define cindyHostNotStarted_ko "${PRODUCT_FILENAME} 백그라운드 서비스가 사용 중이거나 창이 열려 있어 중지를 시작하지 못했습니다. 설치 파일은 변경되지 않았습니다.$\n$\n작업이 끝나기를 기다리거나 모든 ${PRODUCT_FILENAME} 창을 닫은 후 다시 시도하세요."
!define cindyHostNotStarted_es "No se pudo iniciar la detención del servicio en segundo plano de ${PRODUCT_FILENAME} porque está ocupado o sigue abierto. No se modificó ningún archivo de instalación.$\n$\nCierra todas las ventanas de ${PRODUCT_FILENAME} o espera a que terminen las tareas y vuelve a intentarlo."
!define cindyHostNotStarted_fr "Impossible de lancer l’arrêt du service en arrière-plan de ${PRODUCT_FILENAME} car il est occupé ou encore ouvert. Aucun fichier d’installation n’a été modifié.$\n$\nFermez toutes les fenêtres de ${PRODUCT_FILENAME} ou attendez la fin des tâches, puis réessayez."
!define cindyHostNotStarted_de "Der Hintergrunddienst von ${PRODUCT_FILENAME} konnte noch nicht beendet werden, da er beschäftigt ist oder ein Fenster geöffnet bleibt. Es wurden keine Installationsdateien geändert.$\n$\nSchließe alle ${PRODUCT_FILENAME}-Fenster oder warte, bis laufende Aufgaben abgeschlossen sind, und versuche es erneut."
!define cindyHostNotStarted_pt_PT "Não foi possível iniciar a paragem do serviço em segundo plano de ${PRODUCT_FILENAME} porque está ocupado ou ainda aberto. Nenhum ficheiro de instalação foi alterado.$\n$\nFeche todas as janelas de ${PRODUCT_FILENAME} ou aguarde que as tarefas terminem e tente novamente."
!define cindyHostNotStarted_pt_BR "Não foi possível iniciar a parada do serviço em segundo plano de ${PRODUCT_FILENAME} porque ele está ocupado ou ainda aberto. Nenhum arquivo de instalação foi alterado.$\n$\nFeche todas as janelas de ${PRODUCT_FILENAME} ou aguarde o término das tarefas e tente novamente."
!define cindyHostNotStarted_id "Tidak dapat mulai menghentikan layanan latar belakang ${PRODUCT_FILENAME} karena sedang sibuk atau masih terbuka. Tidak ada berkas pemasangan yang diubah.$\n$\nTutup semua jendela ${PRODUCT_FILENAME} atau tunggu tugas selesai, lalu coba lagi."

!define cindyHostRestartRequired_en "Could not confirm that the ${PRODUCT_FILENAME} background service stopped safely. No installation files were changed.$\n$\nRestart your computer before opening ${PRODUCT_FILENAME} again."
!define cindyHostRestartRequired_zh_CN "未能确认 ${PRODUCT_FILENAME} 后台服务已安全退出，操作已中止，未修改任何安装文件。$\n$\n再次打开 ${PRODUCT_FILENAME} 前请先重启电脑。"
!define cindyHostRestartRequired_zh_TW "未能確認 ${PRODUCT_FILENAME} 背景服務已安全退出，操作已中止，未修改任何安裝檔案。$\n$\n再次開啟 ${PRODUCT_FILENAME} 前請先重新啟動電腦。"
!define cindyHostRestartRequired_ja "${PRODUCT_FILENAME} のバックグラウンドサービスが安全に終了したことを確認できなかったため中止しました。インストールファイルは変更されていません。$\n$\n${PRODUCT_FILENAME} を再度開く前にパソコンを再起動してください。"
!define cindyHostRestartRequired_ko "${PRODUCT_FILENAME} 백그라운드 서비스가 안전하게 종료되었는지 확인하지 못해 작업을 중단했습니다. 설치 파일은 변경되지 않았습니다.$\n$\n${PRODUCT_FILENAME}을(를) 다시 열기 전에 컴퓨터를 재시작하세요."
!define cindyHostRestartRequired_es "No se pudo confirmar que el servicio en segundo plano de ${PRODUCT_FILENAME} se haya detenido de forma segura. No se modificó ningún archivo de instalación.$\n$\nReinicia el equipo antes de volver a abrir ${PRODUCT_FILENAME}."
!define cindyHostRestartRequired_fr "Impossible de confirmer que le service en arrière-plan de ${PRODUCT_FILENAME} s’est arrêté en toute sécurité. Aucun fichier d’installation n’a été modifié.$\n$\nRedémarrez votre ordinateur avant de rouvrir ${PRODUCT_FILENAME}."
!define cindyHostRestartRequired_de "Es konnte nicht bestätigt werden, dass der Hintergrunddienst von ${PRODUCT_FILENAME} sicher beendet wurde. Es wurden keine Installationsdateien geändert.$\n$\nStarte den Computer neu, bevor du ${PRODUCT_FILENAME} wieder öffnest."
!define cindyHostRestartRequired_pt_PT "Não foi possível confirmar que o serviço em segundo plano de ${PRODUCT_FILENAME} parou em segurança. Nenhum ficheiro de instalação foi alterado.$\n$\nReinicie o computador antes de voltar a abrir ${PRODUCT_FILENAME}."
!define cindyHostRestartRequired_pt_BR "Não foi possível confirmar que o serviço em segundo plano de ${PRODUCT_FILENAME} parou com segurança. Nenhum arquivo de instalação foi alterado.$\n$\nReinicie o computador antes de abrir ${PRODUCT_FILENAME} novamente."
!define cindyHostRestartRequired_id "Tidak dapat memastikan layanan latar belakang ${PRODUCT_FILENAME} berhenti dengan aman. Tidak ada berkas pemasangan yang diubah.$\n$\nMulai ulang komputer Anda sebelum membuka ${PRODUCT_FILENAME} lagi."

!define cindyHostRestartReinstall_en "Could not confirm that the ${PRODUCT_FILENAME} background service stopped safely. The previous version may already have been removed.$\n$\nRestart your computer, then run the installer again."
!define cindyHostRestartReinstall_zh_CN "未能确认 ${PRODUCT_FILENAME} 后台服务已安全退出，旧版本可能已被移除，安装已中止。$\n$\n请先重启电脑，然后重新运行安装程序。"
!define cindyHostRestartReinstall_zh_TW "未能確認 ${PRODUCT_FILENAME} 背景服務已安全退出，舊版本可能已被移除，安裝已中止。$\n$\n請先重新啟動電腦，然後重新執行安裝程式。"
!define cindyHostRestartReinstall_ja "${PRODUCT_FILENAME} のバックグラウンドサービスが安全に終了したことを確認できなかったためインストールを中止しました。以前のバージョンはすでに削除されている可能性があります。$\n$\nパソコンを再起動してから、インストーラーをもう一度実行してください。"
!define cindyHostRestartReinstall_ko "${PRODUCT_FILENAME} 백그라운드 서비스가 안전하게 종료되었는지 확인하지 못해 설치를 중단했습니다. 이전 버전이 이미 제거되었을 수 있습니다.$\n$\n컴퓨터를 재시작한 후 설치 프로그램을 다시 실행하세요."
!define cindyHostRestartReinstall_es "No se pudo confirmar que el servicio en segundo plano de ${PRODUCT_FILENAME} se haya detenido de forma segura. Es posible que la versión anterior ya se haya eliminado.$\n$\nReinicia el equipo y vuelve a ejecutar el instalador."
!define cindyHostRestartReinstall_fr "Impossible de confirmer que le service en arrière-plan de ${PRODUCT_FILENAME} s’est arrêté en toute sécurité. La version précédente a peut-être déjà été supprimée.$\n$\nRedémarrez votre ordinateur, puis relancez le programme d’installation."
!define cindyHostRestartReinstall_de "Es konnte nicht bestätigt werden, dass der Hintergrunddienst von ${PRODUCT_FILENAME} sicher beendet wurde. Die vorherige Version wurde möglicherweise bereits entfernt.$\n$\nStarte den Computer neu und führe das Installationsprogramm danach erneut aus."
!define cindyHostRestartReinstall_pt_PT "Não foi possível confirmar que o serviço em segundo plano de ${PRODUCT_FILENAME} parou em segurança. A versão anterior pode já ter sido removida.$\n$\nReinicie o computador e volte a executar o instalador."
!define cindyHostRestartReinstall_pt_BR "Não foi possível confirmar que o serviço em segundo plano de ${PRODUCT_FILENAME} parou com segurança. A versão anterior pode já ter sido removida.$\n$\nReinicie o computador e execute o instalador novamente."
!define cindyHostRestartReinstall_id "Tidak dapat memastikan layanan latar belakang ${PRODUCT_FILENAME} berhenti dengan aman. Versi sebelumnya mungkin sudah dihapus.$\n$\nMulai ulang komputer Anda, lalu jalankan pemasang lagi."
