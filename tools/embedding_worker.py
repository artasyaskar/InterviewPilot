"""
InterviewPilot — Fast Low-RAM ONNX INT8 Embedding Worker
Model: Xenova/all-MiniLM-L6-v2-int8-onnx (384-dim, L2-normalized, pure CPU ONNX)
Dependencies: onnxruntime, tokenizers, numpy (zero PyTorch overhead)
"""

import json
import os
import sys
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

MODEL_LABEL = "Xenova/all-MiniLM-L6-v2-int8-onnx"


def resolve_model_dir():
    here = os.path.dirname(os.path.abspath(__file__))
    candidates = [
        os.path.join(os.getcwd(), "data", "models", "all-MiniLM-L6-v2-int8"),
        os.path.normpath(os.path.join(here, "..", "data", "models", "all-MiniLM-L6-v2-int8")),
    ]
    for c in candidates:
        if os.path.exists(os.path.join(c, "model_quantized.onnx")) and os.path.exists(
            os.path.join(c, "tokenizer.json")
        ):
            return c
    return candidates[0]


def load_engine():
    model_dir = resolve_model_dir()
    onnx_path = os.path.join(model_dir, "model_quantized.onnx")
    tok_path = os.path.join(model_dir, "tokenizer.json")
    if not os.path.exists(onnx_path):
        raise FileNotFoundError(f"Missing ONNX model: {onnx_path}")
    if not os.path.exists(tok_path):
        raise FileNotFoundError(f"Missing tokenizer: {tok_path}")

    tok = Tokenizer.from_file(tok_path)
    tok.enable_padding(pad_id=0, pad_token="[PAD]")
    tok.enable_truncation(max_length=256)

    opts = ort.SessionOptions()
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    session = ort.InferenceSession(onnx_path, sess_options=opts, providers=["CPUExecutionProvider"])
    input_names = {inp.name for inp in session.get_inputs()}
    return tok, session, input_names


def embed_texts(tok, session, input_names, texts):
    if not texts:
        return []
    vectors = []
    batch_size = 32
    for i in range(0, len(texts), batch_size):
        batch = [t if isinstance(t, str) and t.strip() else "empty" for t in texts[i : i + batch_size]]
        encodings = tok.encode_batch(batch)
        input_ids = np.array([e.ids for e in encodings], dtype=np.int64)
        attention_mask = np.array([e.attention_mask for e in encodings], dtype=np.int64)

        feed = {
            "input_ids": input_ids,
            "attention_mask": attention_mask,
        }
        if "token_type_ids" in input_names:
            feed["token_type_ids"] = np.zeros_like(input_ids, dtype=np.int64)

        outputs = session.run(None, feed)
        token_embeddings = outputs[0]  # [B, T, 384]

        mask = attention_mask[:, :, None].astype(np.float32)
        summed = np.sum(token_embeddings * mask, axis=1)
        counts = np.clip(np.sum(mask, axis=1), a_min=1e-9, a_max=None)
        pooled = summed / counts

        norms = np.clip(np.linalg.norm(pooled, axis=1, keepdims=True), a_min=1e-9, a_max=None)
        normalized = pooled / norms

        for row in normalized.tolist():
            vectors.append([round(x, 5) for x in row])
    return vectors


def main():
    try:
        tok, session, input_names = load_engine()
        sys.stdout.write(json.dumps({"ready": True, "model": MODEL_LABEL, "dim": 384}) + "\n")
        sys.stdout.flush()
    except Exception as e:
        sys.stdout.write(json.dumps({"ready": False, "error": str(e)}) + "\n")
        sys.stdout.flush()
        sys.exit(1)

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            cmd = req.get("cmd")
            if cmd == "ping":
                resp = {"id": req_id, "ok": True, "model": MODEL_LABEL, "dim": 384}
            elif cmd == "embed":
                vecs = embed_texts(tok, session, input_names, [req.get("text", "")])
                resp = {"id": req_id, "ok": True, "vector": vecs[0] if vecs else []}
            elif cmd == "embed_batch":
                texts = req.get("texts") or []
                vecs = embed_texts(tok, session, input_names, texts)
                resp = {"id": req_id, "ok": True, "vectors": vecs}
            else:
                resp = {"id": req_id, "ok": False, "error": f"Unknown cmd: {cmd}"}
        except Exception as e:
            resp = {"id": req_id, "ok": False, "error": str(e)}

        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
