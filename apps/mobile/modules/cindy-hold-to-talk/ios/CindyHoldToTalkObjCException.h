#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN
@interface CindyHoldToTalkObjCException : NSObject
+ (BOOL)tryExecute:(void (NS_NOESCAPE ^)(void))block
             error:(NSError * _Nullable * _Nullable)error;
@end
NS_ASSUME_NONNULL_END
