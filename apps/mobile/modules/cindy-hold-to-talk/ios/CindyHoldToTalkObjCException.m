#import "CindyHoldToTalkObjCException.h"

@implementation CindyHoldToTalkObjCException

+ (BOOL)tryExecute:(void (NS_NOESCAPE ^)(void))block
             error:(NSError * _Nullable * _Nullable)error {
  @try {
    block();
    return YES;
  } @catch (NSException *exception) {
    if (error != NULL) {
      NSString *reason = exception.reason.length > 0 ? exception.reason : exception.name;
      *error = [NSError errorWithDomain:@"CindyHoldToTalkObjCException"
                                   code:1
                               userInfo:@{
                                 NSLocalizedDescriptionKey: reason ?: @"Objective-C exception."
                               }];
    }
    return NO;
  }
}

@end
