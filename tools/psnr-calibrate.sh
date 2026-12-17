#!/usr/bin/env bash
# Calibrates the live PSNR estimate (QpProbe.EstimatePsnr): encodes clips at fixed QPs with x264, x265 and FFmpeg's
# MPEG-2 encoder, measures luma PSNR against the source and fits PSNR = a - b * QP for each codec.
#
#   tools/psnr-calibrate.sh [clip ...]
#
# With no clips it builds a small synthetic set (graphics, fractal detail, smooth texture, a moving gradient with grain,
# scrolling text). Synthetic clips are fine for the *difference* between codecs at the same QP, but the absolute lines
# should come from real broadcast material: pass a few 10 s clips (sport, faces, grain, dark scenes, graphics).
#
# Needs ffmpeg with libx264 and libx265, and awk. Environment: FRAMES (default 60), PRESET (default medium),
# OUT (working folder, default a temporary one). Results: $OUT/results.csv and the fitted lines on stdout.
#
# Notes on method:
#  * Fixed QP with no B-pictures, so every P picture is coded at exactly the QP in the table (the estimate follows
#    P pictures). I pictures get the encoder's usual I-picture offset.
#  * Both sides are decoded to y4m before measuring. Comparing a .mkv/.mp4 straight against the source can pair the
#    wrong frames (timestamp rounding) and silently costs several dB.
#  * MPEG-2 rows record the QP the app would report: quantiser_scale = 2 x qscale (linear q_scale_type), converted with
#    QpProbe.Mpeg2ToQp (6 * log2(scale / 0.625)).
set -euo pipefail

FRAMES=${FRAMES:-60}
PRESET=${PRESET:-medium}
OUT=${OUT:-$(mktemp -d)}
mkdir -p "$OUT"
QPS=(22 27 32 37 42)
MPEG2_Q=(2 3 4 6 8 12 16 24)

ENCODERS=$(ffmpeg -hide_banner -encoders 2>/dev/null)
for e in libx264 libx265 mpeg2video; do
  grep -q " $e " <<< "$ENCODERS" || { echo "ffmpeg lacks $e" >&2; exit 1; }
done

# ---------------------------------------------------------------- sources (all converted to 8-bit 4:2:0 y4m)
SRC=()
if [ $# -gt 0 ]; then
  i=0
  for f in "$@"; do
    i=$((i + 1)); dst="$OUT/src$i.y4m"
    ffmpeg -hide_banner -loglevel error -y -i "$f" -frames:v "$FRAMES" -pix_fmt yuv420p -f yuv4mpegpipe "$dst"
    SRC+=("$dst")
  done
else
  gen() { ffmpeg -hide_banner -loglevel error -y -f lavfi -i "$2,format=yuv420p" -frames:v "$FRAMES" -f yuv4mpegpipe "$OUT/$1.y4m"; SRC+=("$OUT/$1.y4m"); }
  gen graphics  "testsrc2=s=1280x720:r=30"
  gen fractal   "mandelbrot=s=1280x720:r=30"
  gen texture   "color=gray:s=1280x720:r=30,noise=alls=60:allf=t+u,gblur=sigma=2.5"
  gen gradient  "gradients=s=1280x720:r=30:speed=0.02,noise=alls=3:allf=t"
  gen text      "color=0x203050:s=1280x720:r=30,drawtext=text='StreamScope calibration 0123456789':fontsize=48:fontcolor=white:x=w-mod(t*200\,w+tw):y=h/2"
fi

psnr_y() {   # $1 encoded file, $2 source y4m
  ffmpeg -hide_banner -loglevel error -y -i "$1" -pix_fmt yuv420p -f yuv4mpegpipe "$OUT/dec.y4m"
  ffmpeg -hide_banner -i "$OUT/dec.y4m" -i "$2" -lavfi "[0:v][1:v]psnr" -f null - 2>&1 | grep -oE ' y:[0-9.inf]+' | tail -1 | cut -d: -f2
}

CSV="$OUT/results.csv"
echo "clip,codec,qp,psnr_y" > "$CSV"
for s in "${SRC[@]}"; do
  name=$(basename "$s" .y4m)
  for q in "${QPS[@]}"; do
    ffmpeg -hide_banner -loglevel error -y -i "$s" -c:v libx264 -preset "$PRESET" -qp "$q" -bf 0 -f h264 "$OUT/e.264"
    echo "$name,H.264,$q,$(psnr_y "$OUT/e.264" "$s")" >> "$CSV"
    ffmpeg -hide_banner -loglevel error -y -i "$s" -c:v libx265 -preset "$PRESET" -x265-params "qp=$q:bframes=0:log-level=error" -f hevc "$OUT/e.265"
    echo "$name,HEVC,$q,$(psnr_y "$OUT/e.265" "$s")" >> "$CSV"
  done
  for q in "${MPEG2_Q[@]}"; do
    ffmpeg -hide_banner -loglevel error -y -i "$s" -c:v mpeg2video -qscale:v "$q" -bf 0 -f mpeg2video "$OUT/e.m2v"
    eq=$(awk -v q="$q" 'BEGIN { printf "%.2f", 6 * log(2 * q / 0.625) / log(2) }')
    echo "$name,MPEG-2,$eq,$(psnr_y "$OUT/e.m2v" "$s")" >> "$CSV"
  done
  echo "measured $name" >&2
done

# ---------------------------------------------------------------- fits
# 1. Absolute line per codec over all clips (use this for H.264 when the clips are real material).
# 2. Each codec against H.264 on the same clip: per clip, a line per codec; the difference between the two lines at
#    QP 22, 27, 32 and 37; the median over clips and QPs. The median keeps one odd clip from moving the result.
#    That offset is applied to the shipped H.264 line.
awk -F, -v SHIP_A=54.3 -v SHIP_B=0.595 '
  function fit(k,   d) { d = N[k] * SXX[k] - SX[k] * SX[k]; B[k] = (N[k] * SXY[k] - SX[k] * SY[k]) / d; A[k] = (SY[k] - B[k] * SX[k]) / N[k] }
  function add(k, x, y) { N[k]++; SX[k] += x; SY[k] += y; SXX[k] += x * x; SXY[k] += x * y; X[k, N[k]] = x; Y[k, N[k]] = y }
  NR == 1 || $4 == "inf" || $4 == "" { next }
  { add($2, $3, $4); add($1 SUBSEP $2, $3, $4); clips[$1] = 1; codecs[$2] = 1 }
  END {
    for (c in codecs) {
      fit(c); e = 0
      for (i = 1; i <= N[c]; i++) { r = Y[c, i] - (A[c] + B[c] * X[c, i]); e += r * r }
      printf "%-7s all clips: PSNR = %.1f - %.3f * QP   (RMSE %.1f dB, %d encodes)\n", c, A[c], -B[c], sqrt(e / N[c]), N[c]
    }
    print ""
    for (c in codecs) {
      if (c == "H.264") continue
      m = 0; line = ""
      for (k in clips) {
        h = k SUBSEP "H.264"; o = k SUBSEP c
        if (!(h in N) || !(o in N)) continue
        fit(h); fit(o); s = 0
        for (q = 22; q <= 37; q += 5) { v = (A[o] + B[o] * q) - (A[h] + B[h] * q); D[++m] = v; s += v }
        line = line sprintf(" %s %+.1f", k, s / 4)
      }
      for (i = 2; i <= m; i++) { v = D[i]; for (j = i - 1; j >= 1 && D[j] > v; j--) D[j + 1] = D[j]; D[j + 1] = v }
      med = m % 2 ? D[(m + 1) / 2] : (D[m / 2] + D[m / 2 + 1]) / 2
      printf "%-7s vs H.264 at the same QP, per clip (dB):%s\n", c, line
      printf "        median %+.1f dB  =>  EstimatePsnr line: %.1f - %.3f * qp\n", med, SHIP_A + med, SHIP_B
    }
  }' "$CSV"
echo "" ; echo "Per-encode results: $CSV"
