#!/usr/bin/env python3
"""Local Whisper-compatible speech-to-text server for opencode-tg-bridge.

Two modes:
  python stt_server.py voice.ogg            # transcribe one file and exit
  python stt_server.py --port 8008          # HTTP server: POST /v1/audio/transcriptions

The HTTP endpoint is OpenAI-compatible (multipart form with `file`), so the
plugin can use it without any cloud API:

  TG_STT_URL=http://127.0.0.1:8008/v1/audio/transcriptions
  # TG_STT_API_KEY can stay empty for local server
  # TG_STT_MODEL is ignored by this server (kept for plugin compatibility)

Environment:
  STT_MODEL=small        # tiny | base | small | medium | large-v3 | local path
  STT_DEVICE=cpu         # cpu | cuda | auto
  STT_COMPUTE=int8       # int8 (cpu), float16 / int8_float16 (cuda)
  STT_LANGUAGE=          # empty = auto-detect; e.g. ru
  STT_PORT=8008

Requires: pip install faster-whisper
"""
import argparse
import json
import os
import subprocess
import tempfile
import traceback
from email.parser import BytesParser
from email.policy import default as email_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

_model = None


def get_model():
    global _model
    if _model is None:
        from faster_whisper import WhisperModel

        name = os.environ.get("STT_MODEL", "small")
        device = os.environ.get("STT_DEVICE", "cpu")
        compute = os.environ.get("STT_COMPUTE", "int8" if device == "cpu" else "float16")
        print(f"[stt] loading model={name} device={device} compute={compute}", flush=True)
        _model = WhisperModel(name, device=device, compute_type=compute)
    return _model


def decode_audio(path: str):
    """Decode any audio file to 16 kHz mono float32 PCM via ffmpeg (bypasses PyAV)."""
    ffmpeg = os.environ.get("FFMPEG_BIN", "ffmpeg")
    proc = subprocess.run(
        [
            ffmpeg, "-v", "error", "-i", path,
            "-f", "s16le", "-ac", "1", "-ar", "16000", "-",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", "replace").strip()
        raise RuntimeError(f"ffmpeg failed to decode {os.path.basename(path)}: {err[:300]}")
    import numpy as np

    return np.frombuffer(proc.stdout, dtype=np.int16).astype(np.float32) / 32768.0


def transcribe_bytes(data: bytes, filename: str = "audio.ogg") -> str:
    if not data:
        return ""
    ext = os.path.splitext(filename or "")[1] or ".ogg"
    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=ext)
    try:
        tmp.write(data)
        tmp.close()
        audio = decode_audio(tmp.name)
        if audio.size == 0:
            return ""
        lang = os.environ.get("STT_LANGUAGE", "").strip() or None
        segments, _info = get_model().transcribe(
            audio,
            language=lang,
            beam_size=5,
            condition_on_previous_text=False,
        )
        return " ".join(seg.text.strip() for seg in segments if seg.text).strip()
    finally:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass


def parse_multipart(content_type: str, body: bytes):
    """Minimal stdlib multipart/form-data parser (Python 3.13 safe, no cgi)."""
    raw = (
        b"Content-Type: "
        + content_type.encode("latin1", "replace")
        + b"\r\nMIME-Version: 1.0\r\n\r\n"
        + body
    )
    msg = BytesParser(policy=email_policy).parsebytes(raw)
    fields, files = {}, {}
    if not msg.is_multipart():
        return fields, files
    for part in msg.iter_parts():
        name = part.get_param("name", header="content-disposition")
        filename = part.get_filename()
        payload = part.get_payload(decode=True) or b""
        if filename or name == "file":
            files[name or "file"] = (filename or "audio.ogg", payload, part.get_content_type())
        elif name:
            fields[name] = payload.decode("utf-8", "replace")
    return fields, files


class ExclusiveHTTPServer(ThreadingHTTPServer):
    # Don't let two STT servers bind the same port on Windows (SO_REUSEADDR allows it).
    allow_reuse_address = False


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print("[stt]", fmt % args, flush=True)

    def _json(self, code: int, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path in ("/health", "/v1/health", "/"):
            self._json(200, {"ok": True, "model": os.environ.get("STT_MODEL", "small")})
        else:
            self._json(404, {"error": {"message": "not found"}})

    def do_POST(self):
        if not self.path.rstrip("/").endswith("/audio/transcriptions"):
            self._json(404, {"error": {"message": "not found"}})
            return
        try:
            length = int(self.headers.get("Content-Length", "0") or 0)
            body = self.rfile.read(length) if length else b""
            _fields, files = parse_multipart(self.headers.get("Content-Type", ""), body)
            if "file" not in files:
                self._json(400, {"error": {"message": "multipart field 'file' is required"}})
                return
            filename, data, _mime = files["file"]
            text = transcribe_bytes(data, filename)
            self._json(200, {"text": text})
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            self._json(500, {"error": {"message": str(exc)}})


def main():
    ap = argparse.ArgumentParser(description="Local Whisper STT for opencode-tg-bridge")
    ap.add_argument("file", nargs="?", help="audio file to transcribe; omit to run HTTP server")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=int(os.environ.get("STT_PORT", "8008")))
    args = ap.parse_args()

    if args.file:
        with open(args.file, "rb") as fh:
            data = fh.read()
        print(transcribe_bytes(data, os.path.basename(args.file)))
        return

    get_model()  # load/download before accepting requests
    server = ExclusiveHTTPServer((args.host, args.port), Handler)
    print(
        f"[stt] listening http://{args.host}:{args.port}/v1/audio/transcriptions",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
