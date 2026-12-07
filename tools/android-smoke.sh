#!/usr/bin/env bash
# Smoke test for StreamScope Mobile in the Android emulator (run by CI inside android-emulator-runner).
# Installs the APK, starts it, opens an HLS test stream (browser engine) and an RTSP test stream (VLC engine),
# and saves screenshots plus the log in smoke/.
set -x
APK="$1"; mkdir -p smoke
PKG=com.streamingidiot.streamscope
A() { timeout 60 adb "$@"; }
nodlg() { timeout 10 adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null 2>&1; }   # e.g. the slow emulator's "launcher isn't responding"
shot() { nodlg; sleep 1; timeout 30 adb exec-out screencap -p > "smoke/$1.png"; }
alive() { timeout 10 adb get-state 2>/dev/null | grep -q device; }
adb logcat -c
adb logcat -v time > smoke/logcat.txt 2>&1 &   # streamed, so a crash still leaves a log
sleep 45; A shell input keyevent KEYCODE_HOME; nodlg     # let the freshly booted emulator settle first
A install -r "$APK" || exit 1
A shell monkey -p $PKG -c android.intent.category.LAUNCHER 1
sleep 30; alive && shot 1-start
# 10.0.2.2 is the runner machine as seen from the emulator
alive && A shell am start -a android.intent.action.VIEW -d "http://10.0.2.2:8080/live.m3u8" $PKG
sleep 30; alive && shot 2-hls
alive && A shell am start -a android.intent.action.VIEW -d "rtsp://10.0.2.2:8554/live" $PKG
sleep 40; alive && shot 3-rtsp
alive && A shell input swipe 500 1800 500 600 400; sleep 3; alive && shot 4-scrolled
alive && A shell input swipe 500 600 500 1800 400; sleep 2
alive && A shell am start -a android.intent.action.VIEW -d "srt://10.0.2.2:9000?passphrase=streamscope-ci-key" $PKG
sleep 40; alive && shot 5-srt
alive && A shell dumpsys meminfo $PKG > smoke/meminfo.txt
kill %1 2>/dev/null
grep -iE "streamscope|monodroid|mono-rt|libvlc|vlc|chromium|console|AndroidRuntime|FATAL|DEBUG.*signal|lowmemorykiller" smoke/logcat.txt | tail -400 > smoke/logcat-app.txt
alive && A shell run-as $PKG sh -c 'find files -name "session_*.log" -exec cat {} +' > smoke/session.log
ls -la smoke
exit 0
