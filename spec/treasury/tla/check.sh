#!/usr/bin/env bash
# Model-check the reservation protocol. The safe design must pass. Each unsafe variant must break the rule named here.
# Needs Java 11 or later. Downloads the pinned TLC jar on first run, or set TLA2TOOLS to a local copy.
# The jar must match the SHA-256 below, recorded on 6 December 2026 from the v1.7.4 release asset, built from tag v1.7.4.
# Do not pin v1.8.0: its jar is rebuilt from master, so its hash changes.
set -euo pipefail
cd "$(dirname "$0")"

version=1.7.4
jar="${TLA2TOOLS:-${XDG_CACHE_HOME:-$HOME/.cache}/tla2tools-$version.jar}"
sha256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
if [ ! -s "$jar" ]; then
	mkdir -p "$(dirname "$jar")"
	curl -fsSL -o "$jar" "https://github.com/tlaplus/tlaplus/releases/download/v$version/tla2tools.jar"
fi
if ! echo "$sha256  $jar" | sha256sum -c --quiet -; then
	echo "FAIL $jar does not match the pinned SHA-256" >&2
	exit 1
fi

# No -deadlock flag: in TLC it turns deadlock checking off, and a leaked reservation shows up as a deadlock.
status=0
states() { grep -o '[0-9,]* distinct states found' "$1" | tail -1; }
expect() {
	local cfg="$1" want="$2" out
	out="$(mktemp -d)"
	java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 1 -metadir "$out" -config "$cfg" Reservation.tla >"$out/tlc.log" 2>&1 || true
	if [ "$want" = pass ]; then
		if grep -q "No error has been found" "$out/tlc.log"; then
			echo "ok   $cfg: every rule holds ($(states "$out/tlc.log"))"
		else
			echo "FAIL $cfg: expected no violation"; sed -n '/Error:/,/^$/p' "$out/tlc.log" | head -20; status=1
		fi
	elif grep -q "Invariant $want is violated" "$out/tlc.log"; then
		echo "ok   $cfg: breaks $want, as expected ($(states "$out/tlc.log"))"
	else
		echo "FAIL $cfg: expected $want to break"; grep -E "Error|violated|No error" "$out/tlc.log" | head -5; status=1
	fi
	rm -rf "$out"
}

expect safe.cfg pass
expect read-then-write.cfg EveryCentInOneBucket
expect no-inflight-wait.cfg NoChargeWithoutReservation
exit $status
