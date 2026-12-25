#!/usr/bin/env bash
set -euo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ACTION_DIR="$(cd "$TEST_DIR/.." && pwd)"
INIT="$ACTION_DIR/check-java-21.init.gradle"
FAKE="$TEST_DIR/fake-android.init.gradle"

export GRADLE_USER_HOME="${GRADLE_USER_HOME:-$TEST_DIR/.gradle-user-home}"
mkdir -p "$GRADLE_USER_HOME"

# A runner newer than 21 is needed to prove that matching the runner JDK does not hide an explicit toolchain.
JAVA_24_HOME="${JAVA_HOME_24_X64:-${JAVA_HOME_24_ARM64:-}}"
if [ ! -x "$JAVA_24_HOME/bin/java" ]; then
  echo 'JDK 24 is required: set JAVA_HOME_24_X64 or JAVA_HOME_24_ARM64' >&2
  exit 1
fi
JAVA_24_INSTALLATIONS="-Porg.gradle.java.installations.paths=$JAVA_24_HOME${JAVA_HOME:+,$JAVA_HOME}"

cd "$TEST_DIR"

run_case() {
  local expect="$1"
  local fixture="$2"
  local needle="${3:-}"
  shift 3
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
    ${@+"$@"} \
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
run_case fail kotlin-uninspectable-toolchain 'javaVersion is 22 and could not be inspected' -PcapgoTestKotlinToolchain=22
run_case fail kotlin-uninspectable-toolchain 'javaVersion is 22 and could not be inspected' -PcapgoTestKotlinToolchain=22 -PcapgoTestProvidedJvm=finalized
run_case pass kotlin-uninspectable-toolchain '' -PcapgoTestKotlinToolchain=21
JAVA_HOME="$JAVA_24_HOME" run_case fail kotlin-explicit-non21 'kotlinJavaToolchain javaVersion is 24' \
  -PcapgoTestKotlinToolchain=24 "$JAVA_24_INSTALLATIONS"

# Implicit compilers may follow a newer runner; explicit ones may not, however they are assigned.
JAVA_HOME="$JAVA_24_HOME" run_case pass java-implicit ''
JAVA_HOME="$JAVA_24_HOME" run_case pass java-implicit '' -PcapgoTestReadCompiler=true
run_case fail java-explicit-non21 'javaCompiler languageVersion is 24' \
  -PcapgoTestJavaToolchain=24 -PcapgoTestConcreteCompiler=true "$JAVA_24_INSTALLATIONS"
JAVA_HOME="$JAVA_24_HOME" run_case fail java-explicit-non21 'javaCompiler languageVersion is 24' \
  -PcapgoTestJavaToolchain=24 "$JAVA_24_INSTALLATIONS"
JAVA_HOME="$JAVA_24_HOME" run_case fail java-explicit-non21 'javaCompiler languageVersion is 24' \
  -PcapgoTestJavaToolchain=24 -PcapgoTestReadCompiler=true "$JAVA_24_INSTALLATIONS"
JAVA_HOME="$JAVA_24_HOME" run_case fail java-explicit-non21 'javaCompiler languageVersion is 24' \
  -PcapgoTestJavaToolchain=unspecified -PcapgoTestConcreteCompiler=true
JAVA_HOME="$JAVA_24_HOME" run_case fail java-explicit-non21 'javaCompiler languageVersion is 24' \
  -PcapgoTestJavaToolchain=unspecified -PcapgoTestConcreteCompiler=true -PcapgoTestReadCompiler=true

# An unavailable toolchain must be reported even when it was not assigned explicitly.
run_case fail java-implicit 'javaCompiler could not be resolved' -PcapgoTestConventionToolchain=99
run_case fail kotlin-uninspectable-toolchain 'Kotlin kotlinJavaToolchain could not be resolved' \
  -PcapgoTestKotlinToolchain=unavailable -PcapgoTestProvidedJvm=implicit

# Reading the Kotlin toolchain during configuration must not change how it is classified.
JAVA_HOME="$JAVA_24_HOME" run_case pass kotlin-implicit ''
JAVA_HOME="$JAVA_24_HOME" run_case pass kotlin-implicit '' -PcapgoTestReadToolchain=configuration
JAVA_HOME="$JAVA_24_HOME" run_case fail kotlin-explicit-non21 'kotlinJavaToolchain javaVersion is 24 (expected 21)' \
  -PcapgoTestKotlinToolchain=24 -PcapgoTestReadToolchain=configuration "$JAVA_24_INSTALLATIONS"
JAVA_HOME="$JAVA_24_HOME" run_case fail kotlin-explicit-non21 'kotlinJavaToolchain javaVersion is 24 (expected 21)' \
  -PcapgoTestKotlinToolchain=unspecified -PcapgoTestReadToolchain=afterEvaluate "$JAVA_24_INSTALLATIONS"

echo 'check-java-21 init script tests passed'