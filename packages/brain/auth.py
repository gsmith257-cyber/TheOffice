"""Checks that a request to the worker comes from control (docs/spec/09-memory.md#enforcement), standard library only.

The worker accepts a request only with an Entra ID v2.0 access token in `Authorization: Bearer`, which must be:
- RS256, signed by a key from the tenant's published signing keys, chosen by the token's `kid`;
- issued by `https://login.microsoftonline.com/<tenant>/v2.0` with `tid` the tenant and `ver` 2.0;
- for the worker's application: `aud` is its client id, which a v2.0 token always carries;
- app-only, with no `scp`, and with `oid` the object id of control's managed identity, so no other identity in the
  tenant passes;
- inside `nbf` and `exp`, with five minutes of clock skew.

Sources, read 10 December 2026: https://learn.microsoft.com/entra/identity-platform/access-tokens#validate-tokens,
https://learn.microsoft.com/entra/identity-platform/claims-validation and
https://learn.microsoft.com/entra/identity-platform/access-token-claims-reference#payload-claims.

The signature check is RFC 8017's RSASSA-PKCS1-v1_5 verification by encoding: it builds the one valid encoded message
for the digest and compares it whole, so it parses nothing an attacker controls. auth.vectors.json holds a signature
OpenSSL made, which it must accept.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import re
import threading
import time
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass

# DER of the SHA-256 DigestInfo prefix (RFC 8017, section 9.2, note 1).
SHA256_DIGEST_INFO = bytes.fromhex("3031300d060960864801650304020105000420")
MIN_BITS = 2048
SKEW = 300
REFRESH = 24 * 3600  # Entra rolls its keys; check them about once a day (access tokens, key rollover)
UNKNOWN_KID_WAIT = 300  # an unknown kid fetches the keys again, at most once in this many seconds
RETRY = 30  # keys a day old, or none, are fetched again at most once in this many seconds
GUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
B64URL = re.compile(r"[A-Za-z0-9_-]*")


def b64url(s: str) -> bytes:
    if not B64URL.fullmatch(s) or len(s) % 4 == 1:
        raise ValueError("not base64url")
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def rs256_verify(n: int, e: int, signed: bytes, signature: bytes) -> bool:
    k = (n.bit_length() + 7) // 8
    if n.bit_length() < MIN_BITS or len(signature) != k:
        return False
    s = int.from_bytes(signature, "big")
    if s >= n:
        return False
    t = SHA256_DIGEST_INFO + hashlib.sha256(signed).digest()
    expected = b"\x00\x01" + b"\xff" * (k - len(t) - 3) + b"\x00" + t
    return hmac.compare_digest(pow(s, e, n).to_bytes(k, "big"), expected)


@dataclass(frozen=True)
class Policy:
    tenant: str
    audience: str
    caller: str

    def __post_init__(self) -> None:
        for name in ("tenant", "audience", "caller"):
            if not GUID.fullmatch(getattr(self, name)):
                raise ValueError(f"--auth-{name} is not a lowercase GUID")

    @property
    def issuer(self) -> str:
        return f"https://login.microsoftonline.com/{self.tenant}/v2.0"

    @property
    def keys_url(self) -> str:
        return f"https://login.microsoftonline.com/{self.tenant}/discovery/v2.0/keys"


def parse_keys(doc: object) -> dict[str, tuple[int, int]]:
    """The RSA signing keys of a JWKS document, by kid. A key that is not RSA, not for signing, or under 2,048 bits is left out."""
    out: dict[str, tuple[int, int]] = {}
    for k in doc.get("keys", []) if isinstance(doc, dict) else []:
        try:
            if k.get("kty") != "RSA" or k.get("use", "sig") != "sig" or not isinstance(k.get("kid"), str):
                continue
            n, e = int.from_bytes(b64url(k["n"]), "big"), int.from_bytes(b64url(k["e"]), "big")
        except (AttributeError, KeyError, TypeError, ValueError, binascii.Error):
            continue
        if n.bit_length() >= MIN_BITS and e >= 3 and e % 2 == 1:
            out[k["kid"]] = (n, e)
    return out


def fetch_keys(url: str) -> object:
    with urllib.request.urlopen(url, timeout=10) as r:
        return json.loads(r.read(1_000_000))


class Keys:
    """The tenant's signing keys. They are fetched when a day old or missing, at most every 30 seconds, and for an
    unknown kid at most every five minutes. One fetch runs at a time: the request that starts it waits for it, and every
    other request goes on with the keys there are. Keys older than a day that cannot be fetched again are dropped, so
    every token fails."""

    def __init__(self, fetch: Callable[[], object], now: Callable[[], float] = time.time):
        self.fetch, self.now = fetch, now
        self.keys: dict[str, tuple[int, int]] = {}
        self.fetched = float("-inf")
        self.tried = float("-inf")
        self.fetching = threading.Lock()

    def refresh(self) -> None:
        self.tried = self.now()
        try:
            self.keys, self.fetched = parse_keys(self.fetch()), self.tried
        except Exception:  # noqa: BLE001 - any failure to fetch keeps the keys only while they are fresh
            if self.tried - self.fetched >= REFRESH:
                self.keys = {}

    def due(self, kid: str) -> bool:
        now = self.now()
        if now - self.fetched >= REFRESH:
            return now - self.tried >= RETRY
        return kid not in self.keys and now - self.tried >= UNKNOWN_KID_WAIT

    def get(self, kid: str) -> tuple[int, int] | None:
        if self.due(kid) and self.fetching.acquire(blocking=False):
            try:
                if self.due(kid):
                    self.refresh()
            finally:
                self.fetching.release()
        return self.keys.get(kid)


def check(token: str, policy: Policy, keys: Keys, now: float) -> str | None:
    """None when the token passes, else why it fails. The worker answers 401 either way and never says why."""
    parts = token.split(".")
    if len(parts) != 3:
        return "not a JWT"
    try:
        header, claims, signature = json.loads(b64url(parts[0])), json.loads(b64url(parts[1])), b64url(parts[2])
    except (ValueError, binascii.Error):
        return "not a JWT"
    if not isinstance(header, dict) or not isinstance(claims, dict):
        return "not a JWT"
    if header.get("alg") != "RS256" or not isinstance(header.get("kid"), str):
        return "alg is not RS256"
    key = keys.get(header["kid"])
    if key is None:
        return "unknown key"
    if not rs256_verify(key[0], key[1], f"{parts[0]}.{parts[1]}".encode("ascii"), signature):
        return "bad signature"
    for name, want in (("iss", policy.issuer), ("ver", "2.0"), ("tid", policy.tenant), ("aud", policy.audience), ("oid", policy.caller)):
        if claims.get(name) != want:
            return f"{name} is wrong"
    if "scp" in claims:
        return "not an app-only token"
    exp, nbf = claims.get("exp"), claims.get("nbf", 0)
    if not all(isinstance(t, (int, float)) and not isinstance(t, bool) for t in (exp, nbf)):
        return "exp or nbf is not a number"
    if now >= exp + SKEW:
        return "expired"
    if now < nbf - SKEW:
        return "not yet valid"
    return None


def authorizer(policy: Policy, keys: Keys | None = None, now: Callable[[], float] = time.time) -> Callable[[str | None], bool]:
    """The check the server runs on each request's Authorization header. Built without keys, it fetches the tenant's
    keys before the server answers, so no request meets the first fetch."""
    if keys is None:
        keys = Keys(lambda: fetch_keys(policy.keys_url), now)
        keys.refresh()

    def authorize(header: str | None) -> bool:
        scheme, _, token = (header or "").partition(" ")
        return scheme.lower() == "bearer" and check(token.strip(), policy, keys, now()) is None

    return authorize
