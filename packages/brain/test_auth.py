"""The worker's caller check (auth.py, build plan PR-13). Run from the repository root with the pinned virtual environment:

    .venv/bin/python -m unittest discover -s packages/brain -p 'test_*.py'

The signing key here is made in the test from a fixed seed: nothing trusts it, and no private key is in the repository.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import random
import shutil
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from math import gcd
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from auth import REFRESH, RETRY, SHA256_DIGEST_INFO, SKEW, UNKNOWN_KID_WAIT, Keys, Policy, authorizer, check, parse_keys, rs256_verify  # noqa: E402

TENANT = "00000000-0000-4000-8000-0000000000ff"
WORKER = "00000000-0000-4000-8000-0000000000aa"
CONTROL = "00000000-0000-4000-8000-0000000000cc"
RUNNER = "00000000-0000-4000-8000-0000000000dd"
NOW = 1796000100
POLICY = Policy(TENANT, WORKER, CONTROL)
SMALL_PRIMES = [p for p in range(3, 2000, 2) if all(p % q for q in range(3, int(p**0.5) + 1, 2))]


def probable_prime(n: int, rng: random.Random) -> bool:
    d, r = n - 1, 0
    while d % 2 == 0:
        d, r = d // 2, r + 1
    for _ in range(32):
        x = pow(rng.randrange(2, n - 2), d, n)
        if x in (1, n - 1):
            continue
        for _ in range(r - 1):
            x = pow(x, 2, n)
            if x == n - 1:
                break
        else:
            return False
    return True


def keypair(bits: int, seed: int) -> tuple[int, int, int]:
    rng = random.Random(seed)

    def prime() -> int:
        while True:
            c = rng.getrandbits(bits // 2) | (3 << (bits // 2 - 2)) | 1
            if all(c % p for p in SMALL_PRIMES) and probable_prime(c, rng):
                return c

    e = 65537
    while True:
        p, q = prime(), prime()
        if p != q and gcd(e, (p - 1) * (q - 1)) == 1:
            return p * q, e, pow(e, -1, (p - 1) * (q - 1))


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def jwk(kid: str, n: int, e: int) -> dict:
    return {"kty": "RSA", "use": "sig", "kid": kid, "n": b64(n.to_bytes((n.bit_length() + 7) // 8, "big")), "e": b64(e.to_bytes(3, "big"))}


def sign(header: dict, claims: dict, key: tuple[int, int, int]) -> str:
    n, _, d = key
    head = f"{b64(json.dumps(header).encode())}.{b64(json.dumps(claims).encode())}"
    k = (n.bit_length() + 7) // 8
    t = SHA256_DIGEST_INFO + hashlib.sha256(head.encode()).digest()
    em = b"\x00\x01" + b"\xff" * (k - len(t) - 3) + b"\x00" + t
    return f"{head}.{b64(pow(int.from_bytes(em, 'big'), d, n).to_bytes(k, 'big'))}"


KEY = keypair(2048, 1)
SMALL_KEY = keypair(1024, 2)
JWKS = {"keys": [jwk("k1", KEY[0], KEY[1]), jwk("small", SMALL_KEY[0], SMALL_KEY[1])]}
GOOD = {"aud": WORKER, "iss": f"https://login.microsoftonline.com/{TENANT}/v2.0", "iat": NOW - 100, "nbf": NOW - 100, "exp": NOW + 3500, "idtyp": "app", "oid": CONTROL, "sub": CONTROL, "tid": TENANT, "ver": "2.0"}


def keys() -> Keys:
    return Keys(lambda: JWKS, lambda: NOW)


class Signature(unittest.TestCase):
    def test_a_signature_openssl_made_is_accepted(self) -> None:
        v = json.loads((HERE / "auth.vectors.json").read_text())
        n = int(v["modulus"], 16)
        head = f"{b64(json.dumps(v['header'], separators=(',', ':')).encode())}.{b64(json.dumps(v['payload'], separators=(',', ':')).encode())}"
        sig = bytes.fromhex(v["signature"])
        self.assertTrue(rs256_verify(n, v["exponent"], head.encode(), sig))
        self.assertFalse(rs256_verify(n, v["exponent"], head.encode(), sig[:-1] + bytes([sig[-1] ^ 1])), "one flipped bit fails")
        self.assertFalse(rs256_verify(n, v["exponent"], head.encode() + b" ", sig), "a changed input fails")
        policy = Policy(v["payload"]["tid"], v["payload"]["aud"], v["payload"]["oid"])
        token = f"{head}.{b64(sig)}"
        self.assertIsNone(check(token, policy, Keys(lambda: {"keys": [jwk(v["header"]["kid"], n, v["exponent"])]}), v["payload"]["nbf"] + 1))


class Claims(unittest.TestCase):
    def assert_fails(self, token: str, reason: str, now: float = NOW) -> None:
        self.assertEqual(check(token, POLICY, keys(), now), reason)

    def test_control_s_token_passes(self) -> None:
        self.assertIsNone(check(sign({"alg": "RS256", "kid": "k1", "typ": "JWT"}, GOOD, KEY), POLICY, keys(), NOW))

    def test_each_claim_is_checked(self) -> None:
        header = {"alg": "RS256", "kid": "k1", "typ": "JWT"}
        cases = [
            ({"oid": RUNNER, "sub": RUNNER}, "oid is wrong"),
            ({"aud": RUNNER}, "aud is wrong"),
            ({"aud": f"api://{WORKER}"}, "aud is wrong"),
            ({"iss": f"https://sts.windows.net/{TENANT}/"}, "iss is wrong"),
            ({"tid": RUNNER}, "tid is wrong"),
            ({"ver": "1.0"}, "ver is wrong"),
            ({"scp": "user_impersonation"}, "not an app-only token"),
            ({"exp": "never"}, "exp or nbf is not a number"),
            ({"exp": True}, "exp or nbf is not a number"),
        ]
        for change, reason in cases:
            with self.subTest(change=change):
                self.assert_fails(sign(header, {**GOOD, **change}, KEY), reason)
        without_exp = {k: v for k, v in GOOD.items() if k != "exp"}
        self.assert_fails(sign(header, without_exp, KEY), "exp or nbf is not a number")
        self.assert_fails(sign(header, GOOD, KEY), "expired", now=GOOD["exp"] + SKEW)
        self.assertIsNone(check(sign(header, GOOD, KEY), POLICY, keys(), GOOD["exp"] + SKEW - 1), "five minutes of skew")
        self.assert_fails(sign(header, GOOD, KEY), "not yet valid", now=GOOD["nbf"] - SKEW - 1)

    def test_a_forged_or_unsigned_token_fails(self) -> None:
        good = sign({"alg": "RS256", "kid": "k1"}, GOOD, KEY)
        head, payload, sig = good.split(".")
        forged = b64(json.dumps({**GOOD, "oid": CONTROL, "aud": WORKER, "exp": NOW + 10**9}).encode())
        self.assert_fails(f"{head}.{forged}.{sig}", "bad signature")
        self.assert_fails(f"{b64(json.dumps({'alg': 'none', 'kid': 'k1'}).encode())}.{payload}.", "alg is not RS256")
        # HS256 keyed with the public key's bytes, the classic algorithm confusion.
        hs_head = b64(json.dumps({"alg": "HS256", "kid": "k1"}).encode())
        mac = hmac.new(KEY[0].to_bytes(256, "big"), f"{hs_head}.{payload}".encode(), hashlib.sha256).digest()
        self.assert_fails(f"{hs_head}.{payload}.{b64(mac)}", "alg is not RS256")
        self.assert_fails(sign({"alg": "RS256", "kid": "k2"}, GOOD, keypair(2048, 3)), "unknown key")
        self.assert_fails(sign({"alg": "RS256", "kid": "small"}, GOOD, SMALL_KEY), "unknown key")
        self.assert_fails(sign({"alg": "RS256", "kid": "k1"}, GOOD, keypair(2048, 3)), "bad signature")
        self.assert_fails("a.b", "not a JWT")
        self.assert_fails(f"{head}.{payload}.{sig}=", "not a JWT")
        self.assert_fails(f"{head}.{payload}+.{sig}", "not a JWT")


class KeyCache(unittest.TestCase):
    def test_keys_are_fetched_once_a_day_and_for_an_unknown_kid_at_most_every_five_minutes(self) -> None:
        clock = [float(NOW)]
        calls = []
        answers: list[object] = [JWKS]

        def fetch() -> object:
            calls.append(clock[0])
            a = answers[0]
            if isinstance(a, Exception):
                raise a
            return a

        k = Keys(fetch, lambda: clock[0])
        self.assertIsNotNone(k.get("k1"))
        self.assertIsNotNone(k.get("k1"))
        self.assertEqual(len(calls), 1)
        self.assertIsNone(k.get("rolled"))
        self.assertEqual(len(calls), 1, "an unknown kid right after a fetch waits")
        clock[0] += UNKNOWN_KID_WAIT
        self.assertIsNone(k.get("rolled"))
        self.assertEqual(len(calls), 2)
        answers[0] = OSError("unreachable")
        clock[0] += REFRESH - 1
        self.assertIsNotNone(k.get("k1"), "a failed fetch keeps keys that are under a day old")
        clock[0] += REFRESH
        self.assertIsNone(k.get("k1"), "keys a day old that cannot be fetched again are dropped")
        self.assertEqual(parse_keys({"keys": [{"kty": "EC", "kid": "x"}, {"kty": "RSA", "kid": "y", "use": "enc", "n": "AQAB", "e": "AQAB"}, "junk"]}), {})

    def test_the_readme_states_the_unknown_kid_wait(self) -> None:
        readme = (HERE / "README.md").read_text()
        self.assertIn("for an unknown kid at most every five minutes", readme)
        self.assertIn(f"up to {UNKNOWN_KID_WAIT} seconds after the last one", readme)
        self.assertEqual(UNKNOWN_KID_WAIT, 300, "five minutes")

    def test_while_the_keys_cannot_be_fetched_requests_do_not_each_fetch_again(self) -> None:
        clock = [float(NOW)]
        calls = []

        def unreachable() -> object:
            calls.append(clock[0])
            raise OSError("unreachable")

        k = Keys(unreachable, lambda: clock[0])
        self.assertEqual([k.get("k1"), k.get("k1"), len(calls)], [None, None, 1], "the second request does not fetch again")
        clock[0] += RETRY
        self.assertEqual([k.get("k1"), len(calls)], [None, 2], "a fetch again after the retry wait")

    def test_a_request_never_waits_on_another_request_s_fetch(self) -> None:
        clock = [float(NOW)]
        started, release = threading.Event(), threading.Event()
        answers = [JWKS]

        def fetch() -> object:
            if answers[0] is None:
                started.set()
                release.wait(10)
            return JWKS

        k = Keys(fetch, lambda: clock[0])
        self.assertIsNotNone(k.get("k1"))
        clock[0] += REFRESH
        answers[0] = None
        slow = threading.Thread(target=k.get, args=("k1",))
        slow.start()
        self.assertTrue(started.wait(10))
        clock[0] += RETRY  # the fetch is still running when the next try is due, as a slow lookup or answer makes it
        t = time.monotonic()
        self.assertIsNotNone(k.get("k1"), "the day-old keys serve until the fetch ends")
        waited = time.monotonic() - t
        release.set()
        slow.join()
        self.assertLess(waited, 1)


class Endpoints(unittest.TestCase):
    def test_keys_come_from_the_tenant_s_discovery_endpoint_and_tokens_name_its_v2_issuer(self) -> None:
        # Learn's access-tokens page: "jwks_uri": "https://login.microsoftonline.com/{tenant}/discovery/v2.0/keys".
        asked: list[str] = []
        with mock.patch("auth.fetch_keys", lambda url: (asked.append(url), JWKS)[1]):
            authorize = authorizer(POLICY, now=lambda: NOW)
            self.assertEqual(len(asked), 1, "the keys are fetched before the server answers a request")
            self.assertTrue(authorize(f"Bearer {sign({'alg': 'RS256', 'kid': 'k1'}, GOOD, KEY)}"))
        self.assertEqual(asked, [f"https://login.microsoftonline.com/{TENANT}/discovery/v2.0/keys"])
        self.assertEqual(POLICY.issuer, f"https://login.microsoftonline.com/{TENANT}/v2.0")

    def test_only_a_bearer_token_is_checked(self) -> None:
        with mock.patch("auth.fetch_keys", lambda url: JWKS):
            authorize = authorizer(POLICY, now=lambda: NOW)
        token = sign({"alg": "RS256", "kid": "k1"}, GOOD, KEY)
        self.assertTrue(authorize(f"bearer {token}"))
        for header in (f"Basic {token}", f"Token {token}", token, None):
            self.assertFalse(authorize(header), header)


class Server(unittest.TestCase):
    def setUp(self) -> None:
        from brain import HashEmbedder, Worker
        from server import handler
        from http.server import ThreadingHTTPServer

        self.tmp = tempfile.mkdtemp(prefix="brain-auth-")
        env = {**os.environ, "GIT_CONFIG_NOSYSTEM": "1"}
        import subprocess

        subprocess.run(["git", "init", "-q", "--bare", os.path.join(self.tmp, "repo.git")], env=env, check=True)
        worker = Worker(os.path.join(self.tmp, "repo.git"), os.path.join(self.tmp, "index"), HashEmbedder(16))
        worker.start()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler(worker, authorizer(POLICY, keys(), lambda: NOW)))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self) -> None:
        self.server.shutdown()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def status(self, path: str, token: str | None, body: bytes | None = None) -> int:
        headers = {"content-type": "application/json", **({"authorization": f"Bearer {token}"} if token else {})}
        try:
            return urllib.request.urlopen(urllib.request.Request(f"{self.base}{path}", body, headers)).status
        except urllib.error.HTTPError as e:
            return e.code

    def test_only_control_s_token_is_answered(self) -> None:
        search = json.dumps({"scopes": ["portfolio"], "query": "q", "limit": 3, "current_at": None, "proposed": [], "author": "role_01JF0000000000000000000001"}).encode()
        runner = sign({"alg": "RS256", "kid": "k1"}, {**GOOD, "oid": RUNNER, "sub": RUNNER}, KEY)
        control = sign({"alg": "RS256", "kid": "k1"}, GOOD, KEY)
        self.assertEqual([self.status("/health", None), self.status("/search", None, search), self.status("/rebuild", None, b"{}")], [401, 401, 401])
        self.assertEqual([self.status("/health", runner), self.status("/search", runner, search)], [401, 401], "another identity in the tenant")
        self.assertEqual([self.status("/health", control), self.status("/search", control, search)], [200, 200])

    def test_no_auth_binds_only_to_loopback(self) -> None:
        from server import main

        for args in (["--host", "0.0.0.0", "--no-auth"], [], ["--auth-tenant", TENANT, "--auth-audience", WORKER], ["--auth-tenant", "x", "--auth-audience", WORKER, "--auth-caller", CONTROL]):
            with self.subTest(args=args), self.assertRaises(SystemExit) as e:
                main(["--repo", os.path.join(self.tmp, "repo.git"), "--index", os.path.join(self.tmp, "i2"), *args])
            self.assertEqual(e.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
