#!/usr/bin/env bash
set -euo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ACTION_DIR="$(cd "$TEST_DIR/.." && pwd)"
INIT="$ACTION_DIR/check-java-21.init.gradle"
FAKE="$TEST_DIR/fake-android.init.gradle"

export GRADLE_USER_HOME="${GRADLE_USER_HOME:-$TEST_DIR/.gradle-user-home}"
mkdir -p "$GRADLE_USER_HOME"

cd "$TEST_DIR"

run_case() {
  local expect="$1"
  local fixture="$2"
  local needle="${3:-}"
  local project_dir="$TEST_DIR/$fixture"
  local build_file="$project_dir/build.gradle"
  local log
  log="$(mktemp)"
  set +e
  ./gradlew --no-daemon --no-configure-on-demand \
    -p "$project_dir" \
    --init-script "$FAKE" \
    --init-script "$INIT" \
    -PcapgoJava21TargetBuildFile="$build_file" \
    :capgoCheckJava21 >"$log" 2>&1
  local status=$?
  set -e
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