import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('missing text and artwork textures never dereference null or shift label indices', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-privacy-textures-'));
  const root = path.dirname(fileURLToPath(import.meta.url));
  try {
    const main = fs.readFileSync(path.join(root, 'main.cpp'), 'utf8');
    const fragment = (start, end) => {
      const from = main.indexOf(start);
      const to = main.indexOf(end, from);
      assert.ok(from >= 0 && to > from, `Missing rendering fragment: ${start}`);
      return main.slice(from, to);
    };
    const artwork = fragment('static SP<ITexture> artwork(', 'static bool active()');
    const labels = fragment('  if (texts.empty()) {', '  bool dialog =');
    const draw = fragment('  auto text =', '\n  };') + '\n  };';
    assert.ok(artwork && labels && draw.includes('renderTexture'));
    const source = path.join(directory, 'test.cpp');
    fs.writeFileSync(
      source,
      `
#include <algorithm>
#include <cassert>
#include <memory>
#include <string>
#include <vector>
template<class T> using SP = std::shared_ptr<T>;
struct ITexture { struct { double x=100, y=20; } m_size; int m_imageDescription=0; };
struct CBox { double x,y,w,h; };
namespace NColorManagement { constexpr int DEFAULT_SRGB_IMAGE_DESCRIPTION=7; }
constexpr int CAIRO_STATUS_READ_ERROR=1, CAIRO_STATUS_SUCCESS=0;
int destroyed=0;
template<class F> void* cairo_image_surface_create_from_png_stream(F, void*) { return nullptr; }
int cairo_surface_status(void*) { return CAIRO_STATUS_SUCCESS; }
void cairo_surface_destroy(void*) { ++destroyed; }
struct Renderer {
  std::vector<CBox> boxes;
  bool failArtwork=true;
  SP<ITexture> createTexture(void*) { return failArtwork ? nullptr : std::make_shared<ITexture>(); }
  SP<ITexture> renderText(const std::string& label, int, int, bool, const char*, int) {
    return label=="missing" ? nullptr : std::make_shared<ITexture>();
  }
  struct Options { float a=1.F; };
  void renderTexture(SP<ITexture> texture, CBox box, Options) { assert(texture); boxes.push_back(box); }
} renderer;
auto* g_pHyprRenderer=&renderer;
int foreground() { return 0; }
${artwork}
void check(std::vector<std::string> labels) {
  std::vector<SP<ITexture>> texts;
  ${labels}
  assert(texts.size()==labels.size());
  double scale=2;
  const float alpha=.3F;
  auto* self=&renderer;
  ${draw}
  renderer.boxes.clear();
  text(99, 200, 30, true);
  assert(renderer.boxes.empty());
  for (size_t i=0;i<labels.size();++i) {
    const auto before=renderer.boxes.size();
    for (bool centered : {false,true}) {
      text(i,200,30,centered);
      if (!texts[i]) { assert(renderer.boxes.size()==before); continue; }
      assert(texts[i]->m_imageDescription==7);
      const auto box=renderer.boxes.back();
      assert(box.x==(centered?300:400) && box.y==60 && box.w==200 && box.h==40);
    }
  }
}
int main() {
  check({"missing","missing","missing","missing","missing","missing"});
  check({"missing","ok","ok","missing","ok","missing"});
  check({"ok","missing","missing","ok","missing","ok"});
  check({});
  assert(!artwork(nullptr,0) && destroyed==1);
  renderer.failArtwork=false;
  assert(artwork(nullptr,0)->m_imageDescription==7 && destroyed==2);
}
`,
    );
    const binary = path.join(directory, 'test');
    for (const [command, args] of [
      ['c++', ['-std=c++20', '-fsanitize=address,undefined', '-g', source, '-o', binary]],
      [binary, []],
    ]) {
      const result = spawnSync(command, args, { encoding: 'utf8', timeout: 60000 });
      assert.equal(result.status, 0, result.stderr || String(result.error));
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('physical triggers and held edges never reach the remote application or confirm themselves', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-privacy-gate-'));
  const root = path.dirname(fileURLToPath(import.meta.url));
  try {
    const source = path.join(directory, 'test.cpp');
    fs.writeFileSync(
      source,
      `
#include "gate.hpp"
#include <cassert>
int main() {
  PrivacyGate gate;
  assert(!gate.consume(true, 28, true, true));
  gate.phase=PrivacyGate::Active;
  assert(!gate.consume(false, 28, true, true)); // remote Enter is ordinary input
  assert(gate.phase==PrivacyGate::Active);
  assert(!gate.consume(true, 42, false, false)); // release held before activation
  assert(gate.consume(true, 28, true, true));
  assert(gate.phase==PrivacyGate::Pending && gate.held.contains(28));
  assert(gate.consume(false, 28, true, true));
  assert(!gate.consume(false, 30, false, false)); // drain old helper before dialog
  gate.phase=PrivacyGate::Confirming;
  assert(gate.consume(true, 28, true, true)); // repeated initiating Enter
  assert(gate.held.contains(28));
  assert(gate.consume(true, 28, false, false));
  assert(!gate.held.contains(28));
  assert(gate.consume(false, 28, true, true)); // injected Enter cannot confirm
  assert(gate.consume(false, 30, false, false)); // full fence while confirming
  gate.phase=PrivacyGate::Resume;
  assert(gate.consume(true, 1, true, true));
  gate.phase=PrivacyGate::Active;
  assert(gate.consume(true, 1, false, false)); // dialog release cannot leak
  assert(gate.phase==PrivacyGate::Active);
  gate.phase=PrivacyGate::Disconnect;
  assert(gate.consume(false, 30, true, true));
  gate.stop();
  assert(gate.held.empty() && !gate.consume(true, 30, true, true));
  gate.phase=PrivacyGate::Active;
  gate.away=true;
  assert(!gate.consume(false, 30, true, true)); // Agent can keep working
  assert(gate.consume(true, 30, false, false)); // releases never unlock or trigger
  assert(gate.phase==PrivacyGate::Active);
  assert(gate.consume(true, 30, true, true)); // local action requests locking
  assert(gate.phase==PrivacyGate::Pending);
  assert(gate.consume(false, 30, true, true)); // no injection while locking
  gate.stop();
  assert(!gate.away && !gate.consume(true, 30, true, true));
}
`,
    );
    for (const [command, args] of [
      [
        'c++',
        [
          '-std=c++20',
          '-fsanitize=address,undefined',
          '-g',
          '-I',
          root,
          source,
          '-o',
          path.join(directory, 'test'),
        ],
      ],
      [path.join(directory, 'test'), []],
    ]) {
      const result = spawnSync(command, args, { encoding: 'utf8', timeout: 60000 });
      assert.equal(result.status, 0, result.stderr || String(result.error));
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('away watchdog locks on heartbeat loss and uncovers only after compositor lock ownership', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-away-watchdog-'));
  const root = path.dirname(fileURLToPath(import.meta.url));
  try {
    const main = fs.readFileSync(path.join(root, 'main.cpp'), 'utf8');
    const from = main.indexOf('static int tick(void *)');
    const to = main.indexOf('APICALL EXPORT std::string PLUGIN_API_VERSION', from);
    assert.ok(from >= 0 && to > from);
    const source = path.join(directory, 'test.cpp');
    fs.writeFileSync(source, `
#include "gate.hpp"
#include <cassert>
#include <chrono>
PrivacyGate gate;
bool awayLocked=false;
int lockChild=-1, locks=0, fallbackLocks=0, stops=0;
std::chrono::steady_clock::time_point lockingSince{};
constexpr size_t fallbackLockerCount=4;
size_t fallbackLockerIndex=0;
int watchdog=0;
#include <sys/wait.h>
int waitResult=1;
int fakeWaitpid(int, void*, int) { return waitResult; }
#define waitpid fakeWaitpid
struct Manager { bool locked=false; bool isSessionLocked() { return locked; } } manager;
auto* g_pSessionLockManager=&manager;
auto heartbeat=std::chrono::steady_clock::now();
bool active() { return gate.phase!=PrivacyGate::Off; }
void requestLock() { ++locks; lockChild=10; }
void requestFallbackLock() { ++fallbackLocks; ++fallbackLockerIndex; lockChild=40+fallbackLocks; }
void stop() { ++stops; gate.stop(); lockingSince={}; fallbackLockerIndex=0; }
int damaged=0;
void damage() { ++damaged; }
void wl_event_source_timer_update(int, int) {}
// Burn-in care: the watchdog repaints only when the dim / drift state changes.
bool dim=false, renderedDim=false;
int spot=0, renderedSpot=0;
bool dimmed() { return dim; }
int driftSpot() { return spot; }
${main.slice(from, to)}
int main() {
  gate.phase=PrivacyGate::Active;
  gate.away=true;
  tick(nullptr);
  assert(locks==0 && stops==0 && active() && damaged==0);
  dim=true;
  tick(nullptr);
  assert(damaged==1);
  renderedDim=true;
  tick(nullptr);
  assert(damaged==1);
  spot=3;
  tick(nullptr);
  assert(damaged==2);
  renderedSpot=3;
  heartbeat-=std::chrono::seconds(7);
  waitResult=0;
  tick(nullptr);
  assert(locks==1 && stops==0 && gate.phase==PrivacyGate::Pending);
  assert(fallbackLocks==0 && lockChild==10);
  tick(nullptr);
  assert(locks==1 && stops==0); // no automatic command storm when the locker fails
  assert(fallbackLocks==0);
  lockingSince-=std::chrono::seconds(12);
  tick(nullptr);
  assert(locks==1 && fallbackLocks==0 && fallbackLockerIndex==0 && stops==0 && active());
  waitResult=1;
  tick(nullptr);
  assert(locks==1 && fallbackLocks==1 && fallbackLockerIndex==1 && stops==0 && active());
  waitResult=0;
  tick(nullptr);
  assert(locks==1 && fallbackLocks==1 && fallbackLockerIndex==1 && stops==0 && active());
  waitResult=1;
  tick(nullptr);
  assert(locks==1 && fallbackLocks==2 && fallbackLockerIndex==2 && stops==0 && active());
  tick(nullptr);
  tick(nullptr);
  assert(fallbackLocks==4 && fallbackLockerIndex==4 && stops==0 && active());
  tick(nullptr);
  assert(fallbackLocks==4 && fallbackLockerIndex==4 && stops==0 && active());
  assert(gate.consume(true, 30, true, true));
  manager.locked=true;
  tick(nullptr);
  assert(awayLocked && !active() && stops==0 && fallbackLockerIndex==0);
  assert(!gate.consume(true, 30, true, true)); // authentication receives input
  manager.locked=false;
  awayLocked=false;
  gate.phase=PrivacyGate::Active;
  tick(nullptr);
  assert(stops==1 && !active()); // ordinary remote privacy keeps its old cleanup
}
`);
    for (const [command, args] of [
      ['c++', ['-std=c++20', '-fsanitize=address,undefined', '-I', root, source, '-o', path.join(directory, 'test')]],
      [path.join(directory, 'test'), []],
    ]) {
      const result = spawnSync(command, args, { encoding: 'utf8', timeout: 60000 });
      assert.equal(result.status, 0, result.stderr || String(result.error));
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
