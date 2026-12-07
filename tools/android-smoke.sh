#!/usr/bin/env bash
# Smoke test for StreamScope Mobile in the Android emulator (run by CI inside android-emulator-runner).
# Installs the APK, opens an HLS test stream (browser engine) and then an MPEG-TS-over-HTTP stream (VLC engine),
# and saves screenshots and the log in smoke/.
set -x
APK="$1"; mkdir -p smoke
PKG=com.streamingidiot.streamscope
adb install -r "$APK" || exit 1
shot() { adb exec-out screencap -p > "smoke/$1.png"; }
adb shell monkey -p $PKG -c android.intent.category.LAUNCHER 1
sleep 25; shot 1-start
# 10.0.2.2 is the host machine as seen from the emulator
adb shell am start -a android.intent.action.VIEW -d "http://10.0.2.2:8080/live.m3u8" $PKG
sleep 30; shot 2-hls
adb shell am start -a android.intent.action.VIEW -d "rtsp://10.0.2.2:8554/live" $PKG
sleep 30; shot 3-rtsp
adb shell input swipe 500 1800 500 600 400; sleep 3; shot 4-scrolled
adb logcat -d > smoke/logcat.txt
grep -iE "streamscope|monodroid|libvlc|chromium.*console|AndroidRuntime|FATAL" smoke/logcat.txt | tail -200 > smoke/logcat-app.txt
adb shell run-as $PKG sh -c 'cat files/.local/share/StreamScope/logs/session_*.log 2>/dev/null; cat files/StreamScope/logs/session_*.log 2>/dev/null' > smoke/session.log || true
find smoke -type f -exec ls -la {} \;
exit 0
