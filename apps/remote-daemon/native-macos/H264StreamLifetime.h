#import <Foundation/Foundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <stdatomic.h>
#import <time.h>

static const int64_t kH264ShutdownPendingStartTimeoutNs = 60 * NSEC_PER_SEC;
static const int64_t kH264ShutdownDrainTimeoutNs = 3 * NSEC_PER_SEC;

static inline BOOL recordH264ShutdownExitCode(atomic_int *exitCode, int code, int userStoppedCode) {
  int expected = -1;
  if (atomic_compare_exchange_strong(exitCode, &expected, code)) return YES;
  while (code == userStoppedCode && (expected == 0 || expected == 5)) {
    if (atomic_compare_exchange_strong(exitCode, &expected, userStoppedCode)) break;
  }
  return NO;
}

static inline int64_t h264ShutdownTimeoutNs(int pendingStarts, BOOL snapshot) {
  if (snapshot) return kH264ShutdownDrainTimeoutNs;
  return pendingStarts > 0 ? kH264ShutdownPendingStartTimeoutNs : kH264ShutdownDrainTimeoutNs;
}

@interface H264ShutdownWatchdog : NSObject
- (instancetype)initWithAction:(dispatch_block_t)action;
- (void)armWithTimeoutNs:(int64_t)timeoutNs;
- (void)cancel;
@end

@implementation H264ShutdownWatchdog {
  dispatch_queue_t _queue;
  dispatch_source_t _timer;
  dispatch_block_t _action;
  uint64_t _deadlineNs;
  BOOL _hasDeadline;
  BOOL _fired;
  BOOL _cancelled;
}

- (instancetype)initWithAction:(dispatch_block_t)action {
  if ((self = [super init])) {
    _queue = dispatch_queue_create("cindy.h264.watchdog", DISPATCH_QUEUE_SERIAL);
    _action = [action copy];
  }
  return self;
}

- (void)armWithTimeoutNs:(int64_t)timeoutNs {
  uint64_t clamped = timeoutNs > 0 ? (uint64_t)timeoutNs : 0;
  uint64_t nowNs = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
  uint64_t candidateDeadline = UINT64_MAX - nowNs < clamped ? UINT64_MAX : nowNs + clamped;
  dispatch_async(_queue, ^{
    if (self->_fired || self->_cancelled) return;
    if (self->_hasDeadline && candidateDeadline >= self->_deadlineNs) return;
    self->_hasDeadline = YES;
    self->_deadlineNs = candidateDeadline;
    if (self->_timer) {
      dispatch_source_cancel(self->_timer);
      self->_timer = nil;
    }
    uint64_t currentNs = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
    uint64_t remaining = candidateDeadline > currentNs ? candidateDeadline - currentNs : 0;
    dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, self->_queue);
    uint64_t leeway = (uint64_t)MIN((uint64_t)(50 * NSEC_PER_MSEC), MAX((uint64_t)NSEC_PER_MSEC, remaining / 20));
    dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, (int64_t)MIN(remaining, (uint64_t)INT64_MAX)), DISPATCH_TIME_FOREVER, leeway);
    dispatch_source_set_event_handler(timer, ^{
      if (self->_fired || self->_cancelled) return;
      self->_fired = YES;
      if (self->_timer) {
        dispatch_source_cancel(self->_timer);
        self->_timer = nil;
      }
      dispatch_block_t action = self->_action;
      self->_action = nil;
      if (action) action();
    });
    self->_timer = timer;
    dispatch_resume(timer);
  });
}

- (void)cancel {
  dispatch_async(_queue, ^{
    self->_cancelled = YES;
    self->_action = nil;
    if (self->_timer) {
      dispatch_source_cancel(self->_timer);
      self->_timer = nil;
    }
  });
}
@end

API_AVAILABLE(macos(12.3))
static dispatch_block_t startH264StreamTracked(
    SCStream *stream,
    dispatch_queue_t controlQueue,
    dispatch_group_t draining,
    atomic_int *pendingStarts,
    BOOL pendingStartPreReserved,
    void (^failed)(NSError *error),
    void (^settled)(NSError *error)) {
  dispatch_assert_queue(controlQueue);
  __block BOOL starting = YES, retired = NO, drained = NO;
  if (pendingStarts && !pendingStartPreReserved) atomic_fetch_add(pendingStarts, 1);
  dispatch_block_t stop = ^{
    [stream stopCaptureWithCompletionHandler:^(NSError *error) {
      (void)error;
      dispatch_async(controlQueue, ^{
        if (drained) return;
        drained = YES;
        dispatch_group_leave(draining);
      });
    }];
  };
  [stream startCaptureWithCompletionHandler:^(NSError *error) {
    dispatch_async(controlQueue, ^{
      if (!starting) return;
      starting = NO;
      if (pendingStarts) atomic_fetch_sub(pendingStarts, 1);
      if (retired) stop();
      if (settled) settled(error);
      if (!retired && error && failed) failed(error);
    });
  }];
  return ^{
    dispatch_assert_queue(controlQueue);
    if (retired) return;
    retired = YES;
    dispatch_group_enter(draining);
    if (!starting) stop();
  };
}

API_AVAILABLE(macos(12.3))
static dispatch_block_t startH264Stream(SCStream *stream, dispatch_queue_t controlQueue,
                                        dispatch_group_t draining, void (^failed)(NSError *error)) {
  return startH264StreamTracked(stream, controlQueue, draining, NULL, NO, failed, nil);
}
