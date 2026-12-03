/* PipeWire integration fixture. A repeated complete buffer can differ only in
 * row padding, and Mutter uses an empty chunk for pointer-only updates. A
 * corrupted picture must disappear until the next complete one arrives. */
#define main gnome_capture_entry
#include "gnome.c"
#undef main
#include <assert.h>

int main(void) {
  uint32_t pixels[6] = {0xff, 0xffff, 0, 0, 0, 0};
  struct spa_chunk chunk = {.size = sizeof(pixels), .stride = 12};
  struct spa_data data = {.data = pixels, .maxsize = sizeof(pixels), .chunk = &chunk};
  struct spa_meta_cursor cursor = {.id = 1};
  struct spa_meta_header header = {0};
  struct spa_meta metas[] = {
      {.type = SPA_META_Cursor, .data = &cursor, .size = sizeof(cursor)},
      {.type = SPA_META_Header, .data = &header, .size = sizeof(header)}};
  struct spa_buffer buffer = {.n_datas = 1, .datas = &data,
                              .n_metas = 2, .metas = metas};
  g.width = g.height = 2;
  g.quality = 65;
  g.overlay = 1;

  read_frame(&buffer);
  assert(g.frame && !send_frame());
  unsigned long serial = g.frame_serial;
  pixels[2] = 42; /* row padding */
  read_frame(&buffer);
  assert(g.frame_serial == serial && !send_frame());

  chunk.size = 0;
  chunk.flags = SPA_CHUNK_FLAG_CORRUPTED;
  cursor.position.x = 1;
  read_frame(&buffer);
  assert(g.cursor_x == 1 && g.frame && g.frame_serial == serial);
  buffer.n_datas = 0;
  read_frame(&buffer);
  assert(g.frame && g.frame_serial == serial);

  header.flags = SPA_META_HEADER_FLAG_CORRUPTED;
  read_frame(&buffer);
  assert(!g.frame && !g.line);
  header.flags = 0;
  buffer.n_datas = 1;
  chunk.flags = 0;
  chunk.size = sizeof(pixels);
  pixels[0] ^= 255;
  read_frame(&buffer);
  assert(g.frame && g.frame_serial != serial && !send_frame());
  chunk.size = 9; /* incomplete second row */
  read_frame(&buffer);
  assert(!g.frame && !g.line);
  discard_frame();
  jpeg_close();
  return 0;
}
