"""The brain worker's plants. Each one breaks one rule in a copy of this package and runs the tests named for it, which
must fail on an assertion. A plant whose text is not in its file exactly once, or whose tests fail only with an error
(an import, syntax or type error), is not caught. Run from the repository root with the venv that has both
requirements files:

    PYTHONDONTWRITEBYTECODE=1 .venv/bin/python packages/brain/plants.py [--logs <directory>]

--logs writes each plant's test output to <directory>/<plant>.log.
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent

# name, file, the text it replaces, the replacement, and the tests that must catch it
PLANTS = [
    ("hash-check-skipped", "model.py", "if digest(path) != want:", "if False:", ["test_model.Refusal.test_a_changed_byte_is_refused"]),
    (
        "manifest-hash-unchecked",
        "model.py",
        "if hashlib.sha256(data).hexdigest() != sha256:",
        "if False:",
        ["test_model.Refusal.test_a_changed_manifest_is_refused_though_its_files_match"],
    ),
    ("extra-file-allowed", "model.py", "    if extra:\n", "    if False:\n", ["test_model.Refusal.test_an_extra_file_is_refused", "test_model.Server.test_a_damaged_model_directory_stops_the_start"]),
    ("not-normalized", "model.py", "        faiss.normalize_L2(out)\n", "", ["test_model.Embedding.test_vectors_are_mean_pooled_and_normalized"]),
    (
        "write-manifest-skips-the-width-check",
        "model.py",
        "        ModelEmbedder(directory, sha)\n",
        "        check_files(directory, read_manifest(directory, sha))\n",
        ["test_model.WriteManifest.test_a_width_other_than_the_model_s_is_refused_and_leaves_no_manifest"],
    ),
    (
        "hash-embedder-without-its-flag",
        "server.py",
        'p.error("give --model-dir <directory>, or --hash-embedder <dim> for tests and the night")',
        "embedder = HashEmbedder(256)",
        ["test_model.Server.test_the_hash_embedder_needs_its_flag"],
    ),
    ("search-times-kept-past-a-rebuild", "brain.py", "took, self.took = self.took, {}", "took = self.took", ["test_brain.Lifecycle.test_a_rebuild_reports_each_scopes_p95_since_the_last_one"]),
    ("searches-not-timed", "brain.py", "            self.took.setdefault(scope", "            {}.setdefault(scope", ["test_brain.Lifecycle.test_a_rebuild_reports_each_scopes_p95_since_the_last_one"]),
]


def copy(to: Path) -> Path:
    shutil.copytree(HERE, to, ignore=shutil.ignore_patterns("__pycache__", ".venv"))
    return to


def run(root: Path, tests: list[str]) -> subprocess.CompletedProcess:
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
    return subprocess.run([sys.executable, "-m", "unittest", *tests], cwd=root, env=env, capture_output=True, text=True, timeout=600)


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--logs")
    logs = p.parse_args(argv).logs
    work = Path(tempfile.mkdtemp(prefix="brain-plants-"))
    try:
        named = sorted({t for *_, tests in PLANTS for t in tests})
        base = run(copy(work / "base"), named)
        if base.returncode != 0:
            print(base.stderr)
            print("FAILED: the plants' tests fail with no plant")
            return 1
        missed = []
        for name, file, old, new, tests in PLANTS:
            root = copy(work / name)
            text = (root / file).read_text()
            if text.count(old) != 1:
                print(f"MISSED: {name}: its text is in {file} {text.count(old)} times")
                missed.append(name)
                continue
            (root / file).write_text(text.replace(old, new))
            r = run(root, tests)
            if logs:
                Path(logs, f"{name}.log").write_text(r.stderr)
            caught = r.returncode != 0 and re.search(r"^FAILED \(failures=\d+", r.stderr, re.M)
            print(f"{'caught' if caught else 'MISSED'}: {name} by {', '.join(tests)}")
            if not caught:
                print(r.stderr[-3000:])
                missed.append(name)
        print(f"{len(PLANTS) - len(missed)} of {len(PLANTS)} plants caught")
        return 1 if missed else 0
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
