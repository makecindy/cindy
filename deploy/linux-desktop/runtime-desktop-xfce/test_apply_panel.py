"""The session runs apply-panel.py before the panel first starts. These tests run its seed
against a temporary home and stand-in desktop entries."""
import importlib.util
import shutil
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('apply_panel', HERE / 'apply-panel.py')
panel = importlib.util.module_from_spec(spec)
spec.loader.exec_module(panel)


class ApplyPanelTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        self.home = self.root / 'home'
        self.applications = self.root / 'applications'
        self.applications.mkdir()
        for name in panel.LAUNCHERS:
            (self.applications / name).write_text('[Desktop Entry]\n')
        self.config = self.home / '.config'
        self.channel = self.config / 'xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml'
        self.marker = self.config / 'cindy-desktop/panel-cloud-host-v1'

    def test_seeds_the_cloud_host_layout(self):
        panel.seed(self.home, self.applications)
        root = ET.parse(self.channel).getroot()
        plugins = root.find("property[@name='plugins']")
        self.assertEqual([p.get('value') for p in plugins],
                         ['applicationsmenu', 'launcher', 'launcher', 'launcher', 'launcher',
                          'tasklist', 'separator', 'systray', 'clock'])
        items = [p.find("property[@name='items']/value").get('value')
                 for p in plugins if p.get('value') == 'launcher']
        self.assertEqual(items, [str(self.applications / name) for name in panel.LAUNCHERS])
        first = root.find("property[@name='panels']/property[@name='panel-1']")
        settings = {p.get('name'): p.get('value') for p in first}
        self.assertEqual(settings['position'], 'p=10;x=0;y=0')  # bottom edge
        self.assertEqual(settings['length'], '100')
        self.assertEqual(settings['position-locked'], 'true')
        ids = [v.get('value') for v in first.find("property[@name='plugin-ids']")]
        self.assertEqual(ids, [p.get('name').removeprefix('plugin-') for p in plugins])
        self.assertEqual(self.channel.stat().st_mode & 0o777, 0o600)
        self.assertTrue(self.marker.is_file())

    def test_moves_settings_the_home_had_aside(self):
        self.channel.parent.mkdir(parents=True)
        self.channel.write_text('<channel name="xfce4-panel" version="1.0"/>\n')
        launcher = self.config / 'xfce4/panel/launcher-2'
        launcher.mkdir(parents=True)
        (launcher / 'item.desktop').write_text('[Desktop Entry]\n')
        panel.seed(self.home, self.applications)
        backup = self.config / 'cindy-desktop/panel-cloud-host-v1-before'
        self.assertEqual((backup / 'xfce4-panel.xml').read_text(), '<channel name="xfce4-panel" version="1.0"/>\n')
        self.assertTrue((backup / 'panel/launcher-2/item.desktop').is_file())
        self.assertFalse((self.config / 'xfce4/panel').exists())
        self.assertIn('applicationsmenu', self.channel.read_text())

    def test_runs_once_per_home(self):
        panel.seed(self.home, self.applications)
        self.channel.write_text('changed later by the user\n')
        panel.seed(self.home, self.applications)
        self.assertEqual(self.channel.read_text(), 'changed later by the user\n')

    def test_a_missing_launcher_stops_before_anything_is_written(self):
        (self.applications / 'com.cindy.cloud-cindy.desktop').unlink()
        with self.assertRaisesRegex(RuntimeError, 'PANEL_LAUNCHER_MISSING:com.cindy.cloud-cindy.desktop'):
            panel.seed(self.home, self.applications)
        self.assertFalse(self.channel.exists())
        self.assertFalse(self.marker.exists())


    def test_application_finder_quits_with_its_window_unless_the_user_chose(self):
        finder = self.config / 'xfce4/xfconf/xfce-perchannel-xml/xfce4-appfinder.xml'
        def setting():
            root = ET.parse(finder).getroot()
            return [(p.get('name'), p.get('value')) for p in root.findall('property')]
        panel.quiet_appfinder(self.home)
        self.assertEqual(setting(), [('enable-service', 'false')])
        self.assertEqual(finder.stat().st_mode & 0o777, 0o600)
        # A home that used the finder keeps its other settings.
        finder.write_text('<channel name="xfce4-appfinder" version="1.0">'
                          '<property name="last" type="empty"/></channel>')
        panel.quiet_appfinder(self.home)
        self.assertEqual(setting(), [('last', None), ('enable-service', 'false')])
        # The user's own choice stays.
        finder.write_text('<channel name="xfce4-appfinder" version="1.0">'
                          '<property name="enable-service" type="bool" value="true"/></channel>')
        panel.quiet_appfinder(self.home)
        self.assertEqual(setting(), [('enable-service', 'true')])


if __name__ == '__main__':
    unittest.main()
