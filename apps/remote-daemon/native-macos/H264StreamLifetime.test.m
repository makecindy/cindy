#import "H264StreamLifetime.h"
#include <stdio.h>
#include <stdlib.h>

#define CHECK(condition) do { if (!(condition)) { fprintf(stderr, "Failed: %s\n", #condition); exit(1); } } while (0)

@interface FakeH264Stream : NSObject
@property(copy) void (^startReply)(NSError *);
@property(copy) void (^stopReply)(NSError *);
@property int stops;
@end

@implementation FakeH264Stream
- (void)startCaptureWithCompletionHandler:(void (^)(NSError *))reply {
  self.startReply = reply;
}
- (void)stopCaptureWithCompletionHandler:(void (^)(NSError *))reply {
  self.stops++;
  self.stopReply = reply;
}
@end

static void testRetirement(void) {
  dispatch_queue_t queue = dispatch_queue_create("test.h264.control", DISPATCH_QUEUE_SERIAL);
  dispatch_group_t draining = dispatch_group_create();
  FakeH264Stream *expired = [FakeH264Stream new];
  FakeH264Stream *current = [FakeH264Stream new];
  __block dispatch_block_t retireCurrent;
  __block int failures = 0;
  void (^failed)(NSError *) = ^(NSError *error) { (void)error; failures++; };
  dispatch_sync(queue, ^{
    dispatch_block_t timeout = startH264Stream((id)expired, queue, draining, failed);
    timeout();
    timeout();
    CHECK(expired.stops == 0);
    CHECK(dispatch_group_wait(draining, DISPATCH_TIME_NOW) != 0);
    retireCurrent = startH264Stream((id)current, queue, draining, failed);
    current.startReply(nil);
    expired.startReply(nil);
    expired.startReply(nil);
  });
  dispatch_sync(queue, ^{
    CHECK(expired.stops == 1 && current.stops == 0 && failures == 0);
    CHECK(dispatch_group_wait(draining, DISPATCH_TIME_NOW) != 0);
    expired.stopReply(nil);
    expired.stopReply(nil);
    expired.startReply = nil;
    current.startReply = nil;
  });
  dispatch_sync(queue, ^{
    CHECK(dispatch_group_wait(draining, DISPATCH_TIME_NOW) == 0);
    CHECK(current.stops == 0);
    retireCurrent();
    retireCurrent();
    CHECK(current.stops == 1);
    current.stopReply(nil);
  });
  dispatch_sync(queue, ^{ CHECK(dispatch_group_wait(draining, DISPATCH_TIME_NOW) == 0); });
}

static void testShutdownDuringRetry(void) {
  dispatch_queue_t queue = dispatch_queue_create("test.h264.shutdown", DISPATCH_QUEUE_SERIAL);
  dispatch_group_t draining = dispatch_group_create();
  FakeH264Stream *expired = [FakeH264Stream new];
  FakeH264Stream *replacement = [FakeH264Stream new];
  dispatch_sync(queue, ^{
    CHECK(dispatch_group_wait(draining, DISPATCH_TIME_NOW) == 0);
    dispatch_block_t timeout = startH264Stream((id)expired, queue, draining, ^(NSError *error) { (void)error; exit(2); });
    timeout();
    dispatch_block_t shutdown = startH264Stream((id)replacement, queue, draining, ^(NSError *error) { (void)error; exit(3); });
    shutdown();
    CHECK(expired.stops == 0 && replacement.stops == 0);
    replacement.startReply(nil);
    replacement.startReply = nil;
  });
  dispatch_sync(queue, ^{
    CHECK(replacement.stops == 1);
    replacement.stopReply(nil);
    replacement.stopReply(nil);
  });
  dispatch_sync(queue, ^{
    CHECK(dispatch_group_wait(draining, DISPATCH_TIME_NOW) != 0);
    expired.startReply(nil);
    expired.startReply = nil;
  });
  dispatch_sync(queue, ^{
    CHECK(expired.stops == 1);
    expired.stopReply(nil);
  });
  dispatch_sync(queue, ^{ CHECK(dispatch_group_wait(draining, DISPATCH_TIME_NOW) == 0); });
}

static void testStartFailure(BOOL retired) {
  dispatch_queue_t queue = dispatch_queue_create("test.h264.failure", DISPATCH_QUEUE_SERIAL);
  dispatch_group_t draining = dispatch_group_create();
  FakeH264Stream *stream = [FakeH264Stream new];
  NSError *error = [NSError errorWithDomain:@"test" code:1 userInfo:nil];
  __block dispatch_block_t retire;
  __block int failures = 0;
  __block NSError *received = nil;
  dispatch_sync(queue, ^{
    retire = startH264Stream((id)stream, queue, draining, ^(NSError *err) {
      failures++;
      received = err;
    });
    if (retired) retire();
    stream.startReply(error);
    stream.startReply(error);
    stream.startReply = nil;
  });
  dispatch_sync(queue, ^{
    CHECK(failures == (retired ? 0 : 1));
    CHECK(received == (retired ? nil : error));
    retire();
    CHECK(stream.stops == 1);
    stream.stopReply(error);
    stream.stopReply(nil);
  });
  dispatch_sync(queue, ^{ CHECK(dispatch_group_wait(draining, DISPATCH_TIME_NOW) == 0); });
}

static void testPendingStartTrackingAndLateStop(void) {
  dispatch_queue_t queue = dispatch_queue_create("test.h264.pending", DISPATCH_QUEUE_SERIAL);
  dispatch_group_t draining = dispatch_group_create();
  FakeH264Stream *stream = [FakeH264Stream new];
  NSError *userError = [NSError errorWithDomain:@"test" code:6 userInfo:nil];
  static atomic_int pendingStarts;
  atomic_init(&pendingStarts, 0);
  __block int settledCount = 0;
  __block int settledPending = -1;
  __block NSError *settledError = nil;
  __block int failedCount = 0;
  __block dispatch_block_t retire = nil;
  dispatch_sync(queue, ^{
    atomic_fetch_add(&pendingStarts, 1);
    retire = startH264StreamTracked(
        (id)stream, queue, draining, &pendingStarts, YES,
        ^(NSError *err) { (void)err; failedCount++; },
        ^(NSError *err) {
          settledCount++;
          settledPending = atomic_load(&pendingStarts);
          settledError = err;
        });
    CHECK(atomic_load(&pendingStarts) == 1);
    retire();
    CHECK(atomic_load(&pendingStarts) == 1);
    CHECK(stream.stops == 0);
    stream.startReply(userError);
    stream.startReply = nil;
  });
  dispatch_sync(queue, ^{
    CHECK(atomic_load(&pendingStarts) == 0);
    CHECK(stream.stops == 1);
    CHECK(settledCount == 1);
    CHECK(settledPending == 0);
    CHECK(settledError == userError);
    CHECK(failedCount == 0);
    stream.stopReply(nil);
  });
  dispatch_sync(queue, ^{ CHECK(dispatch_group_wait(draining, DISPATCH_TIME_NOW) == 0); });
}

static void testShutdownExitCodeUpgrade(void) {
  atomic_int code;
  atomic_init(&code, -1);
  CHECK(recordH264ShutdownExitCode(&code, 0, 6));
  CHECK(atomic_load(&code) == 0);
  CHECK(!recordH264ShutdownExitCode(&code, 5, 6));
  CHECK(atomic_load(&code) == 0);
  CHECK(!recordH264ShutdownExitCode(&code, 6, 6));
  CHECK(atomic_load(&code) == 6);
  CHECK(!recordH264ShutdownExitCode(&code, 0, 6));
  CHECK(atomic_load(&code) == 6);

  atomic_store(&code, -1);
  CHECK(recordH264ShutdownExitCode(&code, 5, 6));
  CHECK(!recordH264ShutdownExitCode(&code, 6, 6));
  CHECK(atomic_load(&code) == 6);

  CHECK(h264ShutdownTimeoutNs(0, NO) == kH264ShutdownDrainTimeoutNs);
  CHECK(h264ShutdownTimeoutNs(1, NO) == kH264ShutdownPendingStartTimeoutNs);
  CHECK(h264ShutdownTimeoutNs(1, YES) == kH264ShutdownDrainTimeoutNs);
}

static void testShutdownWatchdogIndependentAndPhased(void) {
  dispatch_queue_t blockedControl = dispatch_queue_create("test.h264.blocked", DISPATCH_QUEUE_SERIAL);
  dispatch_semaphore_t holdControl = dispatch_semaphore_create(0);
  dispatch_semaphore_t controlEntered = dispatch_semaphore_create(0);
  dispatch_semaphore_t fired = dispatch_semaphore_create(0);
  __block int fireCount = 0;

  dispatch_async(blockedControl, ^{
    dispatch_semaphore_signal(controlEntered);
    dispatch_semaphore_wait(holdControl, DISPATCH_TIME_FOREVER);
  });
  CHECK(dispatch_semaphore_wait(controlEntered, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC)) == 0);

  H264ShutdownWatchdog *watchdog = [[H264ShutdownWatchdog alloc] initWithAction:^{
    fireCount++;
    dispatch_semaphore_signal(fired);
  }];
  [watchdog armWithTimeoutNs:2 * NSEC_PER_SEC];
  [watchdog armWithTimeoutNs:40 * NSEC_PER_MSEC];
  [watchdog armWithTimeoutNs:5 * NSEC_PER_SEC];
  CHECK(dispatch_semaphore_wait(fired, dispatch_time(DISPATCH_TIME_NOW, 800 * NSEC_PER_MSEC)) == 0);
  CHECK(fireCount == 1);

  dispatch_semaphore_signal(holdControl);
  dispatch_sync(blockedControl, ^{});

  dispatch_semaphore_t flushFired = dispatch_semaphore_create(0);
  dispatch_semaphore_t holdFlush = dispatch_semaphore_create(0);
  dispatch_queue_t encodeQueue = dispatch_queue_create("test.h264.encode", DISPATCH_QUEUE_SERIAL);
  dispatch_group_t draining = dispatch_group_create();
  H264ShutdownWatchdog *flushWatchdog = [[H264ShutdownWatchdog alloc] initWithAction:^{
    dispatch_semaphore_signal(flushFired);
  }];
  [flushWatchdog armWithTimeoutNs:50 * NSEC_PER_MSEC];
  dispatch_group_notify(draining, encodeQueue, ^{
    dispatch_semaphore_wait(holdFlush, DISPATCH_TIME_FOREVER);
  });
  CHECK(dispatch_semaphore_wait(flushFired, dispatch_time(DISPATCH_TIME_NOW, 800 * NSEC_PER_MSEC)) == 0);
  dispatch_semaphore_signal(holdFlush);
  dispatch_sync(encodeQueue, ^{});

  __block int cancelledFires = 0;
  H264ShutdownWatchdog *cancelled = [[H264ShutdownWatchdog alloc] initWithAction:^{
    cancelledFires++;
  }];
  [cancelled armWithTimeoutNs:60 * NSEC_PER_MSEC];
  [cancelled cancel];
  usleep(120000);
  CHECK(cancelledFires == 0);
}

int main(void) {
  @autoreleasepool {
    testRetirement();
    testShutdownDuringRetry();
    testStartFailure(NO);
    testStartFailure(YES);
    testPendingStartTrackingAndLateStop();
    testShutdownExitCodeUpgrade();
    testShutdownWatchdogIndependentAndPhased();
    return 0;
  }
}
