import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const DEMAND_SENTENCES: Readonly<Record<string, string>> = {
  'de': 'Während Aufgaben auf diesem Computer laufen oder bald beginnen, bleibt der Bildschirm an. Ohne Aufgaben kann er sich trotzdem ausschalten oder gesperrt werden.',
  'en': 'The screen stays on while tasks on this computer are running or about to start. Without tasks, it may still turn off or lock.',
  'es': 'La pantalla se mantiene encendida mientras hay tareas de este equipo en ejecución o a punto de empezar. Sin tareas, aún puede apagarse o bloquearse.',
  'fr': 'L’écran reste allumé quand des tâches de cet ordinateur sont en cours ou sur le point de démarrer. Sans tâche, il peut encore s’éteindre ou se verrouiller.',
  'id': 'Layar tetap menyala saat tugas di komputer ini berjalan atau akan segera dimulai. Tanpa tugas, layar masih bisa mati atau terkunci.',
  'ja': 'このパソコンのタスクの実行中や開始直前は、画面をオンに保ちます。タスクがないときは、画面がオフになったりロックされたりすることがあります。',
  'ko': '이 컴퓨터의 작업이 실행 중이거나 곧 시작될 때는 화면을 켜진 상태로 유지합니다. 작업이 없으면 화면이 꺼지거나 잠길 수 있습니다.',
  'pt-BR': 'A tela permanece ligada enquanto tarefas deste computador estão em execução ou prestes a começar. Sem tarefas, ela ainda pode desligar ou bloquear.',
  'pt-PT': 'O ecrã permanece ligado enquanto há tarefas deste computador em execução ou prestes a começar. Sem tarefas, ainda pode desligar-se ou bloquear.',
  'zh-CN': '本机任务运行或即将开始时保持屏幕常亮。没有任务时，屏幕仍可能熄灭或锁定。',
  'zh-Hans-x-lzh': '本机差事方行或将始，则屏常明。无差事时，屏犹或熄或锁。',
  'zh-Hant-x-lzh': '本機差事方行或將始，則屏常明。無差事時，屏猶或熄或鎖。',
  'zh-TW': '本機任務執行中或即將開始時保持螢幕常亮。沒有任務時，螢幕仍可能熄滅或鎖定。',
};

describe('away privacy screen hint copy', () => {
  it.each(Object.entries(DEMAND_SENTENCES))('%s says the screen is only kept on for tasks', (locale, sentences) => {
    const common = JSON.parse(readFileSync(new URL(`../locales/${locale}/common.json`, import.meta.url), 'utf8'));
    const { hint, hintWindows } = common.settings.windowBehavior.awayGuard;
    expect(hint).toContain(sentences);
    expect(hintWindows).toContain(sentences);
  });
});
