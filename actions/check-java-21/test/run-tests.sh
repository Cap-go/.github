#!/usr/bin/env bash
set -euo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ACTION_DIR="$(cd "$TEST_DIR/.." && pwd)"
INIT="$ACTION_DIR/check-java-21.init.gradle"
FAKE="$TEST_DIR/fake-android.init.gradle"

cd "$TEST_DIR"

transient_repo_error() {
  grep -Eq 'status code 429|Too Many Requests|Received status code 5[0-9][0-9]|Read timed out|Connect timed out|Connection reset' "$1"
}

run_case() {
  local expect="$1"
  local fixture="$2"
  local needle="${3:-}"
  local project_dir="$TEST_DIR/$fixture"
  local build_file="$project_dir/build.gradle"
  local log
  log="$(mktemp)"
  local attempt
  local status=1
  for attempt in 1 2 3 4; do
    set +e
    ./gradlew --no-daemon --no-configure-on-demand \
      -p "$project_dir" \
      --init-script "$FAKE" \
      --init-script "$INIT" \
      -PcapgoJava21TargetBuildFile="$build_file" \
      :capgoCheckJava21 >"$log" 2>&1
    status=$?
    set -e
    if [ "$status" -eq 0 ] || ! transient_repo_error "$log" || [ "$attempt" -eq 4 ]; then
      break
    fi
    local sleep_sec=$((20 + RANDOM % 30))
    echo "Transient repository error in $fixture, retrying in ${sleep_sec}s (attempt $attempt of 4)" >&2
    sleep "$sleep_sec"
  done
  if [ "$expect" = pass ] && [ "$status" -eq 0 ]; then
    :
  elif [ "$expect" = fail ] && [ "$status" -ne 0 ] && grep -q 'Java 21 check failed' "$log" && { [ -z "$needle" ] || grep -qF "$needle" "$log"; }; then
    :
  else
    echo "Fixture $fixture expected $expect (needle=${needle:-none}) but got status $status" >&2
    cat "$log" >&2
    rm -f "$log"
    exit 1
  fi
  rm -f "$log"
}

run_case pass java-implicit ''
run_case fail java-explicit-non21 'javaCompiler'
run_case pass kotlin-implicit ''
run_case fail kotlin-explicit-non21 'kotlinJavaToolchain'
run_case fail kotlin-kapt-stubs-non21 'kaptGenerateStubsKotlin'

echo 'check-java-21 init script tests passed'