const RETRY_COPY = {
  'zh-CN': {
    retry: '重试',
    processes_running: '请先关闭 Cindy 及从安装目录运行的其他进程，再重试',
    host_not_stopped: 'Cindy 还有后台操作没有结束，更新没有开始。当前版本可以照常使用，请稍后重试',
    host_restart_required: '无法确认 Cindy 后台服务已安全停止，更新没有继续，应用文件没有改动。请重启电脑，再打开 Cindy 检查更新',
    updater_busy: '另一项更新正在进行，请关闭此窗口后重新检查更新',
    in_progress: '更新重试已在进行中',
    unavailable: '当前更新失败不可重试',
    archive_unavailable: '更新文件已不存在或无法读取，请重新检查更新',
    spawn_failed: '无法启动重试更新，请关闭此窗口后重新检查更新',
  },
  'zh-TW': {
    retry: '重試',
    processes_running: '請先關閉 Cindy 及從安裝目錄執行的其他程序，再重試',
    host_not_stopped: 'Cindy 還有背景操作尚未結束，更新尚未開始。目前版本可以照常使用，請稍後重試',
    host_restart_required: '無法確認 Cindy 背景服務已安全停止，更新未繼續，應用程式檔案沒有變更。請重新啟動電腦，再開啟 Cindy 檢查更新',
    updater_busy: '另一項更新正在進行，請關閉此視窗後重新檢查更新',
    in_progress: '更新重試已在進行中',
    unavailable: '目前的更新失敗無法重試',
    archive_unavailable: '更新檔案已不存在或無法讀取，請重新檢查更新',
    spawn_failed: '無法啟動更新重試，請關閉此視窗後重新檢查更新',
  },
  "es": {
    "retry": "Reintentar",
    "processes_running": "Cierra Cindy y todos los procesos que se ejecuten desde su carpeta de instalación y vuelve a intentarlo",
    "host_not_stopped": "Cindy aún tiene operaciones en segundo plano sin terminar y la actualización no ha comenzado. Puedes seguir usando la versión actual; vuelve a intentarlo más tarde",
    "host_restart_required": "No se pudo confirmar que el servicio en segundo plano de Cindy se detuviera de forma segura. La actualización no continuó y los archivos de la aplicación no han cambiado. Reinicia el equipo, abre Cindy y busca actualizaciones",
    "updater_busy": "Ya hay otra actualización en curso. Cierra esta ventana y vuelve a buscar actualizaciones",
    "in_progress": "Ya hay un reintento de actualización en curso",
    "unavailable": "No se puede reintentar esta actualización fallida",
    "archive_unavailable": "El archivo de actualización falta o no se puede leer. Vuelve a buscar actualizaciones",
    "spawn_failed": "No se pudo reiniciar el actualizador. Cierra esta ventana y vuelve a buscar actualizaciones"
  },
  "fr": {
    "retry": "Réessayer",
    "processes_running": "Fermez Cindy et tous les processus exécutés depuis son dossier d’installation, puis réessayez",
    "host_not_stopped": "Des opérations en arrière-plan de Cindy ne sont pas terminées et la mise à jour n’a pas commencé. Vous pouvez continuer à utiliser la version actuelle ; réessayez plus tard",
    "host_restart_required": "Impossible de confirmer que le service en arrière-plan de Cindy s’est arrêté correctement. La mise à jour a été interrompue et les fichiers de l’application n’ont pas changé. Redémarrez l’ordinateur, ouvrez Cindy, puis recherchez les mises à jour",
    "updater_busy": "Une autre mise à jour est déjà en cours. Fermez cette fenêtre et recherchez à nouveau les mises à jour",
    "in_progress": "Une nouvelle tentative de mise à jour est déjà en cours",
    "unavailable": "Cette mise à jour ne peut pas être retentée après cet échec",
    "archive_unavailable": "Le fichier de mise à jour est manquant ou illisible. Recherchez à nouveau les mises à jour",
    "spawn_failed": "Impossible de redémarrer le programme de mise à jour. Fermez cette fenêtre et recherchez à nouveau les mises à jour"
  },
  "de": {
    "retry": "Wiederholen",
    "processes_running": "Schließe Cindy und alle Prozesse, die aus dem Installationsordner ausgeführt werden, und versuche es erneut",
    "host_not_stopped": "Einige Hintergrundvorgänge von Cindy sind noch nicht abgeschlossen, das Update wurde nicht gestartet. Du kannst die aktuelle Version weiter nutzen; versuche es später erneut",
    "host_restart_required": "Es konnte nicht bestätigt werden, dass der Cindy-Hintergrunddienst sicher beendet wurde. Das Update wurde nicht fortgesetzt, die Anwendungsdateien sind unverändert. Starte den Computer neu, öffne Cindy und suche nach Updates",
    "updater_busy": "Ein anderes Update läuft bereits. Schließe dieses Fenster und suche erneut nach Updates",
    "in_progress": "Ein erneuter Updateversuch läuft bereits",
    "unavailable": "Dieses fehlgeschlagene Update kann nicht erneut versucht werden",
    "archive_unavailable": "Die Updatedatei fehlt oder ist nicht lesbar. Suche bitte erneut nach Updates",
    "spawn_failed": "Das Updateprogramm konnte nicht neu gestartet werden. Schließe dieses Fenster und suche erneut nach Updates"
  },
  "pt-PT": {
    "retry": "Repetir",
    "processes_running": "Feche o Cindy e quaisquer processos em execução a partir da respetiva pasta de instalação e tente novamente",
    "host_not_stopped": "O Cindy ainda tem operações em segundo plano por terminar e a atualização não começou. Pode continuar a utilizar a versão atual; tente novamente mais tarde",
    "host_restart_required": "Não foi possível confirmar que o serviço em segundo plano do Cindy parou em segurança. A atualização não continuou e os ficheiros da aplicação não foram alterados. Reinicie o computador, abra o Cindy e procure atualizações",
    "updater_busy": "Já está outra atualização em curso. Feche esta janela e volte a procurar atualizações",
    "in_progress": "Já está em curso uma nova tentativa de atualização",
    "unavailable": "Não é possível repetir esta atualização após a falha",
    "archive_unavailable": "O ficheiro de atualização está em falta ou não pode ser lido. Volte a procurar atualizações",
    "spawn_failed": "Não foi possível reiniciar o atualizador. Feche esta janela e volte a procurar atualizações"
  },
  "pt-BR": {
    "retry": "Tentar novamente",
    "processes_running": "Feche o Cindy e todos os processos em execução na pasta de instalação e tente novamente",
    "host_not_stopped": "O Cindy ainda tem operações em segundo plano não concluídas e a atualização não começou. Você pode continuar usando a versão atual; tente novamente mais tarde",
    "host_restart_required": "Não foi possível confirmar que o serviço em segundo plano do Cindy parou com segurança. A atualização não continuou e os arquivos do aplicativo não foram alterados. Reinicie o computador, abra o Cindy e verifique se há atualizações",
    "updater_busy": "Outra atualização já está em andamento. Feche esta janela e verifique se há atualizações novamente",
    "in_progress": "Uma nova tentativa de atualização já está em andamento",
    "unavailable": "Não é possível tentar novamente após esta falha de atualização",
    "archive_unavailable": "O arquivo de atualização está ausente ou não pode ser lido. Verifique se há atualizações novamente",
    "spawn_failed": "Não foi possível reiniciar o atualizador. Feche esta janela e verifique se há atualizações novamente"
  },
  'zh-Hant-x-lzh': {
    retry: '再試',
    processes_running: '請先關閉 Cindy 及自安裝目錄執行之他程序，而後再試',
    host_not_stopped: 'Cindy 背景之事尚未畢，更新未始。今版可照常用之，請稍後再試',
    host_restart_required: '未能確知 Cindy 背景服務已安然而止，更新未續，應用檔案未改。請重啟電腦，再開 Cindy 檢查更新',
    updater_busy: '另有更新方行，請闔此視窗，再檢查更新',
    in_progress: '更新之重試已在進行',
    unavailable: '此番更新未成，不可重試',
    archive_unavailable: '更新檔案已不存或不可讀，請再檢查更新',
    spawn_failed: '未能啟動更新重試，請闔此視窗，再檢查更新',
  },
  'zh-Hans-x-lzh': {
    retry: '再试',
    processes_running: '请先关闭 Cindy 及自安装目录运行之他进程，而后再试',
    host_not_stopped: 'Cindy 后台之事尚未毕，更新未始。今版可照常用之，请稍后再试',
    host_restart_required: '未能确知 Cindy 后台服务已安然而止，更新未续，应用文件未改。请重启电脑，再开 Cindy 检查更新',
    updater_busy: '另有更新方行，请阖此窗口，再检查更新',
    in_progress: '更新之重试已在进行',
    unavailable: '此番更新未成，不可重试',
    archive_unavailable: '更新文件已不存或不可读，请再检查更新',
    spawn_failed: '未能启动更新重试，请阖此窗口，再检查更新',
  },
  en: {
    retry: 'Retry',
    processes_running:
      'Close Cindy and any processes running from its installation folder, then retry',
    host_not_stopped: 'Cindy still has background work that has not finished, so the update did not start. You can keep using the current version; try again later',
    host_restart_required: 'Could not confirm that the Cindy background service stopped safely. The update did not continue and no app files were changed. Restart your computer, then open Cindy and check for updates',
    updater_busy:
      'Another update is already running. Close this window and check for updates again',
    in_progress: 'An update retry is already in progress',
    unavailable: 'This update failure cannot be retried',
    archive_unavailable: 'The update file is missing or unreadable. Please check for updates again',
    spawn_failed: 'Could not restart the updater. Close this window and check for updates again',
  },  "id": {
    "retry": "Coba lagi",
    "processes_running": "Tutup Cindy dan semua proses yang berjalan dari folder instalasinya, lalu coba lagi",
    "host_not_stopped": "Masih ada operasi latar belakang Cindy yang belum selesai, jadi pembaruan belum dimulai. Anda tetap dapat memakai versi saat ini; coba lagi nanti",
    "host_restart_required": "Tidak dapat memastikan layanan latar belakang Cindy berhenti dengan aman. Pembaruan tidak dilanjutkan dan file aplikasi tidak berubah. Mulai ulang komputer, lalu buka Cindy dan periksa pembaruan",
    "updater_busy": "Pembaruan lain sedang berjalan. Tutup jendela ini dan periksa pembaruan lagi",
    "in_progress": "Percobaan ulang pembaruan sedang berlangsung",
    "unavailable": "Pembaruan yang gagal ini tidak dapat dicoba lagi",
    "archive_unavailable": "File pembaruan tidak ditemukan atau tidak dapat dibaca. Silakan periksa pembaruan lagi",
    "spawn_failed": "Tidak dapat memulai ulang program pembaruan. Tutup jendela ini dan periksa pembaruan lagi",
  },

  ja: {
    retry: '再試行',
    processes_running:
      'Cindy とインストール先から実行中の他のプロセスを終了してから、再試行してください',
    host_not_stopped: 'Cindy のバックグラウンド処理がまだ終わっていないため、更新は開始されていません。現在のバージョンはそのまま使えます。しばらくしてから再試行してください',
    host_restart_required: 'Cindy のバックグラウンドサービスが安全に停止したことを確認できませんでした。更新は中止され、アプリのファイルは変更されていません。パソコンを再起動してから Cindy を開き、更新を確認してください',
    updater_busy:
      '別の更新が進行中です。このウィンドウを閉じて、更新を再度確認してください',
    in_progress: '更新の再試行はすでに進行中です',
    unavailable: 'この更新エラーは再試行できません',
    archive_unavailable: '更新ファイルが見つからないか、読み取れません。更新を再度確認してください',
    spawn_failed:
      '更新の再試行を開始できません。このウィンドウを閉じて、更新を再度確認してください',
  },
  ko: {
    retry: '다시 시도',
    processes_running:
      'Cindy 및 설치 폴더에서 실행 중인 다른 프로세스를 종료한 후 다시 시도해 주세요',
    host_not_stopped: 'Cindy의 백그라운드 작업이 아직 끝나지 않아 업데이트를 시작하지 않았습니다. 현재 버전은 그대로 사용할 수 있습니다. 잠시 후 다시 시도해 주세요',
    host_restart_required: 'Cindy 백그라운드 서비스가 안전하게 중지되었는지 확인할 수 없습니다. 업데이트를 중단했으며 앱 파일은 변경되지 않았습니다. 컴퓨터를 다시 시작한 다음 Cindy를 열고 업데이트를 확인해 주세요',
    updater_busy:
      '다른 업데이트가 이미 진행 중입니다. 이 창을 닫고 업데이트를 다시 확인해 주세요',
    in_progress: '업데이트 재시도가 이미 진행 중입니다',
    unavailable: '이 업데이트 오류는 다시 시도할 수 없습니다',
    archive_unavailable: '업데이트 파일이 없거나 읽을 수 없습니다. 업데이트를 다시 확인해 주세요',
    spawn_failed:
      '업데이트 재시도를 시작할 수 없습니다. 이 창을 닫고 업데이트를 다시 확인해 주세요',
  },
};

globalThis.updaterLocale = function updaterLocale(language = 'en') {
  const locale = language.replace(/_/g, '-').toLowerCase();
  if (locale === 'zh-hant-x-lzh') return 'zh-Hant-x-lzh';
  if (locale === 'zh-hans-x-lzh') return 'zh-Hans-x-lzh';
  if (/^zh-(tw|hk|mo|hant)(-|$)/.test(locale)) return 'zh-TW';
  if (locale === 'zh' || locale.startsWith('zh-')) return 'zh-CN';
  if (locale.split('-')[0] === 'pt') {
    const parts = locale.split('-');
    const region = parts[/^[a-z]{4}$/.test(parts[1] || '') ? 2 : 1];
    return region === 'br' ? 'pt-BR' : 'pt-PT';
  }
  return Object.hasOwn(RETRY_COPY, locale.split('-')[0]) ? locale.split('-')[0] : 'en';
};

globalThis.retryCopy = function retryCopy(language = 'en') {
  return RETRY_COPY[globalThis.updaterLocale(language)];
};
