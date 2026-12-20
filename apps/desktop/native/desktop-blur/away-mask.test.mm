#import "away-mask.h"
#include <cassert>
#include <atomic>

static NSPanel *MakePanel(CGFloat x) {
  NSPanel *panel = [[NSPanel alloc] initWithContentRect:NSMakeRect(x, 3, 12, 12)
    styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
    backing:NSBackingStoreBuffered defer:NO];
  panel.releasedWhenClosed = NO;
  panel.ignoresMouseEvents = YES;
  panel.level = CGShieldingWindowLevel();
  [panel orderFrontRegardless];
  return panel;
}

static bool OnScreen(NSWindow *panel) {
  NSArray *info = CFBridgingRelease(CGWindowListCopyWindowInfo(
    kCGWindowListOptionIncludingWindow, (CGWindowID)panel.windowNumber));
  return [info.firstObject[(id)kCGWindowIsOnscreen] boolValue];
}

int main() {
  @autoreleasepool {
    NSDictionary *locked = @{
      (__bridge NSString *)kCGSessionUserIDKey: @(geteuid()),
      (__bridge NSString *)kCGSessionOnConsoleKey: @YES,
      (__bridge NSString *)kCGSessionLoginDoneKey: @YES,
      @"CGSSessionScreenIsLocked": @YES
    };
    assert(OwnSessionLocked(locked));
    assert(!OwnSessionLocked(nil));
    for (NSString *key in locked) {
      NSMutableDictionary *invalid = [locked mutableCopy];
      [invalid removeObjectForKey:key];
      assert(!OwnSessionLocked(invalid));
      invalid[key] = [key isEqual:(__bridge NSString *)kCGSessionUserIDKey] ? @(geteuid() + 1) : @NO;
      assert(!OwnSessionLocked(invalid));
    }
    puts("PASS only a locked, logged-in session on the current user's console qualifies");
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
    NSPanel *first = MakePanel(3), *second = MakePanel(18), *control = MakePanel(33);
    NSPanel *cancelled = MakePanel(48);
    [[NSRunLoop mainRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.25]];
    assert(OnScreen(first) && OnScreen(second) && OnScreen(control));
    auto observed = dispatch_semaphore_create(0);
    static std::atomic_bool confirmed(false);
    NSDictionary *(^session)() = ^NSDictionary *{
      if (!confirmed.load()) return nil;
      dispatch_semaphore_signal(observed);
      return locked;
    };
    assert(WatchAwayMask(first, session));
    assert(WatchAwayMask(second, session));
    assert(WatchAwayMask(cancelled, ^NSDictionary *{ abort(); }));
    [cancelled close];
    usleep(850000);
    assert(OnScreen(first) && OnScreen(second));
    puts("PASS no lock confirmation keeps both covers up, closed cover cancels observation");
    confirmed.store(true);
    for (int i = 0; i < 2; i++)
      assert(!dispatch_semaphore_wait(observed, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)));
    confirmed.store(false);
    assert(OnScreen(first) && OnScreen(second));
    for (int i = 0; i < 40 && (OnScreen(first) || OnScreen(second)); i++) usleep(100000);
    assert(!OnScreen(first) && !OnScreen(second) && OnScreen(control));
    puts("PASS stalled main thread and immediate unlock release both stale covers only");
    [first close];
    [second close];
    [control close];
  }
}
