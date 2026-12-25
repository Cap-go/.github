# Shared Maven Central transient retry backoff for check-java-21.
# Sourced from action.yml; tested by test-retry-backoff.sh.

CAPGO_CHECK_JAVA21_RETRY_MAX_ATTEMPTS=4
CAPGO_CHECK_JAVA21_RETRY_SLEEP_BUDGET_SEC=180
CAPGO_CHECK_JAVA21_RETRY_JITTER_MAX=30
CAPGO_CHECK_JAVA21_RETRY_BASES_SEC=(25 50 75)

capgo_check_java21_transient_grep_pattern='status code 429|Too Many Requests|Received status code 5[0-9][0-9]|Read timed out|Connect timed out|Connection reset'

capgo_check_java21_retry_jitter_seconds() {
  if [ -n "${CAPGO_CHECK_JAVA21_TEST_JITTER_SEC:-}" ]; then
    echo "$CAPGO_CHECK_JAVA21_TEST_JITTER_SEC"
    return
  fi
  echo $((RANDOM % CAPGO_CHECK_JAVA21_RETRY_JITTER_MAX))
}

# Prints sleep seconds before the next Gradle attempt (attempt is 1-based, before retry 2/3/4).
capgo_check_java21_retry_sleep_seconds() {
  local attempt=$1
  local sleep_total_sec=$2
  local base="${CAPGO_CHECK_JAVA21_RETRY_BASES_SEC[$((attempt - 1))]}"
  local jitter
  jitter="$(capgo_check_java21_retry_jitter_seconds)"
  local sleep_sec=$((base + jitter))
  local remaining=$((CAPGO_CHECK_JAVA21_RETRY_SLEEP_BUDGET_SEC - sleep_total_sec))
  if [ "$sleep_sec" -gt "$remaining" ]; then
    sleep_sec=$remaining
  fi
  if [ "$sleep_sec" -lt 0 ]; then
    sleep_sec=0
  fi
  echo "$sleep_sec"
}