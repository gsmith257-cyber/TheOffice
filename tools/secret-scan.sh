#!/usr/bin/env bash
# Gate G-04: no secrets, tokens or real contact data in the repository. Runs gitleaks 8.30.1 with tools/gitleaks.toml.
#   tools/secret-scan.sh              scan the working tree, plus BASE_SHA..HEAD_SHA when both are set (CI on a pull request)
#   tools/secret-scan.sh --range A..B scan the commits in a range
#   tools/secret-scan.sh --staged     scan staged changes (the pre-commit hook in tools/hooks)
#   tools/secret-scan.sh --self-test  plant a fake key, a non-reserved email and phone; each must fail, reserved data must pass
# Downloads the pinned release on first run, or set GITLEAKS to a local gitleaks 8.30.1 binary.
# The tarball must match the SHA-256 below, recorded on 30 November 2026 from the v8.30.1 linux_x64 release asset.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
config="$root/tools/gitleaks.toml"
version=8.30.1
sha256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb

if [ -n "${GITLEAKS:-}" ]; then
	bin="$GITLEAKS"
	if [ "$("$bin" version)" != "$version" ]; then echo "FAIL $bin is not gitleaks $version" >&2; exit 1; fi
else
	cache="${XDG_CACHE_HOME:-$HOME/.cache}/gitleaks-$version"
	tarball="$cache/gitleaks_${version}_linux_x64.tar.gz"
	bin="$cache/gitleaks"
	if [ ! -s "$tarball" ]; then
		mkdir -p "$cache"
		curl -fsSL -o "$tarball" "https://github.com/gitleaks/gitleaks/releases/download/v$version/gitleaks_${version}_linux_x64.tar.gz"
	fi
	if ! echo "$sha256  $tarball" | sha256sum -c --quiet -; then
		echo "FAIL $tarball does not match the pinned SHA-256" >&2
		exit 1
	fi
	tar -xzf "$tarball" -C "$cache" gitleaks
fi

# Run one gitleaks scan; print one FAIL line per finding, with the secret redacted.
scan() {
	local report status=0
	report="$(mktemp)"
	"$bin" "$@" --config "$config" --no-banner --redact --log-level error --report-format json --report-path "$report" || status=$?
	if [ "$status" -ne 0 ]; then
		node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")||"[]");
			for (const f of r) console.log(`FAIL ${f.File}:${f.StartLine}: ${f.RuleID}${f.Commit ? " in " + f.Commit.slice(0, 12) : ""}`);
			if (!r.length) console.log("FAIL gitleaks exited without a report")' "$report"
	fi
	rm -f "$report"
	return "$status"
}

case "${1:-}" in
--self-test)
	dir="$(mktemp -d)"
	trap 'rm -rf "$dir"' EXIT
	mkdir "$dir/key" "$dir/email" "$dir/phone" "$dir/good"
	# Built at runtime so the repository never holds a whole fixture.
	token="$(head -c 200 /dev/urandom | tr -dc 'A-Za-z0-9' | head -c 36)"
	printf 'const token = "%s%s";\n' "ghp" "_$token" >"$dir/key/config.ts"
	printf 'owner: %s@%s.com\n' "jordan.lee" "acme-mail$RANDOM" >"$dir/email/fixture.yml"
	printf 'call %s-%s-%s\n' "212" "867" "5309" >"$dir/phone/fixture.txt"
	printf 'owner: %s@%s\nops: %s@%s\nnoc: %s@%s\nphone: 212-555-%s\nalt: (212) 555-%s\n' \
		"owner" "example.com" "ops" "mail.example.org" "noc" "shop.test" "0100" "0199" >"$dir/good/fixture.yml"
	status=0
	for case in key email phone; do
		if scan dir "$dir/$case" >/dev/null; then echo "FAIL self-test: the planted $case passed"; status=1; fi
	done
	if ! scan dir "$dir/good"; then echo "FAIL self-test: reserved contact data failed"; status=1; fi
	[ "$status" -eq 0 ] && echo "ok: self-test caught a planted key, email and phone number, and passed reserved contact data"
	exit "$status"
	;;
--staged)
	scan git --pre-commit --staged "$root" && echo "ok: no secrets in the staged changes"
	;;
--range)
	scan git --log-opts="${2:?--range needs A..B}" "$root" && echo "ok: no secrets in commits $2"
	;;
"")
	scan dir "$root"
	if [ -n "${BASE_SHA:-}" ] && [ -n "${HEAD_SHA:-}" ]; then
		scan git --log-opts="$BASE_SHA..$HEAD_SHA" "$root"
		echo "ok: no secrets in the working tree or in commits $BASE_SHA..$HEAD_SHA"
	else
		echo "ok: no secrets in the working tree"
	fi
	;;
*)
	echo "FAIL unknown argument $1" >&2
	exit 1
	;;
esac
