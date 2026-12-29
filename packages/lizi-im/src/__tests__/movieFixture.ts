function box(type: string, ...payload: Buffer[]) {
  const value = Buffer.concat([Buffer.alloc(8), ...payload]);
  value.writeUInt32BE(value.length);
  value.write(type, 4);
  return value;
}

export function movieFixture(padding = 0) {
  const clock = Buffer.alloc(20);
  clock.writeUInt32BE(1000, 12);
  clock.writeUInt32BE(51750, 16);
  function video(width: number, height: number, enabled: boolean) {
    const header = Buffer.alloc(84);
    header[3] = Number(enabled);
    header.writeInt32BE(65536, 44);
    header.writeInt32BE(-65536, 52);
    header.writeInt32BE(1 << 30, 72);
    header.writeUInt32BE(width * 65536, 76);
    header.writeUInt32BE(height * 65536, 80);
    return box('trak', box('tkhd', header), box('mdia', box('hdlr', Buffer.alloc(8), Buffer.from('vide'))));
  }
  return Buffer.concat([box('ftyp', Buffer.from('isom')), box('mdat', Buffer.alloc(padding)),
    box('moov', box('mvhd', clock), video(90, 160, false), video(256, 144, true))]);
}
