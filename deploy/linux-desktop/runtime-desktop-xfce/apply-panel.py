"""Seed the cloud host's Xfce panel once per home, before the panel first starts.

Bottom, full width and locked, as on the cloud host: the applications menu; launchers for
Cindy, Chrome, the file manager and the terminal; window buttons; the status tray and the
clock. On its first start the panel copies the launchers' desktop entries to
~/.config/xfce4/panel/. Panel settings the home already had are moved to
~/.config/cindy-desktop/ first.

On every start, unless the user has chosen otherwise, the application finder that the menu's
Run Program entry opens exits with its window instead of staying in the background.
"""
import pathlib
import shutil
import xml.etree.ElementTree as ET

LAUNCHERS = ['com.cindy.cloud-cindy.desktop', 'com.cindy.cloud-chrome.desktop',
             'xfce4-file-manager.desktop', 'com.cindy.cloud-terminal.desktop']
PANEL = '''<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfce4-panel" version="1.0">
  <property name="configver" type="int" value="2"/>
  <property name="panels" type="array">
    <value type="int" value="1"/>
    <property name="dark-mode" type="bool" value="true"/>
    <property name="panel-1" type="empty">
      <property name="position" type="string" value="p=10;x=0;y=0"/>
      <property name="position-locked" type="bool" value="true"/>
      <property name="length" type="uint" value="100"/>
      <property name="size" type="uint" value="50"/>
      <property name="icon-size" type="uint" value="26"/>
      <property name="background-style" type="uint" value="1"/>
      <property name="background-rgba" type="array">
        <value type="double" value="0.071"/>
        <value type="double" value="0.094"/>
        <value type="double" value="0.149"/>
        <value type="double" value="1.0"/>
      </property>
      <property name="plugin-ids" type="array">
{ids}
      </property>
    </property>
  </property>
  <property name="plugins" type="empty">
    <property name="plugin-1" type="string" value="applicationsmenu">
      <property name="show-button-title" type="bool" value="false"/>
    </property>
{launchers}
    <property name="plugin-6" type="string" value="tasklist">
      <property name="grouping" type="uint" value="1"/>
    </property>
    <property name="plugin-7" type="string" value="separator">
      <property name="expand" type="bool" value="true"/>
      <property name="style" type="uint" value="0"/>
    </property>
    <property name="plugin-8" type="string" value="systray"/>
    <property name="plugin-9" type="string" value="clock"/>
  </property>
</channel>
'''
LAUNCHER = '''    <property name="plugin-{id}" type="string" value="launcher">
      <property name="items" type="array">
        <value type="string" value="{path}"/>
      </property>
    </property>'''


def panel(applications):
    ids = '\n'.join(f'        <value type="int" value="{plugin}"/>' for plugin in range(1, 10))
    launchers = '\n'.join(LAUNCHER.format(id=plugin, path=applications / name)
                          for plugin, name in enumerate(LAUNCHERS, start=2))
    return PANEL.format(ids=ids, launchers=launchers)


def quiet_appfinder(home):
    """Set xfce4-appfinder's /enable-service to false when the user has not set it."""
    channel = home / '.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-appfinder.xml'
    if channel.exists():
        root = ET.parse(channel).getroot()
        if any(node.get('name') == 'enable-service' for node in root.findall('property')):
            return
    else:
        root = ET.Element('channel', {'name': 'xfce4-appfinder', 'version': '1.0'})
    ET.SubElement(root, 'property', {'name': 'enable-service', 'type': 'bool', 'value': 'false'})
    channel.parent.mkdir(parents=True, exist_ok=True)
    temporary = channel.with_suffix('.tmp')
    ET.ElementTree(root).write(temporary, encoding='UTF-8', xml_declaration=True)
    temporary.chmod(0o600)
    temporary.replace(channel)


def seed(home, applications):
    config = home / '.config'
    marker = config / 'cindy-desktop/panel-cloud-host-v1'
    if marker.exists():
        return
    for name in LAUNCHERS:
        if not (applications / name).is_file():
            raise RuntimeError('PANEL_LAUNCHER_MISSING:' + name)
    channel = config / 'xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml'
    backup = config / 'cindy-desktop/panel-cloud-host-v1-before'
    for old in (channel, config / 'xfce4/panel'):
        # A rerun after an interruption keeps the first copy.
        if old.exists() and not (backup / old.name).exists():
            backup.mkdir(parents=True, exist_ok=True)
            shutil.move(str(old), str(backup / old.name))
    channel.parent.mkdir(parents=True, exist_ok=True)
    temporary = channel.with_suffix('.tmp')
    temporary.write_text(panel(applications))
    temporary.chmod(0o600)
    temporary.replace(channel)
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.write_text('Cloud host panel: menu, launchers, window buttons, tray and clock\n')
    marker.chmod(0o600)


if __name__ == '__main__':
    seed(pathlib.Path.home(), pathlib.Path('/usr/share/applications'))
    quiet_appfinder(pathlib.Path.home())
