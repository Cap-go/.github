#!/usr/bin/env bash
set -euo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ACTION_DIR="$(cd "$TEST_DIR/.." && pwd)"
INIT="$ACTION_DIR/check-java-21.init.gradle"
FAKE="$TEST_DIR/fake-android.init.gradle"

cd "$TEST_DIR"

run_case() {
  local expect="$1"
  local fixture="$2"
  local build_file="$TEST_DIR/$fixture/build.gradle"
  local log
  log="$(mktemp)"
  set +e
  ./gradlew --no-daemon --no-configure-on-demand \
    --init-script "$FAKE" \
    --init-script "$INIT" \
    -PcapgoJava21TargetBuildFile="$build_file" \
    :capgoCheckJava21 >"$log" 2>&1
  local status=$?
  set -e
  if [ "$expect" = pass ] && [ "$status" -eq 0 ]; then
    :
  elif [ "$expect" = fail ] && [ "$status" -ne 0 ] && grep -q 'Java 21 check failed' "$log"; then
    :
  else
    echo "Fixture $fixture expected $expect but got status $status" >&2
    cat "$log" >&2
    rm -f "$log"
    exit 1
  fi
  rm -f "$log"
}

run_case pass java-implicit
run_case fail java-explicit-non21
run_case pass kotlin-implicit
run_case fail kotlin-explicit-non21
run_case fail kotlin-kapt-stubs-non21

echo 'check-java-21 init script tests passed'