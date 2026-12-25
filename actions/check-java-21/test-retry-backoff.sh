#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=retry-backoff.sh
source "$SCRIPT_DIR/retry-backoff.sh"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_le() {
  local label=$1
  local actual=$2
  local max=$3
  if [ "$actual" -gt "$max" ]; then
    fail "$label: $actual > $max"
  fi
}

assert_eq() {
  local label=$1
  local actual=$2
  local expected=$3
  if [ "$actual" != "$expected" ]; then
    fail "$label: expected $expected, got $actual"
  fi
}

# Worst-case jitter on all three transient sleeps must stay within the budget.
CAPGO_CHECK_JAVA21_TEST_JITTER_SEC=29
sleep_total_sec=0
for attempt in 1 2 3; do
  sleep_sec="$(capgo_check_java21_retry_sleep_seconds "$attempt" "$sleep_total_sec")"
  sleep_total_sec=$((sleep_total_sec + sleep_sec))
done
assert_le "worst-case total retry sleep" "$sleep_total_sec" "$CAPGO_CHECK_JAVA21_RETRY_SLEEP_BUDGET_SEC"
assert_eq "worst-case total retry sleep exact cap" "$sleep_total_sec" "$CAPGO_CHECK_JAVA21_RETRY_SLEEP_BUDGET_SEC"

unset CAPGO_CHECK_JAVA21_TEST_JITTER_SEC

# Zero jitter: bases alone must not exceed the budget.
sleep_total_sec=0
CAPGO_CHECK_JAVA21_TEST_JITTER_SEC=0
for attempt in 1 2 3; do
  sleep_sec="$(capgo_check_java21_retry_sleep_seconds "$attempt" "$sleep_total_sec")"
  sleep_total_sec=$((sleep_total_sec + sleep_sec))
done
assert_le "zero-jitter total retry sleep" "$sleep_total_sec" "$CAPGO_CHECK_JAVA21_RETRY_SLEEP_BUDGET_SEC"
assert_eq "zero-jitter bases sum" "$sleep_total_sec" "$((25 + 50 + 75))"
unset CAPGO_CHECK_JAVA21_TEST_JITTER_SEC

# Last sleep is clipped when the budget is almost exhausted.
sleep_sec="$(capgo_check_java21_retry_sleep_seconds 3 170)"
assert_eq "budget clip on attempt 3" "$sleep_sec" "10"

# Attempt bases and jitter range for a single retry.
CAPGO_CHECK_JAVA21_TEST_JITTER_SEC=0
assert_eq "attempt 1 base" "$(capgo_check_java21_retry_sleep_seconds 1 0)" "25"
CAPGO_CHECK_JAVA21_TEST_JITTER_SEC=15
assert_eq "attempt 2 with jitter" "$(capgo_check_java21_retry_sleep_seconds 2 0)" "$((50 + 15))"
unset CAPGO_CHECK_JAVA21_TEST_JITTER_SEC

# Live jitter stays in [base, base + jitter_max - 1].
for attempt in 1 2 3; do
  base="${CAPGO_CHECK_JAVA21_RETRY_BASES_SEC[$((attempt - 1))]}"
  max_sleep=$((base + CAPGO_CHECK_JAVA21_RETRY_JITTER_MAX - 1))
  for _ in $(seq 1 40); do
    sleep_sec="$(capgo_check_java21_retry_sleep_seconds "$attempt" 0)"
    assert_le "attempt $attempt random sleep max" "$sleep_sec" "$max_sleep"
    if [ "$sleep_sec" -lt "$base" ]; then
      fail "attempt $attempt random sleep below base: $sleep_sec < $base"
    fi
  done
done

echo "OK: retry-backoff tests passed"