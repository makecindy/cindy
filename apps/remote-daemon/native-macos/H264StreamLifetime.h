#import <Foundation/Foundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

API_AVAILABLE(macos(12.3))
static dispatch_block_t startH264Stream(SCStream *stream, dispatch_queue_t controlQueue,
                                        dispatch_group_t draining, void (^failed)(NSError *error)) {
  dispatch_assert_queue(controlQueue);
  __block BOOL starting = YES, retired = NO, drained = NO;
  dispatch_block_t stop = ^{
    [stream stopCaptureWithCompletionHandler:^(NSError *error) {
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
      if (retired) stop();
      else if (error) failed(error);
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
