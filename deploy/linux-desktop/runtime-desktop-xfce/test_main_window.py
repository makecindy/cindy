"""main-window.py finds Cindy's main window in the window manager's client list, shows it for
the panel and maximizes it once per home. These tests drive it with a stand-in display."""
import importlib.util
import shutil
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('main_window', HERE / 'main-window.py')
main_window = importlib.util.module_from_spec(spec)
spec.loader.exec_module(main_window)

NORMAL = {'_NET_WM_WINDOW_TYPE_NORMAL'}
MAXIMIZED = {'_NET_WM_STATE_MAXIMIZED_VERT', '_NET_WM_STATE_MAXIMIZED_HORZ'}


class FakeDisplay:
    """Rows as Display.windows() returns them; a window manager that honours requests unless told not to."""

    def __init__(self, rows, honour=True):
        self.rows, self.honour, self.sent = rows, honour, []
        self.current = {row[0]: set(row[4]) for row in rows}

    def windows(self):
        return [(window, classes, types, transient, set(self.current[window]))
                for window, classes, types, transient, _ in self.rows]

    def states(self, window):
        return set(self.current[window])

    def atom(self, name):
        return name

    def message(self, window, kind, *data):
        self.sent.append((window, kind) + data)
        if self.honour and kind == '_NET_WM_STATE' and data[0] == 1:
            self.current[window] |= {data[1], data[2]}


def cindy(window, states=(), types=NORMAL, transient=False):
    return (window, ['cindy', 'cindy'], set(types), transient, set(states))


class MainWindowTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        self.marker = self.root / 'home/.config/cindy-desktop/cindy-maximized-v1'

    def maximize(self, display, wait=300):
        main_window.maximize_once(display, self.marker, wait=wait, settle=0,
                                  sleep=lambda seconds: None, clock=iter(range(1000)).__next__)

    def test_the_first_normal_cindy_window_is_the_main_window(self):
        rows = [(1, ['plank', 'Plank'], {'_NET_WM_WINDOW_TYPE_DOCK'}, False, set()),
                (2, ['xfdesktop', 'Xfdesktop'], {'_NET_WM_WINDOW_TYPE_DESKTOP'}, False, set()),
                cindy(3, transient=True),
                cindy(4, states={'_NET_WM_STATE_SKIP_TASKBAR'}),
                cindy(5, types={'_NET_WM_WINDOW_TYPE_DIALOG'}),
                (6, ['Cindy', 'Cindy'], set(), False, set()),
                cindy(7)]
        self.assertEqual(main_window.choose(rows), 6)
        self.assertIsNone(main_window.choose(rows[:5]))

    def test_activate_asks_the_window_manager_to_show_the_main_window(self):
        display = FakeDisplay([cindy(9, states={'_NET_WM_STATE_HIDDEN'})])
        main_window.activate(display)
        self.assertEqual(display.sent, [(9, '_NET_ACTIVE_WINDOW', 2, 0, 0)])
        empty = FakeDisplay([])
        main_window.activate(empty)
        self.assertEqual(empty.sent, [])

    def test_maximizes_once_and_remembers(self):
        display = FakeDisplay([cindy(9)])
        self.maximize(display)
        self.assertEqual(display.sent, [(9, '_NET_WM_STATE', 1, '_NET_WM_STATE_MAXIMIZED_VERT',
                                         '_NET_WM_STATE_MAXIMIZED_HORZ', 2, 0)])
        self.assertTrue(self.marker.is_file())
        later = FakeDisplay([cindy(9)])
        self.maximize(later)
        self.assertEqual(later.sent, [])

    def test_a_window_cindy_restored_maximized_is_left_alone(self):
        display = FakeDisplay([cindy(9, states=MAXIMIZED)])
        self.maximize(display)
        self.assertEqual(display.sent, [])
        self.assertTrue(self.marker.is_file())

    def test_no_window_or_no_effect_leaves_the_next_start_to_try(self):
        self.maximize(FakeDisplay([]), wait=5)
        self.assertFalse(self.marker.exists())
        stubborn = FakeDisplay([cindy(9)], honour=False)
        self.maximize(stubborn)
        self.assertEqual(len(stubborn.sent), 5)
        self.assertFalse(self.marker.exists())


if __name__ == '__main__':
    unittest.main()
