#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <math.h>
#import <unistd.h>

typedef struct {
  CGDirectDisplayID displayID;
  CGRect bounds;
  CGDirectDisplayID mirrorsDisplayID;
} H264DisplayCandidate;

static inline BOOL isValidH264DisplayBounds(CGRect bounds) {
  if (CGRectIsNull(bounds) || CGRectIsEmpty(bounds) || CGRectIsInfinite(bounds)) return NO;
  if (!isfinite(bounds.origin.x) || !isfinite(bounds.origin.y) ||
      !isfinite(bounds.size.width) || !isfinite(bounds.size.height)) {
    return NO;
  }
  return bounds.size.width > 0 && bounds.size.height > 0;
}

static inline NSArray<NSDictionary *> *selectH264OnlineDisplays(
  const H264DisplayCandidate *candidates,
  size_t count,
  CGDirectDisplayID mainDisplayID
) {
  NSMutableArray<NSValue *> *filtered = [NSMutableArray arrayWithCapacity:count];
  NSMutableSet<NSNumber *> *seen = [NSMutableSet setWithCapacity:count];
  NSUInteger mainIndex = NSNotFound;

  for (size_t i = 0; i < count; i++) {
    H264DisplayCandidate candidate = candidates[i];
    if (candidate.displayID == kCGNullDirectDisplay) continue;
    NSNumber *key = @(candidate.displayID);
    if ([seen containsObject:key]) continue;
    [seen addObject:key];
    if (candidate.mirrorsDisplayID != kCGNullDirectDisplay &&
        candidate.mirrorsDisplayID != candidate.displayID) {
      continue;
    }
    if (!isValidH264DisplayBounds(candidate.bounds)) continue;
    if (candidate.displayID == mainDisplayID && mainIndex == NSNotFound) {
      mainIndex = filtered.count;
    }
    [filtered addObject:[NSValue valueWithBytes:&candidate objCType:@encode(H264DisplayCandidate)]];
  }

  if (mainIndex != NSNotFound && mainIndex > 0) {
    NSValue *mainItem = filtered[mainIndex];
    [filtered removeObjectAtIndex:mainIndex];
    [filtered insertObject:mainItem atIndex:0];
  }

  NSMutableArray<NSDictionary *> *displays = [NSMutableArray arrayWithCapacity:filtered.count];
  for (NSUInteger i = 0; i < filtered.count; i++) {
    H264DisplayCandidate item;
    [filtered[i] getValue:&item];
    [displays addObject:@{
      @"id": [NSString stringWithFormat:@"%u", item.displayID],
      @"name": [NSString stringWithFormat:@"Display %lu", (unsigned long)(i + 1)],
      @"width": @(item.bounds.size.width),
      @"height": @(item.bounds.size.height),
      @"x": @(item.bounds.origin.x),
      @"y": @(item.bounds.origin.y),
    }];
  }
  return displays;
}

typedef struct {
  BOOL (^isAsleep)(void);
  BOOL (^declareUserActivity)(IOPMAssertionID *assertionID);
  BOOL (^createPreventDisplaySleep)(IOPMAssertionID *assertionID);
  void (^releaseAssertion)(IOPMAssertionID assertionID);
  void (^sleepUs)(useconds_t microseconds);
} H264DisplayPowerOps;

typedef struct {
  IOPMAssertionID userActivityID;
  IOPMAssertionID preventSleepID;
  BOOL wokeDisplay;
  BOOL displayAwake;
  int pollCount;
  int declareCount;
} H264DisplayPowerSession;

static inline BOOL beginH264DisplayPowerSession(
  H264DisplayPowerSession *session,
  BOOL preventDisplaySleep,
  BOOL forceDeclareActivity,
  int maxWaitMs,
  int pollIntervalMs,
  H264DisplayPowerOps ops
) {
  if (!session) return NO;
  memset(session, 0, sizeof(*session));
  session->userActivityID = kIOPMNullAssertionID;
  session->preventSleepID = kIOPMNullAssertionID;

  if (preventDisplaySleep && ops.createPreventDisplaySleep) {
    IOPMAssertionID preventID = kIOPMNullAssertionID;
    if (ops.createPreventDisplaySleep(&preventID)) {
      session->preventSleepID = preventID;
    }
  }

  BOOL asleep = ops.isAsleep ? ops.isAsleep() : NO;
  if ((asleep || forceDeclareActivity) && ops.declareUserActivity) {
    IOPMAssertionID activityID = session->userActivityID;
    if (ops.declareUserActivity(&activityID)) {
      session->userActivityID = activityID;
    }
    session->declareCount += 1;
    if (asleep) {
      session->wokeDisplay = YES;
    }
  }

  if (asleep && maxWaitMs > 0 && pollIntervalMs > 0) {
    int elapsedMs = 0;
    int sinceDeclareMs = 0;
    while (asleep && elapsedMs < maxWaitMs) {
      int remainingMs = maxWaitMs - elapsedMs;
      int stepMs = remainingMs < pollIntervalMs ? remainingMs : pollIntervalMs;
      if (ops.sleepUs) {
        ops.sleepUs((useconds_t)stepMs * 1000u);
      }
      elapsedMs += stepMs;
      sinceDeclareMs += stepMs;
      session->pollCount += 1;
      asleep = ops.isAsleep ? ops.isAsleep() : NO;
      if (!asleep) break;
      if (sinceDeclareMs >= 500 && elapsedMs < maxWaitMs && ops.declareUserActivity) {
        IOPMAssertionID activityID = session->userActivityID;
        if (ops.declareUserActivity(&activityID)) {
          session->userActivityID = activityID;
        }
        session->declareCount += 1;
        sinceDeclareMs = 0;
      }
    }
  }

  session->displayAwake = !asleep;
  return session->displayAwake;
}

static inline void endH264DisplayPowerSession(
  H264DisplayPowerSession *session,
  H264DisplayPowerOps ops
) {
  if (!session) return;
  if (session->preventSleepID != kIOPMNullAssertionID) {
    IOPMAssertionID preventID = session->preventSleepID;
    session->preventSleepID = kIOPMNullAssertionID;
    if (ops.releaseAssertion) {
      ops.releaseAssertion(preventID);
    }
  }
  if (session->userActivityID != kIOPMNullAssertionID) {
    IOPMAssertionID activityID = session->userActivityID;
    session->userActivityID = kIOPMNullAssertionID;
    if (ops.releaseAssertion) {
      ops.releaseAssertion(activityID);
    }
  }
}

static inline H264DisplayPowerOps defaultH264DisplayPowerOps(
  CGDirectDisplayID display,
  CFStringRef reason
) {
  H264DisplayPowerOps ops;
  ops.isAsleep = ^BOOL(void) {
    return display != kCGNullDirectDisplay && CGDisplayIsAsleep(display);
  };
  ops.declareUserActivity = ^BOOL(IOPMAssertionID *assertionID) {
    if (!assertionID) return NO;
    IOPMAssertionID current = *assertionID;
    if (IOPMAssertionDeclareUserActivity(reason, kIOPMUserActiveLocal, &current) != kIOReturnSuccess) {
      return NO;
    }
    *assertionID = current;
    return YES;
  };
  ops.createPreventDisplaySleep = ^BOOL(IOPMAssertionID *assertionID) {
    if (!assertionID) return NO;
    IOPMAssertionID current = kIOPMNullAssertionID;
    if (IOPMAssertionCreateWithName(
          kIOPMAssertionTypePreventUserIdleDisplaySleep,
          kIOPMAssertionLevelOn,
          reason,
          &current
        ) != kIOReturnSuccess) {
      return NO;
    }
    *assertionID = current;
    return YES;
  };
  ops.releaseAssertion = ^(IOPMAssertionID assertionID) {
    if (assertionID != kIOPMNullAssertionID) {
      IOPMAssertionRelease(assertionID);
    }
  };
  ops.sleepUs = ^(useconds_t microseconds) {
    usleep(microseconds);
  };
  return ops;
}
