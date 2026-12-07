#!/usr/bin/env bash
# Builds libsrt (with mbedTLS for encryption, linked in statically) for the Android ABIs StreamScope Mobile ships,
# into mobile/native/<abi>/libsrt.so. LibVLC for Android has no SRT module, so the phone app receives SRT itself.
# Usage: tools/build-libsrt-android.sh [NDK dir]   (CI: the runner's preinstalled NDK)
# (CMAKE_POLICY_VERSION_MINIMUM: mbedTLS 2.28 and libsrt declare old CMake minimums that CMake 4 rejects.)
# With HOST=1 it builds once for this machine instead (to check the build options without an NDK).
set -euo pipefail
SRT_VER=v1.5.4
MBED_VER=mbedtls-2.28.10
API=24
ABIS="arm64-v8a armeabi-v7a x86_64"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NDK="${1:-${ANDROID_NDK_LATEST_HOME:-${ANDROID_NDK_HOME:-}}}"
WORK="${WORK:-$(mktemp -d)}"

[ -d "$WORK/srt" ] || git clone -q --depth 1 -b "$SRT_VER" https://github.com/Haivision/srt.git "$WORK/srt"
[ -d "$WORK/mbedtls" ] || git clone -q --depth 1 -b "$MBED_VER" https://github.com/Mbed-TLS/mbedtls.git "$WORK/mbedtls"

build() {   # $1 = abi or "host"; remaining args = cmake toolchain options
  local abi="$1"; shift
  local pre="$WORK/out/$abi"
  cmake -S "$WORK/mbedtls" -B "$WORK/b-mbed-$abi" -G Ninja "$@" -DCMAKE_BUILD_TYPE=Release -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
    -DENABLE_TESTING=OFF -DENABLE_PROGRAMS=OFF -DUSE_SHARED_MBEDTLS_LIBRARY=OFF -DUSE_STATIC_MBEDTLS_LIBRARY=ON \
    -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DCMAKE_INSTALL_PREFIX="$pre" >/dev/null
  cmake --build "$WORK/b-mbed-$abi" >/dev/null
  cmake --install "$WORK/b-mbed-$abi" >/dev/null
  cmake -S "$WORK/srt" -B "$WORK/b-srt-$abi" -G Ninja "$@" -DCMAKE_BUILD_TYPE=Release -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
    -DUSE_ENCLIB=mbedtls -DMBEDTLS_PREFIX="$pre" -DMBEDTLS_INCLUDE_DIR="$pre/include" -DMBEDTLS_INCLUDE_DIRS="$pre/include" \
    -DMBEDTLS_LIBRARIES="$pre/lib/libmbedtls.a;$pre/lib/libmbedx509.a;$pre/lib/libmbedcrypto.a" \
    -DENABLE_SHARED=ON -DENABLE_STATIC=OFF -DENABLE_APPS=OFF -DENABLE_UNITTESTS=OFF -DENABLE_LOGGING=OFF -DENABLE_HEAVY_LOGGING=OFF \
    -DENABLE_STDCXX_SYNC=ON -DENABLE_CXX11=ON \
    -DCMAKE_SHARED_LINKER_FLAGS="-Wl,-z,max-page-size=16384 -Wl,--build-id" >/dev/null
  cmake --build "$WORK/b-srt-$abi" >/dev/null
  local so; so="$(find "$WORK/b-srt-$abi" -maxdepth 1 -name 'libsrt.so*' -type f | head -1)"
  mkdir -p "$ROOT/mobile/native/$abi"
  cp "$so" "$ROOT/mobile/native/$abi/libsrt.so"
  echo "$abi: $(stat -c %s "$ROOT/mobile/native/$abi/libsrt.so") bytes"
}

if [ "${HOST:-0}" = 1 ]; then build host; exit 0; fi
[ -n "$NDK" ] && [ -d "$NDK" ] || { echo "Android NDK not found (pass its path)"; exit 1; }
STRIP="$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip"
for abi in $ABIS; do
  build "$abi" -DCMAKE_TOOLCHAIN_FILE="$NDK/build/cmake/android.toolchain.cmake" -DANDROID_ABI="$abi" \
    -DANDROID_PLATFORM="android-$API" -DANDROID_STL=c++_static
  "$STRIP" --strip-unneeded "$ROOT/mobile/native/$abi/libsrt.so"
done
ls -la "$ROOT"/mobile/native/*/
