Place a Windows `ffmpeg.exe` (built with libsrt) here before building to embed the FFmpeg engine.
CI downloads one automatically (from the `imageio-ffmpeg` Windows wheel on PyPI, GPL build with libsrt and libx264).
Without it the app still builds; SRT then falls back to VLC.
