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
  struct cursor_fixture {
    struct spa_meta_cursor meta;
    struct spa_meta_bitmap bitmap;
    uint8_t rgba[4];
  } cursor = {
      .meta = {.id = 1, .bitmap_offset = offsetof(struct cursor_fixture, bitmap)},
      .bitmap = {.format = SPA_VIDEO_FORMAT_RGBA, .size = {1, 1}, .stride = 4,
                 .offset = offsetof(struct cursor_fixture, rgba) -
                           offsetof(struct cursor_fixture, bitmap)},
      .rgba = {255, 255, 255, 255}};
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
  cursor.meta.bitmap_offset = 0;
  cursor.meta.position.x = 1;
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
  buffer.n_metas = 1;
  buffer.metas = &metas[1];
  read_frame(&buffer);
  assert(g.frame && g.frame_serial != serial && !send_frame());
  buffer.n_metas = 2;
  buffer.metas = metas;
  chunk.size = 0;
  cursor.meta.position.x = 0;
  cursor.meta.position.y = 1;
  read_frame(&buffer);
  assert(g.frame && !send_frame());
  chunk.size = 9; /* incomplete second row */
  read_frame(&buffer);
  assert(!g.frame && !g.line);

  g.overlay = 0;
  g.serial = "1";
  g.bgrx = 1;
  chunk.size = sizeof(pixels);
  memset(pixels, 0, sizeof(pixels));
  cursor.meta.bitmap_offset = offsetof(struct cursor_fixture, bitmap);
  cursor.meta.position.x = cursor.meta.position.y = 1;
  memcpy(cursor.rgba, (uint8_t[]){128, 0, 0, 128}, 4);
  read_frame(&buffer);
  assert(g.frame && !send_frame());
  char *first = strdup(g.line);
  assert(first && !g.frame[12] && !g.frame[14]);
  draw_cursor(0);
  assert(!g.frame[12] && g.frame[14] == 128 && !g.frame[2]);
  draw_cursor(1);
  assert(!g.frame[14]);
  serial = g.frame_serial;
  chunk.flags = SPA_CHUNK_FLAG_CORRUPTED;
  cursor.meta.bitmap_offset = 0;
  cursor.meta.position.x = 5;
  read_frame(&buffer);
  assert(g.frame_serial == serial && !send_frame() && strcmp(first, g.line));
  free(first);
  first = strdup(g.line);
  cursor.meta.position.x = 1;
  read_frame(&buffer);
  assert(!send_frame() && strcmp(first, g.line));
  cursor.meta.id = 0;
  read_frame(&buffer);
  assert(!send_frame() && !strcmp(first, g.line));
  free(first);

  discard_frame();
  free(g.cursor_png);
  free(g.cursor_pixels);
  jpeg_close();
  return 0;
}
