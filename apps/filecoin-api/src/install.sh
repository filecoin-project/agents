#!/bin/sh
# Installs the standalone `filecoin` CLI executable on macOS and Linux.
#
# Usage:
#   curl -fsSL https://api.filecoin.io/install | sh
#
# Environment variables:
#   FILECOIN_INSTALL_DIR       Target directory (default: $HOME/.local/bin)
#   FILECOIN_VERSION           Install a specific version (for example 0.9.0)
#   FILECOIN_MANIFEST_URL      Override manifest URL (default: https://api.filecoin.io/latest.json)
#   FILECOIN_RELEASES_BASE_URL Override GitHub release download base URL

set -eu

MANIFEST_URL="${FILECOIN_MANIFEST_URL:-https://api.filecoin.io/latest.json}"
RELEASES_BASE_URL="${FILECOIN_RELEASES_BASE_URL:-https://github.com/filecoin-project/agents/releases/download}"
INSTALL_DIR="${FILECOIN_INSTALL_DIR:-${HOME}/.local/bin}"

fail() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    fail "required command not found: $1"
  fi
}

check_url() {
  case "$1" in
    https://*|http://127.0.0.1:*|http://localhost:*)
      ;;
    *)
      fail "refusing non-HTTPS download URL: $1"
      ;;
  esac
}

check_sha256_format() {
  case "$1" in
    *[!0-9a-f]*)
      fail "invalid SHA-256 checksum: $1"
      ;;
  esac
  if [ "${#1}" -ne 64 ]; then
    fail "invalid SHA-256 checksum length: $1"
  fi
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print tolower($1) }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print tolower($1) }'
  else
    fail "sha256sum or shasum is required to verify the download"
  fi
}

detect_os() {
  case "$(uname -s)" in
    Darwin)
      printf 'darwin'
      ;;
    Linux)
      printf 'linux'
      ;;
    MINGW*|MSYS*|CYGWIN*)
      fail 'Windows is not supported by this installer; run `powershell -c "irm https://api.filecoin.io/install.ps1 | iex"` in PowerShell, or install via npm'
      ;;
    *)
      fail "unsupported operating system: $(uname -s)"
      ;;
  esac
}

detect_arch() {
  os="$1"
  raw_arch="$(uname -m)"
  if [ "$os" = "darwin" ] && [ "$raw_arch" = "x86_64" ]; then
    # Prefer native arm64 binaries when running inside a Rosetta 2 shell.
    if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || printf '0')" = "1" ]; then
      printf 'arm64'
      return
    fi
  fi
  case "$raw_arch" in
    arm64|aarch64)
      printf 'arm64'
      ;;
    x86_64|amd64)
      printf 'x64'
      ;;
    *)
      fail "unsupported CPU architecture: $raw_arch"
      ;;
  esac
}

check_linux_libc() {
  if command -v ldd >/dev/null 2>&1; then
    if (ldd --version 2>&1 || true) | grep -qi musl; then
      fail "musl Linux (such as Alpine) is not supported by standalone binaries yet; install via npm instead (npm install --global filecoin)"
    fi
    return
  fi
  for loader in /lib/ld-musl-*.so*; do
    if [ -e "$loader" ]; then
      fail "musl Linux (such as Alpine) is not supported by standalone binaries yet; install via npm instead (npm install --global filecoin)"
    fi
  done
}

need_cmd curl
need_cmd awk
need_cmd mktemp

os="$(detect_os)"
if [ "$os" = "linux" ]; then
  check_linux_libc
fi
arch="$(detect_arch "$os")"
target="${os}-${arch}"
binary_name="filecoin-${target}"

if [ -n "${FILECOIN_VERSION:-}" ]; then
  version="${FILECOIN_VERSION#v}"
  case "$version" in
    ""|*/*|*..*|*[!0-9A-Za-z.+-]*)
      fail "invalid FILECOIN_VERSION: ${FILECOIN_VERSION}"
      ;;
  esac
  check_url "$RELEASES_BASE_URL"
  tag="filecoin-cli-v${version}"
  checksums_url="${RELEASES_BASE_URL}/${tag}/checksums.txt"
  download_url="${RELEASES_BASE_URL}/${tag}/${binary_name}"
  checksums="$(curl -fsSL "$checksums_url")" || fail "failed to download ${checksums_url}"
  expected_sha256="$(printf '%s\n' "$checksums" | awk -v file="$binary_name" '$2 == file { print tolower($1); exit }')"
  if [ -z "$expected_sha256" ]; then
    fail "no checksum found for ${binary_name} in ${checksums_url}"
  fi
else
  check_url "$MANIFEST_URL"
  manifest="$(curl -fsSL -H 'Accept: application/json' "$MANIFEST_URL")" || fail "failed to fetch release manifest from ${MANIFEST_URL}"
  parsed="$(printf '%s\n' "$manifest" | awk -v target="$target" '
    function extract_string(text, key,    pattern, rest) {
      pattern = "\"" key "\"[[:space:]]*:[[:space:]]*\""
      if (match(text, pattern)) {
        rest = substr(text, RSTART + RLENGTH)
        if (match(rest, /^[^"]*/)) {
          return substr(rest, 1, RLENGTH)
        }
      }
      return ""
    }
    BEGIN { content = "" }
    { content = content " " $0 }
    END {
      version = extract_string(content, "version")
      if (!match(content, "\"" target "\"[[:space:]]*:[[:space:]]*\\{")) {
        exit 2
      }
      block = substr(content, RSTART + RLENGTH)
      end_idx = index(block, "}")
      if (end_idx == 0) {
        exit 2
      }
      block = substr(block, 1, end_idx - 1)
      url = extract_string(block, "url")
      sha256 = tolower(extract_string(block, "sha256"))
      if (version == "" || url == "" || sha256 == "") {
        exit 2
      }
      printf "%s\t%s\t%s\n", version, url, sha256
    }
  ')" || fail "no release asset found for ${target} in ${MANIFEST_URL}"

  IFS="$(printf '\t')" read -r version download_url expected_sha256 <<EOF
$parsed
EOF
fi

check_url "$download_url"
check_sha256_format "$expected_sha256"

mkdir -p "$INSTALL_DIR"
tmp_file="$(mktemp "${INSTALL_DIR}/.filecoin.install.XXXXXX")"
cleanup() {
  if [ -n "${tmp_file:-}" ]; then
    rm -f "$tmp_file"
  fi
}
trap cleanup EXIT INT TERM

printf 'Downloading filecoin %s (%s)...\n' "$version" "$target" >&2
curl -fsSL "$download_url" -o "$tmp_file" || fail "failed to download ${download_url}"

actual_sha256="$(sha256_file "$tmp_file")"
if [ "$actual_sha256" != "$expected_sha256" ]; then
  fail "SHA-256 checksum mismatch for ${binary_name}: expected ${expected_sha256}, got ${actual_sha256}"
fi

chmod 755 "$tmp_file"
# Atomic rename avoids invalidating Apple Silicon's per-inode code-signature cache.
mv -f "$tmp_file" "${INSTALL_DIR}/filecoin"
tmp_file=""

printf 'Installed filecoin %s to %s/filecoin\n' "$version" "$INSTALL_DIR" >&2

case ":${PATH:-}:" in
  *":${INSTALL_DIR}:"*)
    ;;
  *)
    printf '\nAdd %s to your PATH:\n  export PATH="%s:$PATH"\n' "$INSTALL_DIR" "$INSTALL_DIR" >&2
    ;;
esac
