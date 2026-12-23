#import "H264DisplayPower.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>

#define CHECK(condition) do { if (!(condition)) { fprintf(stderr, "Failed: %s\n", #condition); exit(1); } } while (0)

static void testOnlineDisplayFilteringAndOrdering(void) {
  H264DisplayCandidate candidates[] = {
    { 20, CGRectMake(1920, 0, 2560, 1440), kCGNullDirectDisplay },
    { 21, CGRectMake(0, 0, 1920, 1080), 10 },
    { 0, CGRectMake(0, 0, 1920, 1080), kCGNullDirectDisplay },
    { 22, CGRectMake(0, 0, 0, 1080), kCGNullDirectDisplay },
    { 23, CGRectMake(0, 0, 1920, -10), kCGNullDirectDisplay },
    { 24, CGRectMake(NAN, 0, 1920, 1080), kCGNullDirectDisplay },
    { 10, CGRectMake(0, 0, 1920, 1080), kCGNullDirectDisplay },
    { 10, CGRectMake(0, 0, 1920, 1080), kCGNullDirectDisplay },
    { 30, CGRectMake(-1280, 0, 1280, 720), 30 },
  };
  NSArray<NSDictionary *> *result = selectH264OnlineDisplays(candidates, sizeof(candidates) / sizeof(candidates[0]), 10);
  CHECK(result.count == 3);
  CHECK([result[0][@"id"] isEqualToString:@"10"]);
  CHECK([result[0][@"name"] isEqualToString:@"Display 1"]);
  CHECK([result[0][@"width"] doubleValue] == 1920);
  CHECK([result[0][@"height"] doubleValue] == 1080);
  CHECK([result[0][@"x"] doubleValue] == 0);
  CHECK([result[0][@"y"] doubleValue] == 0);

  CHECK([result[1][@"id"] isEqualToString:@"20"]);
  CHECK([result[1][@"name"] isEqualToString:@"Display 2"]);
  CHECK([result[1][@"width"] doubleValue] == 2560);
  CHECK([result[1][@"x"] doubleValue] == 1920);

  CHECK([result[2][@"id"] isEqualToString:@"30"]);
  CHECK([result[2][@"name"] isEqualToString:@"Display 3"]);
  CHECK([result[2][@"width"] doubleValue] == 1280);
  CHECK([result[2][@"x"] doubleValue] == -1280);

  NSArray<NSDictionary *> *empty = selectH264OnlineDisplays(candidates, 0, 10);
  CHECK(empty.count == 0);
}

static void testWakeSleepingDisplayAndReleaseAssertions(void) {
  __block int asleepChecks = 0;
  __block int sleepTotalUs = 0;
  __block int preventCreates = 0;
  __block int activityDeclares = 0;
  IOPMAssertionID passedActivityIDs[8] = {0};
  IOPMAssertionID releasedIDs[8] = {0};
  IOPMAssertionID *passedPtr = passedActivityIDs;
  IOPMAssertionID *releasedPtr = releasedIDs;
  __block int releaseCount = 0;

  H264DisplayPowerOps ops;
  ops.isAsleep = ^BOOL(void) {
    asleepChecks += 1;
    return asleepChecks <= 3;
  };
  ops.declareUserActivity = ^BOOL(IOPMAssertionID *assertionID) {
    passedPtr[activityDeclares] = *assertionID;
    activityDeclares += 1;
    *assertionID = 1001;
    return YES;
  };
  ops.createPreventDisplaySleep = ^BOOL(IOPMAssertionID *assertionID) {
    preventCreates += 1;
    *assertionID = 2002;
    return YES;
  };
  ops.releaseAssertion = ^(IOPMAssertionID assertionID) {
    releasedPtr[releaseCount++] = assertionID;
  };
  ops.sleepUs = ^(useconds_t microseconds) {
    sleepTotalUs += (int)microseconds;
  };

  H264DisplayPowerSession session;
  BOOL awake = beginH264DisplayPowerSession(&session, YES, YES, 1500, 50, ops);
  CHECK(awake == YES);
  CHECK(session.wokeDisplay == YES);
  CHECK(session.displayAwake == YES);
  CHECK(session.preventSleepID == 2002);
  CHECK(session.userActivityID == 1001);
  CHECK(session.pollCount == 3);
  CHECK(session.declareCount == 1);
  CHECK(preventCreates == 1);
  CHECK(activityDeclares == 1);
  CHECK(passedActivityIDs[0] == kIOPMNullAssertionID);
  CHECK(sleepTotalUs == 150000);

  endH264DisplayPowerSession(&session, ops);
  endH264DisplayPowerSession(&session, ops);
  CHECK(session.preventSleepID == kIOPMNullAssertionID);
  CHECK(session.userActivityID == kIOPMNullAssertionID);
  CHECK(releaseCount == 2);
  CHECK(releasedIDs[0] == 2002);
  CHECK(releasedIDs[1] == 1001);
}

static void testSnapshotAlreadyAwakeSkipsAssertionsAndSleep(void) {
  __block int activityDeclares = 0;
  __block int preventCreates = 0;
  __block int sleeps = 0;
  __block int releases = 0;

  H264DisplayPowerOps ops;
  ops.isAsleep = ^BOOL(void) { return NO; };
  ops.declareUserActivity = ^BOOL(IOPMAssertionID *assertionID) {
    activityDeclares += 1;
    *assertionID = 3003;
    return YES;
  };
  ops.createPreventDisplaySleep = ^BOOL(IOPMAssertionID *assertionID) {
    preventCreates += 1;
    *assertionID = 4004;
    return YES;
  };
  ops.releaseAssertion = ^(IOPMAssertionID assertionID) {
    (void)assertionID;
    releases += 1;
  };
  ops.sleepUs = ^(useconds_t microseconds) {
    (void)microseconds;
    sleeps += 1;
  };

  H264DisplayPowerSession session;
  BOOL awake = beginH264DisplayPowerSession(&session, NO, NO, 1500, 50, ops);
  CHECK(awake == YES);
  CHECK(session.wokeDisplay == NO);
  CHECK(session.preventSleepID == kIOPMNullAssertionID);
  CHECK(session.userActivityID == kIOPMNullAssertionID);
  CHECK(activityDeclares == 0);
  CHECK(preventCreates == 0);
  CHECK(sleeps == 0);

  endH264DisplayPowerSession(&session, ops);
  CHECK(releases == 0);
}

static void testBoundedTimeoutRenewsSameActivityAssertion(void) {
  __block int sleepTotalMs = 0;
  __block int declareCalls = 0;
  IOPMAssertionID seenInputs[8] = {0};
  IOPMAssertionID *seenPtr = seenInputs;
  __block int releases = 0;

  H264DisplayPowerOps ops;
  ops.isAsleep = ^BOOL(void) { return YES; };
  ops.declareUserActivity = ^BOOL(IOPMAssertionID *assertionID) {
    seenPtr[declareCalls] = *assertionID;
    declareCalls += 1;
    if (*assertionID == kIOPMNullAssertionID) *assertionID = 5005;
    return YES;
  };
  ops.createPreventDisplaySleep = ^BOOL(IOPMAssertionID *assertionID) {
    *assertionID = 6006;
    return YES;
  };
  ops.releaseAssertion = ^(IOPMAssertionID assertionID) {
    (void)assertionID;
    releases += 1;
  };
  ops.sleepUs = ^(useconds_t microseconds) {
    sleepTotalMs += (int)(microseconds / 1000u);
  };

  H264DisplayPowerSession session;
  BOOL awake = beginH264DisplayPowerSession(&session, NO, NO, 1200, 250, ops);
  CHECK(awake == NO);
  CHECK(session.wokeDisplay == YES);
  CHECK(session.displayAwake == NO);
  CHECK(sleepTotalMs == 1200);
  CHECK(declareCalls == 3);
  CHECK(seenInputs[0] == kIOPMNullAssertionID);
  CHECK(seenInputs[1] == 5005);
  CHECK(seenInputs[2] == 5005);
  CHECK(session.preventSleepID == kIOPMNullAssertionID);
  CHECK(session.userActivityID == 5005);

  endH264DisplayPowerSession(&session, ops);
  CHECK(releases == 1);
  CHECK(session.userActivityID == kIOPMNullAssertionID);
}

int main(void) {
  @autoreleasepool {
    testOnlineDisplayFilteringAndOrdering();
    testWakeSleepingDisplayAndReleaseAssertions();
    testSnapshotAlreadyAwakeSkipsAssertionsAndSleep();
    testBoundedTimeoutRenewsSameActivityAssertion();
    return 0;
  }
}
