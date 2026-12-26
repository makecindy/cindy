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

int main(void) {
  @autoreleasepool {
    testRetirement();
    testShutdownDuringRetry();
    testStartFailure(NO);
    testStartFailure(YES);
    return 0;
  }
}
