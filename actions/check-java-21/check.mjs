#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED_JAVA_COMPAT_VALUE = 'JavaVersion.VERSION_21';

const JVM_TOOLCHAIN_RE = /\bjvmToolchain\s*\(\s*(\d+)\s*\)/g;

const KOTLIN_PLUGIN_RE =
  /\bkotlin-android\b|org\.jetbrains\.kotlin\.android\b|kotlin\s*\(\s*["']android["']\s*\)/;
const KOTLIN_OPTIONS_RE = /\bkotlinOptions\b|\bcompilerOptions\b/;

const ASSIGNMENT_SEPARATOR = '(?:[ \\t]*=[ \\t]*|[ \\t]+)';
const ASSIGNMENT_VALUE = '([^=\\s\\r\\n;{}][^\\r\\n;{}]*)';

const JVM_TARGET_SET_RE =
  /\bjvmTarget\.set\s*\(\s*(?:org\.jetbrains\.kotlin\.gradle\.dsl\.)?JvmTarget\.JVM_(\d+)\b/g;

const JVM_TARGET_ENUM_21_RE = /\bJvmTarget\.JVM_21\b/;

/**
 * @param {string} identifier
 * @returns {RegExp}
 */
export function createIdentifierAssignmentRe(identifier) {
  return new RegExp(
    String.raw`\b${identifier}${ASSIGNMENT_SEPARATOR}${ASSIGNMENT_VALUE}`,
    'g',
  );
}

/**
 * @param {string} code
 * @returns {string}
 */
export function stripComments(code) {
  let result = '';
  let i = 0;
  const len = code.length;

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];

    if (ch === '"' || ch === "'") {
      const quote = ch;
      result += quote;
      i += 1;
      while (i < len) {
        if (code[i] === '\\' && i + 1 < len) {
          result += code[i] + code[i + 1];
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          result += quote;
          i += 1;
          break;
        }
        result += code[i];
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < len && code[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    result += ch;
    i += 1;
  }

  return result;
}

/**
 * @param {string} stripped
 * @returns {boolean}
 */
export function usesKotlin(stripped) {
  return KOTLIN_PLUGIN_RE.test(stripped) || KOTLIN_OPTIONS_RE.test(stripped);
}

/**
 * @param {string} raw
 * @returns {string}
 */
export function normalizeCompatAssignmentValue(raw) {
  return raw.trim().replace(/,+$/, '');
}

/**
 * @param {string} value
 * @returns {boolean}
 */
export function isAllowedJavaCompatValue(value) {
  return normalizeCompatAssignmentValue(value) === ALLOWED_JAVA_COMPAT_VALUE;
}

/**
 * @param {string} stripped
 * @param {'sourceCompatibility' | 'targetCompatibility'} label
 * @returns {string[]}
 */
export function collectCompatibilityAssignments(stripped, label) {
  const values = [];
  for (const match of stripped.matchAll(createIdentifierAssignmentRe(label))) {
    values.push(normalizeCompatAssignmentValue(match[1]));
  }
  for (const match of stripped.matchAll(
    new RegExp(String.raw`\b${label}\.set\s*\(\s*([^)]+)\)`, 'g'),
  )) {
    values.push(normalizeCompatAssignmentValue(match[1]));
  }
  return values;
}

/**
 * @param {string} raw
 * @returns {string | null}
 */
export function parseJvmTargetVersionFromAssignment(raw) {
  const value = normalizeCompatAssignmentValue(raw);
  const quoted = value.match(/^['"](\d+)['"]$/);
  if (quoted) {
    return quoted[1];
  }
  const enumMatch = value.match(/JvmTarget\.JVM_(\d+)/);
  if (enumMatch) {
    return enumMatch[1];
  }
  return null;
}

/**
 * @param {string} stripped
 * @param {'sourceCompatibility' | 'targetCompatibility'} label
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function validateJavaVersionAssignments(stripped, label) {
  const assignments = collectCompatibilityAssignments(stripped, label);

  if (assignments.length === 0) {
    return {
      ok: false,
      message: `${label} must be set to JavaVersion.VERSION_21 (e.g. ${label} JavaVersion.VERSION_21).`,
    };
  }

  if (assignments.some((value) => !isAllowedJavaCompatValue(value))) {
    return {
      ok: false,
      message: `Every ${label} assignment must be JavaVersion.VERSION_21; found conflicting values.`,
    };
  }

  return { ok: true };
}

/**
 * @param {string} stripped
 * @returns {string[]}
 */
export function collectJvmToolchainVersions(stripped) {
  return [...stripped.matchAll(JVM_TOOLCHAIN_RE)].map((match) => match[1]);
}

/**
 * @param {string} stripped
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function validateJvmToolchainCalls(stripped) {
  const versions = collectJvmToolchainVersions(stripped);
  if (versions.length === 0) {
    return { ok: true };
  }

  if (versions.some((version) => version !== '21')) {
    return {
      ok: false,
      message: 'Every jvmToolchain() call must use 21 (e.g. jvmToolchain(21)).',
    };
  }

  return { ok: true };
}

/**
 * @param {string} stripped
 * @returns {string[]}
 */
export function collectExplicitJvmTargetVersions(stripped) {
  const versions = [];
  for (const match of stripped.matchAll(createIdentifierAssignmentRe('jvmTarget'))) {
    const version = parseJvmTargetVersionFromAssignment(match[1]);
    versions.push(version ?? 'invalid');
  }
  for (const match of stripped.matchAll(JVM_TARGET_SET_RE)) {
    versions.push(match[1]);
  }
  return versions;
}

/**
 * @param {string} stripped
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function validateKotlinJvmTarget(stripped) {
  const explicit = collectExplicitJvmTargetVersions(stripped);

  if (explicit.length > 0) {
    if (explicit.every((v) => v === '21')) {
      return { ok: true };
    }
    return {
      ok: false,
      message:
        'Every explicit jvmTarget assignment must target JVM 21; jvmToolchain(21) does not override a non-21 jvmTarget.',
    };
  }

  const toolchainVersions = collectJvmToolchainVersions(stripped);
  if (toolchainVersions.includes('21') || JVM_TARGET_ENUM_21_RE.test(stripped)) {
    return { ok: true };
  }

  return {
    ok: false,
    message:
      'Kotlin is used in android/build.gradle; set jvmTarget to 21 (e.g. jvmTarget = "21", JvmTarget.JVM_21, or jvmToolchain(21)).',
  };
}

/**
 * @param {string} content
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function validateGradleContent(content) {
  const stripped = stripComments(content);

  if (!/\bcompileOptions\b/.test(stripped)) {
    return {
      ok: false,
      message:
        'android/build.gradle must define compileOptions with Java 21 sourceCompatibility and targetCompatibility.',
    };
  }

  const sourceResult = validateJavaVersionAssignments(stripped, 'sourceCompatibility');
  if (!sourceResult.ok) {
    return sourceResult;
  }

  const targetResult = validateJavaVersionAssignments(stripped, 'targetCompatibility');
  if (!targetResult.ok) {
    return targetResult;
  }

  const toolchainResult = validateJvmToolchainCalls(stripped);
  if (!toolchainResult.ok) {
    return toolchainResult;
  }

  if (usesKotlin(stripped)) {
    const kotlinResult = validateKotlinJvmTarget(stripped);
    if (!kotlinResult.ok) {
      return kotlinResult;
    }
  }

  return { ok: true };
}

/**
 * @param {string} gradlePath
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function checkGradleFile(gradlePath) {
  if (!fs.existsSync(gradlePath)) {
    return {
      ok: false,
      message: `Gradle file not found: ${gradlePath}`,
    };
  }

  const content = fs.readFileSync(gradlePath, 'utf8');
  return validateGradleContent(content);
}

function main() {
  const gradlePath = process.env.GRADLE_PATH ?? 'android/build.gradle';
  const result = checkGradleFile(gradlePath);

  if (!result.ok) {
    console.error(`check-java-21 failed: ${result.message}`);
    process.exit(1);
  }

  console.log(`check-java-21 passed for ${gradlePath}`);
}

const executedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (executedPath === fileURLToPath(import.meta.url)) {
  main();
}