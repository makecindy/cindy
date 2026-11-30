"""The session runs run-user-autostart.py once it is ready. These tests run the same file
against a temporary home, with a stand-in `gio` that records what it was asked to launch."""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
RUNNER = HERE / 'run-user-autostart.py'

FAKE_GIO = """#!/bin/sh
[ "$1" = launch ] || exit 2
case "$(basename "$2")" in fails.desktop) exit 1 ;; esac
basename "$2" >> "$GIO_LOG"
"""


class RunUserAutostartTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        self.home = self.root / 'home'
        self.autostart = self.home / '.config/autostart'
        self.autostart.mkdir(parents=True)
        bin_dir = self.root / 'bin'
        bin_dir.mkdir()
        gio = bin_dir / 'gio'
        gio.write_text(FAKE_GIO)
        gio.chmod(0o755)
        self.tool = bin_dir / 'present-tool'
        self.tool.write_text('#!/bin/sh\n')
        self.tool.chmod(0o755)
        self.log = self.root / 'launched'
        self.env = {'HOME': str(self.home), 'PATH': f'{bin_dir}:/usr/bin:/bin', 'GIO_LOG': str(self.log)}

    def entry(self, name, body, directory=None):
        (directory or self.autostart).joinpath(name).write_text(body)

    def run_session(self, **env):
        result = subprocess.run([sys.executable, '-I', str(RUNNER)], capture_output=True, text=True,
                                env={**self.env, **env}, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        launched = self.log.read_text().split() if self.log.exists() else []
        return sorted(launched), result.stderr

    def test_starts_only_entries_the_spec_allows_on_xfce(self):
        app = '[Desktop Entry]\nType=Application\nName=App\nExec=app %U\n'
        self.entry('plain.desktop', app)
        self.entry('untyped.desktop', '[Desktop Entry]\nName=Untyped\nExec=untyped\n')
        self.entry('xfce-only.desktop', app + 'OnlyShowIn=XFCE;\n')
        self.entry('try-exec.desktop', app + f'TryExec={self.tool}\n')
        self.entry('try-exec-path.desktop', app + 'TryExec=present-tool\n')
        self.entry('hidden.desktop', app + 'Hidden=true\n')
        self.entry('disabled.desktop', app + 'X-GNOME-Autostart-enabled=false\n')
        self.entry('gnome-only.desktop', app + 'OnlyShowIn=GNOME;KDE;\n')
        self.entry('not-xfce.desktop', app + 'NotShowIn=LXQt;XFCE;\n')
        self.entry('missing-tool.desktop', app + 'TryExec=/nonexistent/tool\n')
        self.entry('link.desktop', '[Desktop Entry]\nType=Link\nURL=https://example.invalid/\n')
        self.entry('no-exec.desktop', '[Desktop Entry]\nType=Application\nName=Nothing\n')
        self.entry('broken.desktop', '[Desktop Entry]\nnot a key value line\n')
        self.entry('no-section.desktop', 'Exec=app\n')
        self.entry('notes.txt', app)
        launched, log = self.run_session()
        self.assertEqual(launched, ['plain.desktop', 'try-exec-path.desktop', 'try-exec.desktop',
                                    'untyped.desktop', 'xfce-only.desktop'])
        for name in ['hidden', 'disabled', 'gnome-only', 'not-xfce', 'missing-tool', 'link', 'no-exec', 'broken']:
            self.assertIn(f'skipped {name}.desktop', log)

    def test_skips_cindy_own_login_item_because_the_session_starts_cindy(self):
        self.entry('cindy.desktop', '[Desktop Entry]\nType=Application\nName=Cindy\nExec=cindy\n'
                                    'X-GNOME-Autostart-enabled=true\nX-Cindy-Login-Item=true\n')
        self.entry('helper.desktop', '[Desktop Entry]\nType=Application\nName=Helper\nExec=helper\n')
        launched, log = self.run_session()
        self.assertEqual(launched, ['helper.desktop'])
        self.assertIn('skipped cindy.desktop: Cindy is started by the session', log)

    def test_one_failing_entry_does_not_stop_the_others(self):
        app = '[Desktop Entry]\nType=Application\nExec=app\n'
        self.entry('fails.desktop', app)
        self.entry('works.desktop', app)
        launched, log = self.run_session()
        self.assertEqual(launched, ['works.desktop'])
        self.assertIn('fails.desktop did not start', log)

    def test_reads_an_absolute_xdg_config_home_and_ignores_a_relative_one(self):
        other = self.root / 'config/autostart'
        other.mkdir(parents=True)
        self.entry('elsewhere.desktop', '[Desktop Entry]\nType=Application\nExec=app\n', other)
        self.entry('home.desktop', '[Desktop Entry]\nType=Application\nExec=app\n')
        self.assertEqual(self.run_session(XDG_CONFIG_HOME=str(self.root / 'config'))[0], ['elsewhere.desktop'])
        self.log.unlink()
        self.assertEqual(self.run_session(XDG_CONFIG_HOME='relative/config')[0], ['home.desktop'])

    def test_a_home_without_autostart_entries_starts_nothing(self):
        shutil.rmtree(self.autostart)
        self.assertEqual(self.run_session(), ([], ''))


if __name__ == '__main__':
    unittest.main()
