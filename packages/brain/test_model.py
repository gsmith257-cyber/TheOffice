"""The model embedder's tests (docs/spec/09-memory.md#search). Each test builds a tiny ONNX model and its tokenizer in a
temporary directory, so no model is downloaded or committed. Run from the repository root with the venv that also has
requirements-test.txt:

    .venv/bin/python -m unittest discover -s packages/brain -p 'test_*.py'
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import urllib.request
from pathlib import Path

import numpy as np
from onnx import TensorProto, helper, numpy_helper, save_model
from tokenizers import Tokenizer
from tokenizers.models import WordLevel
from tokenizers.normalizers import Lowercase
from tokenizers.pre_tokenizers import Whitespace

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from model import ModelDirError, ModelEmbedder  # noqa: E402
from test_brain import AUTHOR, Repo, claim  # noqa: E402

DIM = 4
WEIGHT = np.float32(3.0).tobytes()
# Each known word points along one axis. "chargeback" shares the refund axis, but no claim holds the word, so only the
# model, not the keyword index, can lead a search for it to the refund claim.
AXES = {"refund": 0, "refunds": 0, "chargeback": 0, "candle": 1, "candles": 1, "wholesale": 1, "annual": 2, "discount": 2, "shipping": 3}


def model_dir(where: str, dim: int = DIM, input_name: str = "input_ids") -> str:
    """A model directory: a WordLevel tokenizer, an ONNX graph that maps each token id to its row of a fixed table, and
    the manifest with both files' SHA-256. `dim` is what the manifest claims; the model's output is DIM wide.
    `input_name` names the graph's input, as an export names it."""
    os.makedirs(where)
    vocab = {"[PAD]": 0, "[UNK]": 1, **{w: i + 2 for i, w in enumerate(AXES)}}
    tokenizer = Tokenizer(WordLevel(vocab, unk_token="[UNK]"))
    tokenizer.normalizer = Lowercase()
    tokenizer.pre_tokenizer = Whitespace()
    tokenizer.save(os.path.join(where, "tokenizer.json"))
    table = np.zeros((len(vocab), DIM), dtype="float32")
    for word, axis in AXES.items():
        table[vocab[word], axis] = 3.0
    graph = helper.make_graph(
        [helper.make_node("Gather", ["table", input_name], ["token_vectors"])],
        "fixture",
        [helper.make_tensor_value_info(input_name, TensorProto.INT64, ["batch", "tokens"])],
        [helper.make_tensor_value_info("token_vectors", TensorProto.FLOAT, ["batch", "tokens", DIM])],
        [numpy_helper.from_array(table, "table")],
    )
    onnx_model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    onnx_model.ir_version = 10
    save_model(onnx_model, os.path.join(where, "model.onnx"))
    files = {n: hashlib.sha256(Path(where, n).read_bytes()).hexdigest() for n in ("model.onnx", "tokenizer.json")}
    manifest = {"model": "fixture", "dim": dim, "pooling": "mean", "normalize": "l2", "max_tokens": 64, "files": files}
    Path(where, "manifest.json").write_text(json.dumps(manifest))
    return where


def manifest_sha256(where: str) -> str:
    """What the deploy passes as --model-sha256: the SHA-256 of the directory's manifest.json."""
    return hashlib.sha256(Path(where, "manifest.json").read_bytes()).hexdigest()


class Temp(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="brain-model-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.dir = model_dir(os.path.join(self.tmp, "model"))
        self.sha = manifest_sha256(self.dir)


class Embedding(Temp):
    def test_vectors_are_mean_pooled_and_normalized(self) -> None:
        vectors = ModelEmbedder(self.dir, self.sha).embed(["Refund refund candle", "shipping", *["refunds"] * 40])
        self.assertEqual(vectors.shape, (42, DIM))
        # Two tokens on the refund axis and one on the candle axis: their mean is (2, 1, 0, 0), then unit length.
        np.testing.assert_allclose(vectors[0], np.array([2, 1, 0, 0]) / np.sqrt(5), atol=1e-6)
        np.testing.assert_allclose(vectors[1], [0, 0, 0, 1], atol=1e-6)
        np.testing.assert_allclose(vectors[41], [1, 0, 0, 0], atol=1e-6, err_msg="a text past the first batch")


class Refusal(Temp):
    def refusal(self) -> str:
        with self.assertRaises(ModelDirError) as e:
            ModelEmbedder(self.dir, self.sha)
        return str(e.exception)

    def test_a_changed_byte_is_refused(self) -> None:
        path = Path(self.dir, "model.onnx")
        data = path.read_bytes()
        path.write_bytes(data.replace(WEIGHT, np.float32(4.0).tobytes(), 1))  # one weight changed; still a valid model
        self.assertNotEqual(path.read_bytes(), data)
        self.assertIn("model.onnx", self.refusal())

    def test_a_missing_file_is_refused(self) -> None:
        os.remove(os.path.join(self.dir, "tokenizer.json"))
        self.assertIn("tokenizer.json", self.refusal())

    def test_an_extra_file_is_refused(self) -> None:
        Path(self.dir, "notes.txt").write_text("not in the manifest")
        self.assertIn("notes.txt", self.refusal())

    def test_a_dimension_other_than_the_model_s_is_refused(self) -> None:
        self.dir = model_dir(os.path.join(self.tmp, "wide"), dim=8)
        self.sha = manifest_sha256(self.dir)
        self.assertIn("model.onnx", self.refusal())

    def test_a_changed_manifest_is_refused_though_its_files_match(self) -> None:
        # One byte changed gives another valid manifest whose files all match it. Only the hash the deploy passes tells
        # them apart, so whoever can write the share cannot replace the manifest and the files together.
        path = Path(self.dir, "manifest.json")
        path.write_text(path.read_text().replace('"max_tokens": 64', '"max_tokens": 63'))
        self.assertNotEqual(manifest_sha256(self.dir), self.sha)
        self.assertRegex(self.refusal(), r"^manifest\.json: its SHA-256")


class WriteManifest(unittest.TestCase):
    """model.py --write-manifest as the operator runs it on the model's folder before the upload (F5, L117 D-2 a)."""

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="brain-manifest-")
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def folder(self, **kw: object) -> str:
        """A model's folder as the operator has it: the model and tokenizer files, and no manifest yet."""
        where = model_dir(os.path.join(self.tmp, "model"), **kw)
        os.remove(os.path.join(where, "manifest.json"))
        return where

    def write(self, where: str, *flags: str) -> subprocess.CompletedProcess:
        args = [sys.executable, str(HERE / "model.py"), "--write-manifest", where, "--model", "fixture", *flags]
        return subprocess.run(args, capture_output=True, text=True, env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}, timeout=120)

    def test_it_writes_the_manifest_the_worker_starts_on_and_prints_its_sha256(self) -> None:
        where = self.folder()
        r = self.write(where, "--dim", str(DIM), "--pooling", "mean", "--max-tokens", "64")
        self.assertEqual(r.returncode, 0, r.stderr)
        sha = manifest_sha256(where)
        self.assertEqual(r.stdout, f"embeddingModelSha256={sha}\n")
        files = {n: hashlib.sha256(Path(where, n).read_bytes()).hexdigest() for n in ("model.onnx", "tokenizer.json")}
        self.assertEqual(json.loads(Path(where, "manifest.json").read_text()), {"model": "fixture", "dim": DIM, "pooling": "mean", "normalize": "l2", "max_tokens": 64, "files": files})
        np.testing.assert_allclose(ModelEmbedder(where, sha).embed(["shipping"])[0], [0, 0, 0, 1], atol=1e-6)

    def test_a_width_other_than_the_model_s_is_refused_and_leaves_no_manifest(self) -> None:
        where = self.folder()
        r = self.write(where, "--dim", "8", "--pooling", "mean", "--max-tokens", "64")
        self.assertEqual(r.returncode, 1)
        self.assertEqual(r.stdout, "")
        self.assertIn(f"model.onnx: its output is {DIM} wide, and manifest.json says dim 8", r.stderr)
        self.assertFalse(os.path.exists(os.path.join(where, "manifest.json")))

    def test_an_input_the_worker_cannot_feed_is_refused(self) -> None:
        where = self.folder(input_name="ids")
        r = self.write(where, "--dim", str(DIM), "--pooling", "mean", "--max-tokens", "64")
        self.assertEqual(r.returncode, 1)
        self.assertIn("model.onnx: inputs ['ids'] are not among", r.stderr)
        self.assertFalse(os.path.exists(os.path.join(where, "manifest.json")))

    def test_a_pooling_the_worker_does_not_know_is_refused(self) -> None:
        where = self.folder()
        r = self.write(where, "--dim", str(DIM), "--pooling", "max", "--max-tokens", "64")
        self.assertEqual(r.returncode, 2)
        self.assertIn("--pooling", r.stderr)
        self.assertFalse(os.path.exists(os.path.join(where, "manifest.json")))


class Server(Temp):
    """server.py started as the operator starts it, with --no-auth on loopback."""

    def setUp(self) -> None:
        super().setUp()
        self.repo = Repo(os.path.join(self.tmp, "repo"))
        self.repo.commit(
            {
                "portfolio/refund-lesson.md": claim(1, "Refunds cluster early", "Refund requests cluster in the first 48 hours.", "portfolio"),
                "portfolio/candles.md": claim(2, "Wholesale candles ship Thursdays", "The wholesale candle order ships on Thursdays.", "portfolio"),
                "portfolio/pricing.md": claim(3, "Annual plan discount", "The annual plan sells at a discount.", "portfolio"),
            }
        )

    def serve(self, *flags: str) -> tuple[subprocess.Popen, str]:
        """Starts the worker. Returns the process and its first line: "listening <port>", or "" when it refused."""
        args = [sys.executable, str(HERE / "server.py"), "--repo", self.repo.git_dir, "--index", os.path.join(self.tmp, "index"), "--no-auth", *flags]
        p = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
        self.addCleanup(lambda: (p.kill(), p.communicate()))
        return p, p.stdout.readline()

    def refused(self, *flags: str) -> str:
        p, line = self.serve(*flags)
        self.assertEqual(line, "", "the worker started")
        self.assertEqual(p.wait(), 2)
        return p.stderr.read()

    def test_the_worker_starts_on_the_model_and_ranks_the_matching_claim_first(self) -> None:
        _, line = self.serve("--model-dir", self.dir, "--model-sha256", self.sha)
        self.assertRegex(line, r"^listening \d+$")
        query = {"scopes": ["portfolio"], "query": "chargeback", "limit": 3, "current_at": None, "proposed": [], "author": AUTHOR}
        request = urllib.request.Request(f"http://127.0.0.1:{line.split()[1]}/search", json.dumps(query).encode())
        hits = json.loads(urllib.request.urlopen(request).read())["hits"]
        self.assertEqual(hits[0]["path"], "portfolio/refund-lesson.md")

    def test_a_damaged_model_directory_stops_the_start(self) -> None:
        Path(self.dir, "extra.bin").write_bytes(b"\0")
        self.assertIn("extra.bin", self.refused("--model-dir", self.dir, "--model-sha256", self.sha))

    def test_the_model_dir_needs_its_manifest_s_hash(self) -> None:
        self.assertIn("--model-dir needs --model-sha256", self.refused("--model-dir", self.dir))

    def test_the_hash_embedder_needs_its_flag(self) -> None:
        self.assertIn("--hash-embedder", self.refused())
        self.assertIn("not allowed with", self.refused("--model-dir", self.dir, "--hash-embedder", "16"))
        _, line = self.serve("--hash-embedder", "16")
        self.assertRegex(line, r"^listening \d+$")


if __name__ == "__main__":
    unittest.main()
