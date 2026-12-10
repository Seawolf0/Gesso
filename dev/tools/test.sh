#!/bin/sh
# Headless checks in WebKit (same engine as Safari):
#   1. syntax-check every extension script with JavaScriptCore
#   2. run dev/tests/tests.js against the real extension code
# Usage: dev/tools/test.sh
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BIN="${TMPDIR:-/tmp}/gesso-dev/webkit-run"; mkdir -p "$(dirname "$BIN")"
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc

echo "› Syntax check"
fail=0
for f in $(find "$ROOT/extension/src" -name '*.js'); do
  # jsc -e compiles without running: wrap the file in a never-called function.
  if ! "$JSC" -e "new Function(readFile('$f'))" >/dev/null 2>&1; then
    echo "  syntax error: ${f#$ROOT/}"; "$JSC" -e "new Function(readFile('$f'))" 2>&1 | head -3; fail=1
  fi
done
[ $fail -eq 0 ] && echo "  ok"

"$ROOT/dev/tools/gen-preview-scripts.sh"
if [ ! -x "$BIN" ] || [ "$ROOT/dev/tools/webkit-run.swift" -nt "$BIN" ]; then
  echo "› Compiling WebKit runner"
  swiftc -O -o "$BIN" "$ROOT/dev/tools/webkit-run.swift"
fi

echo "› Unit tests"
cd "$ROOT"
# The stall tests wait out (shortened) time limits; offscreen WebKit stretches timers, hence --timeout.
"$BIN" "dev/preview/index.html?test=1" --timeout 240 --wait "window.__testResults" --eval "JSON.stringify(window.__testResults)" | grep -E 'FAIL|passed|\[eval\]|uncaught|unhandled' || true
# Interaction checks on the running app: palette, shortcuts, settings, popup summary.
echo "› UI checks"
# Served on localhost, not file://: the cross-tab settings ping (BroadcastChannel)
# needs a real origin; WebKit doesn't deliver it on file:// (an opaque origin).
PORT=$((20000 + $$ % 20000))
python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$ROOT" >/dev/null 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null' EXIT
for _ in 1 2 3 4 5 6 7 8 9 10; do curl -sf "http://127.0.0.1:$PORT/dev/preview/index.html" >/dev/null && break; sleep 0.3; done
# Offscreen WebKit stretches short timers to 1 s after a few seconds, so this needs more than the default 15 s.
UI_OUT="${TMPDIR:-/tmp}/gesso-dev/ui-checks.txt"
"$BIN" "http://127.0.0.1:$PORT/dev/preview/index.html?uicheck=1&noanim=1&latency=0" --timeout 240 --wait "window.__uiChecks" --eval "JSON.stringify(window.__uiChecks)" > "$UI_OUT" 2>&1 || true
grep -E 'FAIL|\[eval\]|uncaught|unhandled|\[timeout\]' "$UI_OUT"
grep -q '"failed":0' "$UI_OUT" || fail=1
# Stop the server now: later steps 'wait' for their own background jobs.
kill $SERVER 2>/dev/null || true; wait $SERVER 2>/dev/null || true; trap - EXIT
# Never blank: page replaced, document cleared, cache restore, dead extension, render errors.
echo "› Never-blank checks"
H_OUT="${TMPDIR:-/tmp}/gesso-dev/health-checks.txt"
"$BIN" "dev/preview/index.html?health=1&noanim=1&latency=0" --timeout 180 --wait "window.__healthChecks" --eval "JSON.stringify(window.__healthChecks)" > "$H_OUT" 2>&1 || true
grep -E 'FAIL|\[eval\]|uncaught|unhandled|\[timeout\]' "$H_OUT"
grep -q '"failed":0' "$H_OUT" || fail=1
# Accessibility audit: every route + main dialogs, for every built-in
# theme in dark and light (six runs at a time).
echo "› Accessibility audit"
THEME_IDS="$(sed -n "s/^ *id: '\([a-z0-9]*\)', group: .*/\1/p" "$ROOT/extension/src/shared/themes.js")"
for th in $THEME_IDS; do
  for t in dark light; do
    "$BIN" "dev/preview/index.html?a11y=1&noanim=1&latency=0&theme=$t&themeId=$th" --timeout 150 --wait "window.__a11y" --eval "window.__a11y.count" > "${TMPDIR:-/tmp}/gesso-dev/a11y-$th-$t.txt" 2>&1 &
    while [ "$(jobs -r | wc -l)" -ge 6 ]; do sleep 0.3; done
  done
done
wait
for th in $THEME_IDS; do
  for t in dark light; do
    A11Y_OUT="${TMPDIR:-/tmp}/gesso-dev/a11y-$th-$t.txt"
    sed -n 's/^\[console\] error: \(A11Y .*\)/  \1/p' "$A11Y_OUT"
    if grep -q '^\[eval\] 0$' "$A11Y_OUT"; then echo "  [$th $t] no findings"; else echo "  [$th $t] FAIL"; fail=1; fi
  done
done
# Toolbar popup renders from a real summary (and with none).
echo "› Popup"
for st in full empty "full&themeId=paper&theme=light" "full&themeId=harbor"; do
  "$BIN" "dev/preview/popup.html?state=$st" --wait "window.__popupReady" --eval "document.getElementById('app').innerText.length > 40 && !/undefined|NaN/.test(document.getElementById('app').innerText)" 2>/dev/null | grep -qE '^\[eval\] (true|1)$' && echo "  ok [$st]" || { echo "  FAIL popup [$st]"; fail=1; }
done
# The popup repaints when a Canvas tab changes the theme, even without a storage event.
"$BIN" "dev/preview/popup.html?state=full&live=1" --wait "window.__liveResult !== undefined" --eval "window.__liveResult" 2>/dev/null | grep -qE '^\[eval\] (true|1)$' && echo "  ok [live theme change]" || { echo "  FAIL popup [live theme change]"; fail=1; }
# Native-page dark mode: launcher visible, fixed elements in place,
# background-image photos kept natural (pixel-checked), in dark and light.
echo "› Native dark-mode checks"
for mode in "" "&light=1"; do
  OUT="${TMPDIR:-/tmp}/gesso-dev/native-check.txt"; PNG="${TMPDIR:-/tmp}/gesso-dev/native-check.png"
  "$BIN" "dev/preview/native.html?noanim=1&check=1$mode" --wait "window.__nativeChecks" --eval "JSON.stringify(window.__nativeChecks)" \
    --png "$PNG" --width 1100 --height 900 --full > "$OUT" 2>&1 || true
  echo "  [${mode:-dark}]"
  python3 "$ROOT/dev/tools/check-native.py" "$OUT" "$PNG" 2 || fail=1
done
exit $fail
