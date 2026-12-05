"""Apply native Xfce window manager and desktop settings once per home. Preserve unrelated user settings."""
import pathlib,xml.etree.ElementTree as ET
home=pathlib.Path.home(); config=home/'.config'
# The marker keeps its name from when this also set up Plank: homes that have it already have
# these settings, and keep any change made to them since.
marker=config/'cindy-desktop/plank-matte-v1'
if marker.exists():raise SystemExit(0)
def update(channel,values):
 p=config/'xfce4/xfconf/xfce-perchannel-xml'/(channel+'.xml')
 p.parent.mkdir(parents=True,exist_ok=True)
 root=ET.parse(p).getroot() if p.exists() else ET.Element('channel',name=channel,version='1.0')
 for path,t,value in values:
  node=root
  for name in path.strip('/').split('/'):
   child=next((n for n in node if n.tag=='property' and n.get('name')==name),None)
   if child is None:child=ET.SubElement(node,'property',name=name,type='empty')
   node=child
  node.set('type',t);node.set('value',str(value))
 tmp=p.with_suffix('.tmp');ET.ElementTree(root).write(tmp,encoding='UTF-8',xml_declaration=True);tmp.chmod(0o600);tmp.replace(p)
update('xfwm4',[('general/theme','string','Arc'),('general/use_compositing','bool','true'),('general/show_dock_shadow','bool','false')])
values=[('desktop-icons/style','int','0'),('desktop-menu/show','bool','false'),('windowlist-menu/show','bool','false')]
for workspace in range(4):
 prefix=f'backdrop/screen0/monitorscreen/workspace{workspace}/'
 values += [(prefix+'last-image','string','/usr/share/backgrounds/xfce/xfce-blue.jpg'),(prefix+'image-style','int','5'),(prefix+'color-style','int','0')]
update('xfce4-desktop',values)
marker.parent.mkdir(parents=True,exist_ok=True);marker.write_text('Arc window manager and desktop settings; packaged resources\n');marker.chmod(0o600)
