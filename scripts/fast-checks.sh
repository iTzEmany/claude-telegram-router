#!/usr/bin/env bash
# Fast checks: lint + secret guard (works before the first commit).
set -euo pipefail
cd "$(dirname "$0")/.."
bunx biome check .
bash packaging/test_ctg.sh
bash packaging/test_ctg_lines.sh
python3 -m unittest discover -s packaging -p 'test_*.py'
files=$(git ls-files --cached --others --exclude-standard)
bad=$(printf '%s\n' "$files" | grep -E '(^|/)\.env$' || true)
[ -z "$bad" ] || { echo "forbidden .env file: $bad" >&2; exit 1; }
hits=$(printf '%s\n' "$files" | while read -r f; do [ -f "$f" ] && [ "$f" != "scripts/fast-checks.sh" ] && grep -lE '[0-9]{8,10}:[A-Za-z0-9_-]{35}' -- "$f" || true; done)
[ -z "$hits" ] || { echo "possible Telegram token in: $hits" >&2; exit 1; }
# test dirs only through tmpDir() (src/test/setup.ts): under os.tmpdir(), never /dev/shm
shm=$(git grep --untracked -nE "/dev/shm|mkdtemp" -- src ":!src/test/setup.ts" || true)
[ -z "$shm" ] || { printf "test dir outside tmpDir() (src/test/setup.ts):\n%s\n" "$shm" >&2; exit 1; }
# child processes: Bun.spawn/spawnSync in src/ only in proc.ts, or marked (`long-lived`/`deadline` on the line above, `timeout:` before the call closes below)
sp=$(git ls-files --cached --others --exclude-standard -- 'src/*.ts' | grep -vE '\.test\.ts$|^src/shared/proc\.ts$' | xargs awk '/Bun\.spawn(Sync)?\(|[^.]spawnSync\(/ { ok = (prev ~ /long-lived|deadline/); for (i = 0; i < 3 && !ok; i++) { if ((getline nx) <= 0) break; if (nx ~ /timeout:/) ok = 1 } if (!ok) print FILENAME ":" FNR ": " $0 } { prev = $0 }' || true)
[ -z "$sp" ] || { printf "unbounded child process (use runCapture/runBounded, or mark long-lived):\n%s\n" "$sp" >&2; exit 1; }
# sendMessage/editMessageText with formatted text (head(/card(/notice( or <b>/<code>) needs parse_mode, HTML or plain( before the call closes
pm=$(git ls-files --cached --others --exclude-standard -- 'src/router/*.ts' | grep -vE '\.test\.ts$' | while read -r f; do awk -v F="$f" '{ b[NR] = $0 } END { for (n = 1; n <= NR; n++) if (b[n] ~ /(sendMessage|editMessageText)\(/) { blk = ""; match(b[n], /^ */); ind = RLENGTH; for (k = n; k <= NR; k++) { blk = blk "\n" b[k]; if (k > n) { match(b[k], /^ */); if (RLENGTH <= ind && b[k] ~ /^ *\)/) break } } if (blk ~ /(head|card|notice)\(|<b>|<code>/ && blk !~ /parse_mode|HTML|plain\(/) print F ":" n ": " b[n] } }' "$f"; done || true)
[ -z "$pm" ] || { printf "formatted text sent without parse_mode/HTML/plain():\n%s\n" "$pm" >&2; exit 1; }
echo "fast checks ok"
