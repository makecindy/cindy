# Reanimated Release subtree removal

This test runs on Android against the C++ objects from the app's Reanimated Release build. It sends Fabric Remove and Delete mutations to the production light tree, checks the emitted host mutations and drives attached exits through animation completion. Hermes runs the JavaScript start callback. The detached fixture supplies an expired parent reference at the transaction boundary.

Build the app's `:react-native-reanimated:externalNativeBuildRelease` task for the emulator ABI. Set `REA_BUILD` and `WORKLETS_BUILD` to the matching Reanimated and Worklets `android/.cxx/RelWithDebInfo/<id>/<abi>` directories. From the repository root, with CMake, the JDK, Android build tools and adb on PATH, run the following in Bash. Set `FBJNI_AAR` to the resolved fbjni AAR and `ANDROID_SERIAL` to the test emulator.

```bash
set -eu
tests="$PWD/apps/mobile/tests/native/reanimated-exit"
rea=$(sed -n 's/^CMAKE_HOME_DIRECTORY:INTERNAL=//p' "$REA_BUILD/CMakeCache.txt")
hermes=$(sed -n 's/^hermes-engine_DIR:PATH=//p' "$WORKLETS_BUILD/CMakeCache.txt")
cmake -S "$rea" -B "$REA_BUILD" -DCMAKE_PROJECT_INCLUDE="$tests/CMakeProjectInclude.cmake" -Dhermes-engine_DIR="$hermes"
cmake --build "$REA_BUILD" --target reanimated_exit_test
out=$(mktemp -d)
unzip -p "$FBJNI_AAR" classes.jar > "$out/classes.jar"
javac --release 8 -d "$out" "$tests/SubtreeRemovalTest.java"
d8 --min-api 28 --output "$out/fixture.jar" "$out/SubtreeRemovalTest.class" "$out/classes.jar"
abi=$(basename "$REA_BUILD")
rea_obj="$rea/build/intermediates/cxx/RelWithDebInfo/$(basename "$(dirname "$REA_BUILD")")/obj/$abi"
worklets=$(sed -n 's/^CMAKE_HOME_DIRECTORY:INTERNAL=//p' "$WORKLETS_BUILD/CMakeCache.txt")
worklets_obj="$worklets/build/intermediates/cxx/RelWithDebInfo/$(basename "$(dirname "$WORKLETS_BUILD")")/obj/$abi"
dst=$(adb shell mktemp -d /data/local/tmp/reanimated-exit.XXXXXX | tr -d '\r')
adb push "$out/fixture.jar" "$REA_BUILD/subtree-test/libreanimated_exit_test.so" "$rea_obj"/*.so "$worklets_obj/libhermesvm.so" "$dst/"
adb shell "chmod 444 '$dst/fixture.jar' && CLASSPATH='$dst/fixture.jar' LD_LIBRARY_PATH='$dst' app_process /system/bin SubtreeRemovalTest '$dst/libreanimated_exit_test.so'"
adb shell rm -r "$dst"
cmake -S "$rea" -B "$REA_BUILD" -U CMAKE_PROJECT_INCLUDE
```

A successful run prints `PASS: all four Release subtree-removal transactions`.
