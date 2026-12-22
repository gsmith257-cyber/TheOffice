"""The production embedder: the open-weight model the operator binds, run inside this worker from a read-only model
directory whose files it checks by SHA-256 before it loads them (docs/spec/09-memory.md#search, owner decision O-15).

The directory holds manifest.json and exactly the files it lists, model.onnx and tokenizer.json among them:

    {"model": "<name>", "dim": 384, "pooling": "mean", "normalize": "l2", "max_tokens": 512,
     "files": {"model.onnx": "<sha256>", "tokenizer.json": "<sha256>"}}

The deploy passes manifest.json's own SHA-256, from the deploy-time registry's binding, as --model-sha256. A manifest
whose SHA-256 differs is refused before any of its fields is read, so whoever can write the share cannot replace the
manifest and its files together. Then a file missing, a file whose SHA-256 differs, a file the manifest does not list,
or a model whose output is not `dim` wide raises ModelDirError naming the file, and server.py refuses to start with it.

The operator writes the manifest on their own machine, before the upload (F5, L117 D-2 a):

    python packages/brain/model.py --write-manifest <dir> --model <name> --dim <n> --pooling mean|cls --max-tokens <n>

It lists every file in <dir> with its SHA-256, writes manifest.json, and starts the model as the worker does: the same
file checks, the inputs, the output's shape and its width. It prints embeddingModelSha256=<hex>, manifest.json's
SHA-256, which infra/brain's embeddingModelSha256 binds. A check that fails removes the manifest and exits 1, naming it.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from dataclasses import dataclass

import faiss
import numpy as np
import onnxruntime
from tokenizers import Tokenizer

MANIFEST = "manifest.json"
REQUIRED = {"model.onnx", "tokenizer.json"}
INPUTS = {"input_ids", "attention_mask", "token_type_ids"}
SHA256 = re.compile(r"^[0-9a-f]{64}$")
BATCH = 32


class ModelDirError(Exception):
    """The model directory is not the one its manifest describes. The message names the file."""


@dataclass(frozen=True)
class Manifest:
    model: str
    dim: int
    pooling: str
    max_tokens: int
    files: dict[str, str]


def read_manifest(directory: str, sha256: str) -> Manifest:
    try:
        with open(os.path.join(directory, MANIFEST), "rb") as f:
            data = f.read()
    except OSError as e:
        raise ModelDirError(f"{MANIFEST}: {e}") from None
    if hashlib.sha256(data).hexdigest() != sha256:
        raise ModelDirError(f"{MANIFEST}: its SHA-256 is not the one --model-sha256 gives")
    try:
        m = json.loads(data)
    except ValueError as e:
        raise ModelDirError(f"{MANIFEST}: {e}") from None
    if not (
        isinstance(m, dict)
        and set(m) == {"model", "dim", "pooling", "normalize", "max_tokens", "files"}
        and isinstance(m["model"], str)
        and m["model"]
        and type(m["dim"]) is int
        and m["dim"] > 0
        and m["pooling"] in ("mean", "cls")
        and m["normalize"] == "l2"
        and type(m["max_tokens"]) is int
        and m["max_tokens"] > 0
        and isinstance(m["files"], dict)
        and REQUIRED <= set(m["files"])
        and all(isinstance(h, str) and SHA256.match(h) and os.path.basename(n) == n != MANIFEST for n, h in m["files"].items())
    ):
        raise ModelDirError(
            f"{MANIFEST}: it needs exactly model, dim, pooling (mean or cls), normalize (l2), max_tokens, and files, "
            "which maps model.onnx, tokenizer.json and any other file in the directory to its SHA-256"
        )
    return Manifest(m["model"], m["dim"], m["pooling"], m["max_tokens"], m["files"])


def digest(path: str) -> str:
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def check_files(directory: str, manifest: Manifest) -> None:
    extra = sorted(set(os.listdir(directory)) - set(manifest.files) - {MANIFEST})
    if extra:
        raise ModelDirError(f"{', '.join(extra)}: not listed in {MANIFEST}")
    for name, want in sorted(manifest.files.items()):
        path = os.path.join(directory, name)
        if not os.path.isfile(path):
            raise ModelDirError(f"{name}: missing")
        if digest(path) != want:
            raise ModelDirError(f"{name}: its SHA-256 is not the one {MANIFEST} lists")


class ModelEmbedder:
    """The Embedder port on the bound model: tokenize a batch, run the ONNX session, pool its token vectors by the
    manifest's rule, then L2-normalize, because the flat index is inner product over unit vectors."""

    def __init__(self, directory: str, manifest_sha256: str):
        manifest = read_manifest(directory, manifest_sha256)
        check_files(directory, manifest)
        self.dim, self.pooling = manifest.dim, manifest.pooling
        self.tokenizer = Tokenizer.from_file(os.path.join(directory, "tokenizer.json"))
        self.tokenizer.enable_truncation(manifest.max_tokens)
        if self.tokenizer.padding is None:
            self.tokenizer.enable_padding()
        self.session = onnxruntime.InferenceSession(os.path.join(directory, "model.onnx"), providers=["CPUExecutionProvider"])
        self.inputs = [i.name for i in self.session.get_inputs()]
        if unknown := set(self.inputs) - INPUTS:
            raise ModelDirError(f"model.onnx: inputs {sorted(unknown)} are not among {sorted(INPUTS)}")
        if len(self.session.get_outputs()[0].shape) != 3:
            raise ModelDirError("model.onnx: its first output must be token vectors, shaped [batch, tokens, dim]")
        if (width := self.pooled(["dimension check"]).shape[1]) != self.dim:
            raise ModelDirError(f"model.onnx: its output is {width} wide, and {MANIFEST} says dim {self.dim}")

    def pooled(self, texts: list[str]) -> np.ndarray:
        encodings = self.tokenizer.encode_batch(texts)
        mask = np.array([e.attention_mask for e in encodings], dtype="int64")
        feed = {
            "input_ids": np.array([e.ids for e in encodings], dtype="int64"),
            "attention_mask": mask,
            "token_type_ids": np.array([e.type_ids for e in encodings], dtype="int64"),
        }
        tokens = self.session.run(None, {name: feed[name] for name in self.inputs})[0]
        if self.pooling == "cls":
            return tokens[:, 0]
        return (tokens * mask[:, :, None]).sum(axis=1) / np.maximum(mask.sum(axis=1, keepdims=True), 1)

    def embed(self, texts: list[str]) -> np.ndarray:
        out = np.zeros((len(texts), self.dim), dtype="float32")
        for i in range(0, len(texts), BATCH):
            out[i : i + BATCH] = self.pooled(texts[i : i + BATCH])
        faiss.normalize_L2(out)
        return out


def write_manifest(directory: str, model: str, dim: int, pooling: str, max_tokens: int) -> str:
    """Writes the manifest of every file in `directory`, starts the model on it as the worker does, and returns its
    SHA-256. A refused start removes the manifest, so the folder never holds one the worker would refuse."""
    names = sorted(set(os.listdir(directory)) - {MANIFEST})
    if not_files := [n for n in names if not os.path.isfile(os.path.join(directory, n))]:
        raise ModelDirError(f"{', '.join(not_files)}: not a file")
    files = {n: digest(os.path.join(directory, n)) for n in names}
    manifest = {"model": model, "dim": dim, "pooling": pooling, "normalize": "l2", "max_tokens": max_tokens, "files": files}
    path = os.path.join(directory, MANIFEST)
    with open(path, "w") as f:
        f.write(json.dumps(manifest, indent=2) + "\n")
    sha = digest(path)
    try:
        ModelEmbedder(directory, sha)
    except ModelDirError:
        os.remove(path)
        raise
    return sha


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(prog="model.py", description="Write a model folder's manifest.json and check that the brain worker starts on it.")
    p.add_argument("--write-manifest", required=True, metavar="<dir>")
    p.add_argument("--model", required=True)
    p.add_argument("--dim", type=int, required=True)
    p.add_argument("--pooling", choices=["mean", "cls"], required=True)
    p.add_argument("--max-tokens", type=int, required=True)
    a = p.parse_args(argv)
    try:
        sha = write_manifest(a.write_manifest, a.model, a.dim, a.pooling, a.max_tokens)
    except ModelDirError as e:
        print(f"refused: {e}", file=sys.stderr)
        return 1
    print(f"embeddingModelSha256={sha}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
