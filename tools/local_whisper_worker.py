"""
InterviewPilot — Persistent 100% Free Local Whisper Worker (`faster-whisper` + `ctranslate2`)

Provides zero-cost, offline-capable real-time speech transcription with:
- Fast direct NumPy decoding for 16kHz PCM WAV buffers (<1ms overhead)
- Native PyAV (`av`) in-memory decoding for WebM/Opus buffers without needing external ffmpeg CLI
- Lazily loaded INT8 CTranslate2 model (`base.en` by default) + explicit `warmup` & `ping` JSON-lines commands
- Automatic silence/no-speech/low-logprob hallucination filtering
"""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import importlib.metadata
import importlib.util
import io
import json
import os
import sys
import time
import types
import urllib.error
import urllib.request
import wave
import numpy as np

os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
except Exception:
    pass


def install_pkg_resources_shim() -> bool:
    """
    setuptools >= 81 removes `pkg_resources`, which breaks `ctranslate2.__init__` on Windows
    when calling `pkg_resources.resource_filename("ctranslate2", "")`.
    Install a minimal stdlib shim BEFORE importing `faster_whisper` / `ctranslate2`.
    """
    if importlib.util.find_spec("pkg_resources") is not None or "pkg_resources" in sys.modules:
        return False

    shim = types.ModuleType("pkg_resources")

    class DistributionNotFound(Exception):
        pass

    class _DistInfo:
        def __init__(self, project_name: str, version: str):
            self.project_name = project_name
            self.version = version

    def resource_filename(package_or_requirement, resource_name: str = "") -> str:
        pkg_name = str(package_or_requirement).split("==")[0].split(">=")[0].split("<=")[0].strip()
        spec = importlib.util.find_spec(pkg_name)
        base_dir = ""
        if spec is not None:
            if spec.submodule_search_locations:
                base_dir = list(spec.submodule_search_locations)[0]
            elif spec.origin:
                base_dir = os.path.dirname(spec.origin)
        if not base_dir:
            base_dir = os.getcwd()
        return os.path.join(base_dir, resource_name) if resource_name else base_dir

    def get_distribution(dist_name: str):
        try:
            ver = importlib.metadata.version(str(dist_name))
            return _DistInfo(str(dist_name), ver)
        except importlib.metadata.PackageNotFoundError as exc:
            raise DistributionNotFound(str(dist_name)) from exc

    def parse_version(version_str: str):
        parts = []
        for token in str(version_str).replace("-", ".").split("."):
            parts.append((0, int(token)) if token.isdigit() else (1, token))
        return tuple(parts)

    shim.DistributionNotFound = DistributionNotFound
    shim.resource_filename = resource_filename
    shim.get_distribution = get_distribution
    shim.require = lambda *_args, **_kwargs: []
    shim.parse_version = parse_version
    sys.modules["pkg_resources"] = shim
    return True


PKG_RESOURCES_SHIMMED = install_pkg_resources_shim()


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def decode_wav_16k(raw_bytes: bytes):
    """Decodes standard PCM WAV bytes into mono float32 16kHz array when format is 16kHz mono/stereo int16."""
    try:
        with wave.open(io.BytesIO(raw_bytes), "rb") as wf:
            channels = wf.getnchannels()
            sample_width = wf.getsampwidth()
            sample_rate = wf.getframerate()
            frames = wf.readframes(wf.getnframes())
        if sample_width != 2 or not frames:
            return None
        samples = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
        if channels > 1:
            samples = samples.reshape(-1, channels).mean(axis=1)
        if sample_rate != 16000 and len(samples) > 1:
            target_len = max(1, int(round(len(samples) * 16000.0 / float(sample_rate))))
            x_old = np.linspace(0.0, 1.0, num=len(samples), endpoint=False)
            x_new = np.linspace(0.0, 1.0, num=target_len, endpoint=False)
            samples = np.interp(x_new, x_old, samples).astype(np.float32)
        return samples
    except Exception:
        return None


def is_model_cached(model_name: str, cache_root: str) -> bool:
    if os.path.isdir(model_name) and os.path.exists(os.path.join(model_name, "model.bin")):
        return os.path.getsize(os.path.join(model_name, "model.bin")) >= 1_000_000
    target_dir = os.path.join(cache_root, model_name.replace("/", "_"))
    for req_f in ["config.json", "tokenizer.json", "vocabulary.txt", "model.bin"]:
        p = os.path.join(target_dir, req_f)
        if not os.path.exists(p):
            return False
        if req_f == "model.bin" and os.path.getsize(p) < 1_000_000:
            return False
    return True


def ensure_local_model_dir(model_name: str, cache_root: str, allow_download: bool = True, verbose: bool = False) -> str:
    """
    Resolves/downloads faster-whisper CTranslate2 model files via resumable HTTP Range
    requests into `<cache_root>/<model_name>` so slow/interrupted links never lose progress
    and `huggingface_hub` Xet locks never hang on Windows.
    """
    if os.path.isdir(model_name) and os.path.exists(os.path.join(model_name, "model.bin")):
        return model_name

    repo_map = {
        "tiny.en": "Systran/faster-whisper-tiny.en",
        "base.en": "Systran/faster-whisper-base.en",
        "small.en": "Systran/faster-whisper-small.en",
        "tiny": "Systran/faster-whisper-tiny",
        "base": "Systran/faster-whisper-base",
        "small": "Systran/faster-whisper-small",
    }
    hf_repo = repo_map.get(model_name, f"Systran/faster-whisper-{model_name}")
    target_dir = os.path.join(cache_root, model_name.replace("/", "_"))
    os.makedirs(target_dir, exist_ok=True)

    required_files = ["config.json", "tokenizer.json", "vocabulary.txt", "model.bin"]
    optional_files = ["preprocessor_config.json"]

    if is_model_cached(model_name, cache_root):
        return target_dir
    if not allow_download:
        raise RuntimeError(
            f"LOCAL_MODEL_NOT_CACHED: Local model '{model_name}' not cached yet (run 'npm run setup:whisper')."
        )

    mirrors = [
        f"https://huggingface.co/{hf_repo}/resolve/main",
        f"https://hf-mirror.com/{hf_repo}/resolve/main",
    ]

    for fname in required_files + optional_files:
        dest = os.path.join(target_dir, fname)
        if os.path.exists(dest) and (fname != "model.bin" or os.path.getsize(dest) >= 1_000_000):
            continue
        is_optional = fname in optional_files
        downloaded = False
        last_err = None
        for base_url in mirrors:
            url = f"{base_url}/{fname}"
            tmp_dest = f"{dest}.tmp"
            try:
                existing_bytes = os.path.getsize(tmp_dest) if os.path.exists(tmp_dest) else 0
                headers = {"User-Agent": "InterviewPilot/1.0"}
                if existing_bytes > 0:
                    headers["Range"] = f"bytes={existing_bytes}-"
                req = urllib.request.Request(url, headers=headers)
                with urllib.request.urlopen(req, timeout=45) as resp:
                    status = getattr(resp, "status", 200)
                    total_len = None
                    if resp.headers.get("Content-Range"):
                        try:
                            total_len = int(str(resp.headers.get("Content-Range")).split("/")[-1])
                        except Exception:
                            total_len = None
                    elif resp.headers.get("Content-Length"):
                        cl = int(resp.headers.get("Content-Length"))
                        total_len = existing_bytes + cl if status == 206 else cl
                    mode = "ab" if status == 206 and existing_bytes > 0 else "wb"
                    written = existing_bytes if mode == "ab" else 0
                    last_pct = -1
                    with open(tmp_dest, mode) as out_f:
                        while True:
                            chunk = resp.read(65_536)
                            if not chunk:
                                break
                            out_f.write(chunk)
                            out_f.flush()
                            written += len(chunk)
                            if verbose and total_len and total_len > 1_000_000:
                                pct = int((written * 100) / total_len)
                                if pct >= last_pct + 5 or pct == 100:
                                    last_pct = pct
                                    sys.stderr.write(f"\r[LocalWhisper] Downloading {model_name}/{fname}: {pct}% ({written // (1024*1024)}/{total_len // (1024*1024)} MB)")
                                    sys.stderr.flush()
                    if verbose and total_len and total_len > 1_000_000:
                        sys.stderr.write("\n")
                if os.path.getsize(tmp_dest) > 0:
                    os.replace(tmp_dest, dest)
                    downloaded = True
                    break
            except urllib.error.HTTPError as http_err:
                last_err = http_err
                if http_err.code == 416 and os.path.exists(tmp_dest) and os.path.getsize(tmp_dest) > 0:
                    os.replace(tmp_dest, dest)
                    downloaded = True
                    break
                if http_err.code == 404 and is_optional:
                    if os.path.exists(tmp_dest):
                        os.remove(tmp_dest)
                    downloaded = True
                    break
            except Exception as err:
                last_err = err
        if not downloaded and not is_optional:
            raise RuntimeError(f"Failed downloading '{fname}' for {hf_repo}: {last_err}")

    return target_dir


def main():
    default_model_dir = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "whisper_models"
    )
    parser = argparse.ArgumentParser(description="Persistent local faster-whisper worker")
    parser.add_argument("--model", type=str, default="tiny.en")
    parser.add_argument("--model-dir", type=str, default=default_model_dir)
    parser.add_argument("--compute-type", type=str, default="int8")
    parser.add_argument("--cpu-threads", type=int, default=4)
    parser.add_argument("--eager-load", action="store_true")
    parser.add_argument("--download", action="store_true", help="Resumably download & verify local model then exit")
    args = parser.parse_args()

    if args.download:
        try:
            local_dir = ensure_local_model_dir(args.model, args.model_dir, allow_download=True, verbose=True)
            from faster_whisper import WhisperModel
            WhisperModel(local_dir, device="cpu", compute_type=args.compute_type, cpu_threads=max(1, int(args.cpu_threads)), local_files_only=True)
            emit({"ok": True, "model": args.model, "modelDir": local_dir, "cached": True})
            return
        except Exception as exc:
            emit({"ok": False, "model": args.model, "error": str(exc)})
            sys.exit(1)

    model_instance = None

    def ensure_model_loaded(allow_download: bool = False):
        nonlocal model_instance
        if model_instance is not None:
            return model_instance, 0
        t0 = time.monotonic()
        # Check cache on disk BEFORE heavy faster_whisper/ctranslate2 import so uncached live turns fail over in <5ms!
        local_dir = ensure_local_model_dir(args.model, args.model_dir, allow_download=allow_download)
        from faster_whisper import WhisperModel

        model_instance = WhisperModel(
            local_dir,
            device="cpu",
            compute_type=args.compute_type,
            cpu_threads=max(1, int(args.cpu_threads)),
            local_files_only=True,
        )
        load_ms = int(round((time.monotonic() - t0) * 1000.0))
        return model_instance, load_ms

    if args.eager_load:
        try:
            ensure_model_loaded()
        except Exception as exc:
            emit(
                {
                    "type": "error",
                    "backend": "faster_whisper",
                    "error": f"Failed eager-loading local Whisper model '{args.model}': {exc}",
                }
            )
            sys.exit(1)

    emit(
        {
            "type": "ready",
            "backend": "faster_whisper",
            "model": args.model,
            "computeType": args.compute_type,
            "loaded": model_instance is not None,
        }
    )

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            cmd = req.get("cmd", "transcribe")

            if cmd == "shutdown":
                emit({"id": req_id, "ok": True, "shutdown": True})
                break

            if cmd == "ping":
                emit(
                    {
                        "id": req_id,
                        "ok": True,
                        "pong": True,
                        "backend": "faster_whisper",
                        "model": args.model,
                        "loaded": model_instance is not None,
                        "cached": is_model_cached(args.model, args.model_dir),
                        "pkgResourcesShimmed": PKG_RESOURCES_SHIMMED,
                    }
                )
                continue

            if cmd == "warmup":
                _, load_ms = ensure_model_loaded(allow_download=True)
                emit(
                    {
                        "id": req_id,
                        "ok": True,
                        "loaded": True,
                        "loadMs": load_ms,
                        "model": args.model,
                    }
                )
                continue

            if cmd == "transcribe":
                t0 = time.monotonic()
                audio_b64 = req.get("audio_base64", "")
                if not audio_b64:
                    emit({"id": req_id, "ok": True, "text": "", "segments": [], "language": "en", "elapsedMs": 0})
                    continue

                raw_bytes = base64.b64decode(audio_b64)
                model, _ = ensure_model_loaded(allow_download=False)

                fmt = str(req.get("format", "")).lower()
                audio_input = None
                if fmt == "wav" or (len(raw_bytes) >= 12 and raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WAVE"):
                    audio_input = decode_wav_16k(raw_bytes)
                if audio_input is None:
                    audio_input = io.BytesIO(raw_bytes)

                lang_mode = str(req.get("language", "en")).lower()
                prompt = str(req.get("prompt", "") or "")
                transcribe_kwargs = {
                    "beam_size": 1,
                    "vad_filter": True,
                    "vad_parameters": {"min_silence_duration_ms": 300},
                    "condition_on_previous_text": False,
                }
                if prompt:
                    transcribe_kwargs["initial_prompt"] = prompt
                if lang_mode != "auto":
                    transcribe_kwargs["language"] = "en" if args.model.endswith(".en") else lang_mode

                segments_gen, info = model.transcribe(audio_input, **transcribe_kwargs)
                kept_segments = []
                raw_segments = []
                for seg in segments_gen:
                    raw_segments.append(seg)
                    no_speech = float(getattr(seg, "no_speech_prob", 0.0) or 0.0)
                    avg_lp = float(getattr(seg, "avg_logprob", 0.0) or 0.0)
                    txt = str(getattr(seg, "text", "") or "").strip()
                    if not txt:
                        continue
                    if no_speech >= 0.72:
                        continue
                    if len(txt) < 48 and avg_lp < -1.05:
                        continue
                    kept_segments.append(
                        {
                            "text": txt,
                            "start": round(float(getattr(seg, "start", 0.0) or 0.0), 3),
                            "end": round(float(getattr(seg, "end", 0.0) or 0.0), 3),
                            "confidence": round(avg_lp, 4),
                        }
                    )

                joined_text = " ".join(s["text"] for s in kept_segments).strip()
                elapsed_ms = int(round((time.monotonic() - t0) * 1000.0))
                emit(
                    {
                        "id": req_id,
                        "ok": True,
                        "text": joined_text,
                        "language": getattr(info, "language", "en") or "en",
                        "segments": kept_segments,
                        "rawSegmentCount": len(raw_segments),
                        "elapsedMs": elapsed_ms,
                        "modelUsed": f"local:{args.model}",
                    }
                )
                continue

            emit({"id": req_id, "ok": False, "error": f"Unknown command '{cmd}'"})
        except Exception as exc:
            emit({"id": req_id, "ok": False, "error": str(exc)})


if __name__ == "__main__":
    main()
