import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// Synthetic pixels only: no compositor connection, screenshot or input event.
test('native capture bounds buffers and scales padded rows without distortion', () => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-capture-test-'));
  const source = path.dirname(fileURLToPath(import.meta.url));
  function run(command, args) {
    const result = spawnSync(command, args, { encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    return result.stdout.trim();
  }
  try {
    run(process.execPath, [path.join(source, 'build.mjs'), output]);
    // Including the implementation exercises actual pixel/bounds code while
    // leaving its normal main (and all Wayland calls) unexecuted.
    const testSource = path.join(output, 'test.c');
    fs.writeFileSync(
      testSource,
      `
#define _GNU_SOURCE
#include ${JSON.stringify(path.join(source, 'jpeg.h'))}
#include ${JSON.stringify(path.join(source, 'encode.h'))}
// Count calls to the real codecs while the production request emits its response.
static unsigned jpeg_calls, png_calls;
#define jpeg_encode(...) (++jpeg_calls, jpeg_encode(__VA_ARGS__))
#define cindy_png_base64(...) (++png_calls, cindy_png_base64(__VA_ARGS__))
#define main capture_entry
#include ${JSON.stringify(path.join(source, 'main.c'))}
#undef main
#include ${JSON.stringify(path.join(source, 'cursor_shape.h'))}
#include <assert.h>
int main(void) {
  uint32_t invalid[][4] = {
    {WL_SHM_FORMAT_XRGB8888,0,10,40},
    {WL_SHM_FORMAT_XRGB8888,100,100,399},
    {WL_SHM_FORMAT_XRGB8888,8193,1,32772},
    {WL_SHM_FORMAT_XRGB8888,8192,8192,32768},
    {WL_SHM_FORMAT_XRGB8888,100,100,UINT32_MAX},
    {WL_SHM_FORMAT_RGB565,100,100,400}
  };
  for (unsigned i=0;i<sizeof(invalid)/sizeof(invalid[0]);i++) {
    struct capture c={0};
    frame_buffer(&c,NULL,invalid[i][0],invalid[i][1],invalid[i][2],invalid[i][3]);
    assert(c.failed && !c.buffer && !c.pixels);
  }
  struct capture c={.width=2560,.height=1600,.stride=2560*4+32};
  c.pixels=calloc(c.height,c.stride); assert(c.pixels);
  for (uint32_t y=0;y<c.height;y++) for(uint32_t x=0;x<c.width;x++) {
    unsigned char *p=(unsigned char*)c.pixels+y*c.stride+x*4;
    p[0]=(unsigned char)(x*255/(c.width-1)); p[1]=(unsigned char)(y*255/(c.height-1)); p[2]=42;
  }
  int w,h,stride; const unsigned char *p=video_pixels(&c,&w,&h,&stride);
  assert(p && w==1920 && h==1200 && stride==7680);
  assert(p[0]==0 && p[1]==0 && p[2]==42);
  size_t last=(size_t)(h-1)*stride+(w-1)*4;
  assert(p[last]==255 && p[last+1]==255 && p[last+2]==42);
  assert(video_pixels(&c,&w,&h,&stride)==p);
  c.width=100;c.height=50;c.stride=432;
  assert(video_pixels(&c,&w,&h,&stride)==c.pixels && w==100 && h==50 && stride==432);
  free(c.pixels);free(c.scaled);
  // A non-square, padded raster detects swapped axes, wrong rotation order and
  // reading padding as pixels. Expectations are in displayed row-major order.
  const unsigned char expected[8][6] = {
    {1,2,3,4,5,6}, {4,1,5,2,6,3}, {6,5,4,3,2,1}, {3,6,2,5,1,4},
    {3,2,1,6,5,4}, {1,4,2,5,3,6}, {4,5,6,1,2,3}, {6,3,5,2,4,1}
  };
  for(int invert=0;invert<2;invert++) for(int transform=0;transform<8;transform++) {
    struct capture r={.width=3,.height=2,.stride=16,.transform=transform,
      .flags=invert ? ZWLR_SCREENCOPY_FRAME_V1_FLAGS_Y_INVERT : 0};
    unsigned char raster[32]={0}; r.pixels=raster;
    for(int y=0;y<2;y++) for(int x=0;x<3;x++)
      raster[(invert ? 1-y : y)*16+x*4]=(unsigned char)(y*3+x+1);
    p=oriented_pixels(&r,&w,&h,&stride);
    assert(p && w==(transform%2 ? 2 : 3) && h==(transform%2 ? 3 : 2));
    for(int y=0;y<h;y++) for(int x=0;x<w;x++) {
      // The zero-copy path deliberately leaves normal Y_INVERT to TurboJPEG.
      int py=transform==0 && invert ? h-1-y : y;
      assert(p[py*stride+x*4]==expected[transform][y*w+x]);
    }
    assert(oriented_pixels(&r,&w,&h,&stride)==p);
    free(r.oriented);
  }
  // Hyprland's cursor position is logical even when video is physical pixels.
  cc.png="AA==";cc.visible=1;cc.allocated_width=32;cc.allocated_height=32;
  cc.scale=1;cc.x=1280;cc.y=800;cursor_json(2560,1600);puts("");
  cc.scale=1.6;cc.x=800;cc.y=500;cursor_json(2560,1600);puts("");
  cc.x=-20;cc.y=2000;cursor_json(2560,1600);puts("");
  // Native integration. A second frame with only padding/cursor movement used
  // to run both codecs again. Reusing an old layout can also produce a stale JPEG.
  uint32_t pointer[2]={0xff0080ff,0};
  cc.png=NULL;cc.pixels=pointer;cc.size=sizeof(pointer);
  cc.allocated_width=2;cc.allocated_height=1;cc.scale=1;
  cursor_update_image();assert(png_calls==1 && cc.png && cc.has_image);
  struct capture video={.width=8,.height=2,.stride=36,.overlay=1,.cursor_free=1,
                        .quality=95,.format=WL_SHM_FORMAT_XRGB8888};
  unsigned char screen[72]={0};
  video.pixels=screen;
  assert(!send_jpeg(&video) && jpeg_calls==1);
  screen[32]=255; // producer-owned padding at the end of the first row
  cc.x=4;cc.y=1;cc.pending_hot_x=1;cursor_update_image();
  assert(!send_jpeg(&video) && jpeg_calls==1 && png_calls==1);
  screen[36]=255;pointer[0]=0xffff0000;cursor_update_image();
  assert(!send_jpeg(&video) && jpeg_calls==2 && png_calls==2);
  video.flags=ZWLR_SCREENCOPY_FRAME_V1_FLAGS_Y_INVERT;
  assert(!send_jpeg(&video) && jpeg_calls==3);
  video.transform=WL_OUTPUT_TRANSFORM_90;
  assert(!send_jpeg(&video) && jpeg_calls==4);
  video.format=WL_SHM_FORMAT_XBGR8888;
  assert(!send_jpeg(&video) && jpeg_calls==5);
  video.quality=45;
  assert(!send_jpeg(&video) && jpeg_calls==6);
  video.width=4;video.height=4;video.stride=16;
  assert(!send_jpeg(&video) && jpeg_calls==7);
  video.output_name++;
  assert(!send_jpeg(&video) && jpeg_calls==8);
  video.pixels=NULL;release_buffer(&video);free(video.oriented);
  cc.pixels=NULL;cursor_destroy();
  // Both CSS and legacy cursor-font names map to the viewer's keywords.
  const char *shapes[][2]={{"left_ptr","default"},{"xterm","text"},{"text","text"},
    {"hand2","pointer"},{"sb_h_double_arrow","ew-resize"},{"bottom_right_corner","nwse-resize"},
    {"fd_double_arrow","nesw-resize"},{"fleur","move"},{"watch","wait"},
    {"left_ptr_watch","progress"},{"dnd-no-drop","not-allowed"},{"question_arrow","help"}};
  for(unsigned i=0;i<sizeof(shapes)/sizeof(shapes[0]);i++)
    assert(!strcmp(cursor_shape_for_name(shapes[i][0]),shapes[i][1]));
  assert(!cursor_shape_for_name(NULL) && !cursor_shape_for_name("") &&
         !cursor_shape_for_name("e29285e634086352946a0e7090d73106"));
  // Every JPEG backend honors bottom-up rows and byte order.
  unsigned char raster[2*2*4]={10,20,200,0, 10,20,200,0, 200,20,10,0, 200,20,10,0};
  unsigned char *jpeg=NULL; unsigned long length=0;
  assert(!jpeg_encode(raster,2,8,2,1,1,90,&jpeg,&length) && length>4 && jpeg[0]==0xff && jpeg[1]==0xd8);
  jpeg_release(jpeg);
  assert(jpeg_encode(raster,2,4,2,1,0,90,&jpeg,&length) && !jpeg);
  jpeg_close();
  return 0;
}
`,
    );
    const flags = run('pkg-config', ['--cflags', '--libs', 'wayland-client', 'libpng']).split(
      /\s+/,
    );
    // Compile the optional X11 backend under the sanitizers too, as build.mjs does.
    const x11 = spawnSync('pkg-config', ['--cflags', '--libs', 'x11', 'xfixes', 'xext'], {
      encoding: 'utf8',
    });
    const x11Defines = x11.status === 0 ? ['-DCINDY_X11', '-DCINDY_XSHM'] : [];
    const x11Flags = x11.status === 0 ? x11.stdout.trim().split(/\s+/).filter(Boolean) : [];
    run('cc', [
      '-std=c11',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-O2',
      '-fsanitize=address,undefined',
      ...x11Defines,
      testSource,
      ...[
        'wlr-screencopy-unstable-v1',
        'ext-image-copy-capture-v1',
        'ext-image-capture-source-v1',
        'ext-foreign-toplevel-list-v1',
      ].map((name) => path.join(output, name + '.c')),
      '-I',
      output,
      ...flags,
      ...x11Flags,
      '-lm',
      '-ldl',
      '-o',
      path.join(output, 'test'),
    ]);
    const responses = run(path.join(output, 'test'), [])
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      responses.slice(0, 3).map(({ x, y }) => [x, y]),
      [
        [0.5, 0.5],
        [0.5, 0.5],
        [0, 1],
      ],
    );
    const [first, moved, changed] = responses.slice(3);
    assert.equal(moved.jpeg, first.jpeg);
    assert.equal(moved.cursor.png, first.cursor.png);
    assert.deepEqual([moved.cursor.x, moved.cursor.y, moved.cursor.hotX], [0.5, 0.5, 1]);
    assert.notEqual(changed.jpeg, moved.jpeg);
    assert.notEqual(changed.cursor.png, moved.cursor.png);
    // The optional GNOME helper is built only on hosts with PipeWire headers.
    if (fs.existsSync(path.join(output, 'cindy-linux-gnome-capture'))) {
      const flags = run('pkg-config', [
        '--cflags',
        '--libs',
        'gio-2.0',
        'libpipewire-0.3',
        'xcursor',
        'libpng',
      ]).split(/\s+/);
      const binary = path.join(output, 'gnome-buffer-test');
      run('cc', [
        '-std=gnu11',
        '-fsanitize=address,undefined',
        path.join(source, 'gnome-buffer-test.c'),
        ...flags,
        '-lm',
        '-ldl',
        '-o',
        binary,
      ]);
      const [initial, padded, repaired, moved] = run(binary, []).split('\n').map(JSON.parse);
      assert.equal(initial.jpeg, padded.jpeg);
      assert.notEqual(initial.jpeg, repaired.jpeg);
      assert.equal(moved.jpeg, repaired.jpeg);
      assert.equal(repaired.cursor?.visible ?? false, false);
      assert.deepEqual(moved.cursor, { ...initial.cursor, visible: true, x: 0, y: 1 });
    }
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
  }
});
