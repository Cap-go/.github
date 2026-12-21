#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_COMPAT_RE = /\bsourceCompatibility\s*=?\s*JavaVersion\.VERSION_21\b/;
const TARGET_COMPAT_RE = /\btargetCompatibility\s*=?\s*JavaVersion\.VERSION_21\b/;

const KOTLIN_PLUGIN_RE =
  /\bkotlin-android\b|org\.jetbrains\.kotlin\.android\b|kotlin\s*\(\s*["']android["']\s*\)/;
const KOTLIN_OPTIONS_RE = /\bkotlinOptions\b|\bcompilerOptions\b/;

const JVM_TARGET_21_RE =
  /\bjvmTarget\s*=\s*['"]21['"]|\bjvmTarget\s*=\s*JvmTarget\.JVM_21\b|\bJvmTarget\.JVM_21\b|\bjvmToolchain\s*\(\s*21\s*\)/;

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

  if (!SOURCE_COMPAT_RE.test(stripped)) {
    return {
      ok: false,
      message:
        'sourceCompatibility must be set to JavaVersion.VERSION_21 (e.g. sourceCompatibility JavaVersion.VERSION_21).',
    };
  }

  if (!TARGET_COMPAT_RE.test(stripped)) {
    return {
      ok: false,
      message:
        'targetCompatibility must be set to JavaVersion.VERSION_21 (e.g. targetCompatibility JavaVersion.VERSION_21).',
    };
  }

  if (usesKotlin(stripped) && !JVM_TARGET_21_RE.test(stripped)) {
    return {
      ok: false,
      message:
        'Kotlin is used in android/build.gradle; set jvmTarget to 21 (e.g. jvmTarget = "21", JvmTarget.JVM_21, or jvmToolchain(21)).',
    };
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