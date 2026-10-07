"""
InterviewPilot — Windows WASAPI System Audio Loopback Capture (Channel A: Interviewer)

Captures real-time Windows system playback output (speakers/headphones) via
PyAudioWPatch WASAPI Loopback, applies RMS energy VAD with pre-roll + rolling overlap,
resamples to 16kHz mono WAV, tracks monotonic timestamps & sequence numbers, and emits
JSON-lines over stdout for Whisper transcription.

STRICT PROVENANCE GUARANTEE:
This worker NEVER falls back silently to a microphone input. If no verified WASAPI
loopback playback endpoint is available, it emits an explicit error and exits non-zero.
"""

import argparse
import base64
from collections import deque
import io
import json
import signal
import sys
import time
import wave
import numpy as np

RUNNING = True


def _handle_signal(_sig, _frame):
    global RUNNING
    RUNNING = False


signal.signal(signal.SIGINT, _handle_signal)
signal.signal(signal.SIGTERM, _handle_signal)


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def to_mono_16k(pcm_float: np.ndarray, channels: int, src_rate: int) -> np.ndarray:
    if channels > 1:
        pcm_float = pcm_float.reshape(-1, channels).mean(axis=1)
    else:
        pcm_float = pcm_float.reshape(-1)

    if src_rate != 16000 and len(pcm_float) > 1:
        target_len = max(1, int(round(len(pcm_float) * 16000.0 / src_rate)))
        x_old = np.linspace(0.0, 1.0, num=len(pcm_float), endpoint=False)
        x_new = np.linspace(0.0, 1.0, num=target_len, endpoint=False)
        pcm_float = np.interp(x_new, x_old, pcm_float)

    clipped = np.clip(pcm_float, -1.0, 1.0)
    return (clipped * 32767.0).astype(np.int16)


def encode_wav_16k(samples_i16: np.ndarray) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(samples_i16.tobytes())
    return buf.getvalue()


def list_devices():
    try:
        import pyaudiowpatch as pa

        p = pa.PyAudio()
        devices = []
        loopback_devices = []
        loopback_default = None
        try:
            loopback_default = p.get_default_wasapi_loopback()
        except Exception:
            loopback_default = None

        for i in range(p.get_device_count()):
            info = p.get_device_info_by_index(i)
            is_lb = bool(info.get("isLoopbackDevice", False))
            if is_lb or info.get("maxInputChannels", 0) > 0:
                entry = {
                    "index": int(info["index"]),
                    "name": str(info["name"]),
                    "isLoopback": is_lb,
                    "channels": int(info.get("maxInputChannels", 2)),
                    "sampleRate": int(info.get("defaultSampleRate", 48000)),
                }
                devices.append(entry)
                if is_lb:
                    loopback_devices.append(entry)
        p.terminate()

        if not loopback_devices and not loopback_default:
            emit(
                {
                    "ok": False,
                    "backend": "unavailable",
                    "code": "NO_WASAPI_LOOPBACK",
                    "defaultLoopbackIndex": None,
                    "defaultLoopbackName": "",
                    "devices": devices,
                    "loopbackDevices": [],
                    "error": "No Windows WASAPI loopback playback device available.",
                }
            )
            return

        emit(
            {
                "ok": True,
                "backend": "wasapi_loopback",
                "defaultLoopbackIndex": int(loopback_default["index"]) if loopback_default else None,
                "defaultLoopbackName": str(loopback_default["name"]) if loopback_default else "",
                "devices": devices,
                "loopbackDevices": loopback_devices,
            }
        )
    except Exception as e:
        emit(
            {
                "ok": False,
                "backend": "unavailable",
                "code": "PYAUDIO_WASAPI_ERROR",
                "defaultLoopbackIndex": None,
                "defaultLoopbackName": "",
                "devices": [],
                "loopbackDevices": [],
                "error": f"PyAudioWPatch WASAPI loopback unavailable: {e}",
            }
        )


def open_wasapi_loopback_stream(pa_mod, p, requested_index=None):
    if requested_index is not None:
        dev = p.get_device_info_by_index(int(requested_index))
        if not bool(dev.get("isLoopbackDevice", False)):
            raise RuntimeError(
                f"Device index {requested_index} ('{dev.get('name', 'unknown')}') is not a WASAPI loopback endpoint."
            )
    else:
        dev = p.get_default_wasapi_loopback()

    dev_index = int(dev["index"])
    channels = max(1, int(dev.get("maxInputChannels", 2)))
    rate = int(dev.get("defaultSampleRate", 48000))
    frames_per_buf = max(256, int(rate * 0.08))  # ~80ms frames
    dev_name = str(dev["name"])

    stream = p.open(
        format=pa_mod.paInt16,
        channels=channels,
        rate=rate,
        input=True,
        input_device_index=dev_index,
        frames_per_buffer=frames_per_buf,
    )
    return dev_index, dev_name, channels, rate, frames_per_buf, stream


def run_capture(
    requested_index=None,
    rms_threshold=0.012,
    min_speech_sec=0.35,
    silence_hangover_sec=0.70,
    max_segment_sec=4.5,
    overlap_sec=0.25,
    simulate_unavailable=False,
):
    if simulate_unavailable:
        emit(
            {
                "type": "error",
                "backend": "unavailable",
                "code": "SIMULATED_UNAVAILABLE",
                "error": "WASAPI loopback unavailable (simulated failure — no mic fallback).",
            }
        )
        sys.exit(1)

    overlap_samples_target = max(0, int(round(overlap_sec * 16000.0)))
    preroll_chunks = deque(maxlen=max(1, int(round(overlap_sec / 0.08)) + 1))

    speech_chunks = []
    speech_samples = 0
    is_speaking = False
    last_voice_time = 0.0
    last_level_emit = 0.0
    segment_start_epoch_ms = 0
    segment_start_mono_ms = 0
    segment_rms_peak = 0.0
    segment_seq = 0
    dropped_frames = 0
    active_device_name = ""
    active_device_index = None

    def flush_segment(end_reason: str, carry_overlap: bool = False):
        nonlocal speech_chunks, speech_samples, is_speaking, segment_rms_peak, segment_seq
        nonlocal segment_start_epoch_ms, segment_start_mono_ms

        if not speech_chunks:
            is_speaking = False
            speech_samples = 0
            segment_rms_peak = 0.0
            return

        dur_sec = speech_samples / 16000.0
        combined = np.concatenate(speech_chunks)
        now_mono_ms = int(round(time.monotonic() * 1000.0))
        now_epoch_ms = int(time.time() * 1000)

        if dur_sec >= min_speech_sec:
            segment_seq += 1
            wav_bytes = encode_wav_16k(combined)
            emit(
                {
                    "type": "segment",
                    "channel": "interviewer_loopback",
                    "backend": "wasapi_loopback",
                    "segmentSeq": segment_seq,
                    "endReason": end_reason,
                    "deviceIndex": active_device_index,
                    "deviceName": active_device_name,
                    "capturedStartMs": segment_start_epoch_ms or (now_epoch_ms - int(dur_sec * 1000)),
                    "capturedEndMs": now_epoch_ms,
                    "monotonicStartMs": segment_start_mono_ms or max(0, now_mono_ms - int(dur_sec * 1000)),
                    "monotonicEndMs": now_mono_ms,
                    "rmsPeak": round(float(segment_rms_peak), 5),
                    "duration_ms": int(round(len(combined) * 1000.0 / 16000.0)),
                    "droppedFrames": dropped_frames,
                    "wav_base64": base64.b64encode(wav_bytes).decode("ascii"),
                }
            )

        if carry_overlap and overlap_samples_target > 0 and len(combined) > overlap_samples_target:
            tail = combined[-overlap_samples_target:]
            speech_chunks = [tail]
            speech_samples = len(tail)
            overlap_ms = int(round(len(tail) * 1000.0 / 16000.0))
            segment_start_epoch_ms = now_epoch_ms - overlap_ms
            segment_start_mono_ms = max(0, now_mono_ms - overlap_ms)
            is_speaking = True
        else:
            speech_chunks = []
            speech_samples = 0
            segment_rms_peak = 0.0
            is_speaking = False

    def process_frame(pcm_16k: np.ndarray, rms: float):
        nonlocal speech_chunks, speech_samples, is_speaking, last_voice_time, last_level_emit
        nonlocal segment_start_epoch_ms, segment_start_mono_ms, segment_rms_peak

        now = time.monotonic()
        now_mono_ms = int(round(now * 1000.0))
        now_epoch_ms = int(time.time() * 1000)

        if now - last_level_emit >= 0.125:
            last_level_emit = now
            emit(
                {
                    "type": "level",
                    "rms": round(float(rms), 5),
                    "vad": "speech" if is_speaking or rms >= rms_threshold else "silence",
                    "monotonicMs": now_mono_ms,
                }
            )

        if rms >= rms_threshold:
            if not is_speaking:
                is_speaking = True
                pre = list(preroll_chunks)
                preroll_chunks.clear()
                speech_chunks = pre + [pcm_16k]
                speech_samples = sum(len(c) for c in speech_chunks)
                pre_ms = int(round(speech_samples * 1000.0 / 16000.0))
                segment_start_epoch_ms = now_epoch_ms - pre_ms
                segment_start_mono_ms = max(0, now_mono_ms - pre_ms)
                segment_rms_peak = float(rms)
            else:
                speech_chunks.append(pcm_16k)
                speech_samples += len(pcm_16k)
                if rms > segment_rms_peak:
                    segment_rms_peak = float(rms)
            last_voice_time = now

            # Enforce max_segment_sec even during continuous uninterrupted speech!
            dur_sec = speech_samples / 16000.0
            if dur_sec >= max_segment_sec:
                flush_segment("max_duration", carry_overlap=True)
        else:
            if is_speaking:
                speech_chunks.append(pcm_16k)
                speech_samples += len(pcm_16k)
                silence_elapsed = now - last_voice_time
                dur_sec = speech_samples / 16000.0
                if dur_sec >= max_segment_sec:
                    flush_segment("max_duration", carry_overlap=True)
                elif silence_elapsed >= silence_hangover_sec:
                    flush_segment("silence", carry_overlap=False)
            else:
                preroll_chunks.append(pcm_16k)

    try:
        import pyaudiowpatch as pa
    except Exception as imp_err:
        emit(
            {
                "type": "error",
                "backend": "unavailable",
                "code": "PYAUDIO_MISSING",
                "error": f"PyAudioWPatch unavailable (no microphone fallback): {imp_err}",
            }
        )
        sys.exit(1)

    p = None
    stream = None
    try:
        p = pa.PyAudio()
        dev_index, dev_name, channels, rate, frames_per_buf, stream = open_wasapi_loopback_stream(
            pa, p, requested_index
        )
        active_device_index = dev_index
        active_device_name = dev_name
        last_device_poll = time.monotonic()

        emit(
            {
                "type": "ready",
                "backend": "wasapi_loopback",
                "channel": "interviewer_loopback",
                "deviceIndex": dev_index,
                "deviceName": dev_name,
                "sampleRate": rate,
                "channels": channels,
                "readyMonotonicMs": int(round(time.monotonic() * 1000.0)),
            }
        )

        while RUNNING:
            try:
                raw = stream.read(frames_per_buf, exception_on_overflow=False)
            except Exception as read_err:
                dropped_frames += 1
                flush_segment("device_change", carry_overlap=False)
                emit(
                    {
                        "type": "device_changed",
                        "previousDevice": active_device_name,
                        "newDevice": "",
                        "reason": f"Stream read error ({read_err}) — reinitializing default loopback",
                    }
                )
                try:
                    stream.stop_stream()
                    stream.close()
                except Exception:
                    pass
                p.terminate()
                time.sleep(0.35)
                p = pa.PyAudio()
                dev_index, dev_name, channels, rate, frames_per_buf, stream = open_wasapi_loopback_stream(
                    pa, p, requested_index
                )
                active_device_index = dev_index
                active_device_name = dev_name
                emit(
                    {
                        "type": "ready",
                        "backend": "wasapi_loopback",
                        "channel": "interviewer_loopback",
                        "deviceIndex": dev_index,
                        "deviceName": dev_name,
                        "sampleRate": rate,
                        "channels": channels,
                        "readyMonotonicMs": int(round(time.monotonic() * 1000.0)),
                    }
                )
                continue

            arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
            if len(arr) == 0:
                continue
            rms = float(np.sqrt(np.mean(arr * arr)))
            mono_16k = to_mono_16k(arr, channels, rate)
            process_frame(mono_16k, rms)

            # Poll periodically when idle on auto default device to catch Windows default playback switches
            now_mono = time.monotonic()
            if requested_index is None and not is_speaking and (now_mono - last_device_poll) >= 2.5:
                last_device_poll = now_mono
                probe_p = None
                try:
                    probe_p = pa.PyAudio()
                    cur_default = probe_p.get_default_wasapi_loopback()
                    cur_idx = int(cur_default["index"])
                    cur_name = str(cur_default["name"])
                    if cur_idx != active_device_index or cur_name != active_device_name:
                        prev_name = active_device_name
                        try:
                            stream.stop_stream()
                            stream.close()
                        except Exception:
                            pass
                        p.terminate()
                        p = pa.PyAudio()
                        dev_index, dev_name, channels, rate, frames_per_buf, stream = open_wasapi_loopback_stream(
                            pa, p, None
                        )
                        active_device_index = dev_index
                        active_device_name = dev_name
                        emit(
                            {
                                "type": "device_changed",
                                "previousDevice": prev_name,
                                "newDevice": dev_name,
                                "reason": "Windows default playback endpoint changed",
                            }
                        )
                        emit(
                            {
                                "type": "ready",
                                "backend": "wasapi_loopback",
                                "channel": "interviewer_loopback",
                                "deviceIndex": dev_index,
                                "deviceName": dev_name,
                                "sampleRate": rate,
                                "channels": channels,
                                "readyMonotonicMs": int(round(time.monotonic() * 1000.0)),
                            }
                        )
                except Exception:
                    pass
                finally:
                    if probe_p is not None:
                        try:
                            probe_p.terminate()
                        except Exception:
                            pass

        flush_segment("shutdown", carry_overlap=False)
    except Exception as fatal_err:
        emit(
            {
                "type": "error",
                "backend": "unavailable",
                "code": "NO_WASAPI_LOOPBACK",
                "error": f"WASAPI loopback unavailable (never falling back to mic): {fatal_err}",
            }
        )
        sys.exit(1)
    finally:
        if stream is not None:
            try:
                stream.stop_stream()
                stream.close()
            except Exception:
                pass
        if p is not None:
            try:
                p.terminate()
            except Exception:
                pass


def main():
    parser = argparse.ArgumentParser(description="InterviewPilot WASAPI Loopback Capture")
    parser.add_argument("--list-devices", action="store_true")
    parser.add_argument("--capture", action="store_true")
    parser.add_argument("--device", type=int, default=None)
    parser.add_argument("--rms-threshold", type=float, default=0.012)
    parser.add_argument("--min-speech-sec", type=float, default=0.35)
    parser.add_argument("--silence-hangover", type=float, default=0.70)
    parser.add_argument("--max-segment-sec", type=float, default=4.5)
    parser.add_argument("--overlap-sec", type=float, default=0.25)
    parser.add_argument("--simulate-unavailable", action="store_true")
    args = parser.parse_args()

    if args.list_devices:
        list_devices()
    elif args.capture:
        run_capture(
            requested_index=args.device,
            rms_threshold=args.rms_threshold,
            min_speech_sec=args.min_speech_sec,
            silence_hangover_sec=args.silence_hangover,
            max_segment_sec=args.max_segment_sec,
            overlap_sec=args.overlap_sec,
            simulate_unavailable=args.simulate_unavailable,
        )
    else:
        list_devices()


if __name__ == "__main__":
    main()
