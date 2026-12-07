#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
report=${2:-}
umask 077
temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"' EXIT
docker image save -o "$temporary/image.tar" "${1:?Supply the application image to check}"
python3 scripts/check-release-image.py "$temporary/image.tar" "$temporary/text"
bash scripts/install-gitleaks.sh
binary="${XDG_CACHE_HOME:-$HOME/.cache}/hivemagnus-tools/gitleaks/8.30.1/gitleaks"
for layer in "$temporary/text/"*; do
  (cd "$layer"; "$binary" dir --config "$root/.gitleaks.toml" --gitleaks-ignore-path /dev/null \
    --redact=100 --ignore-gitleaks-allow --no-banner --no-color --log-level=warn .)
done
if [[ -n "$report" ]]; then
  # Match the scanner used for Hive suite images.
  trivy=aquasec/trivy@sha256:be1190afcb28352bfddc4ddeb71470835d16462af68d310f9f4bca710961a41e # 0.70.0
  docker run --rm -v "$temporary/image.tar:/image.tar:ro" "$trivy" \
    image --quiet --scanners vuln --severity HIGH,CRITICAL --format json --input /image.tar >"$report"
fi
