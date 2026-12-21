#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Strip // line comments, /* block comments *\/, and triple-quoted string bodies
 * while preserving single-line string literals and line numbers.
 * @param {string} source
 * @returns {string}
 */
export function stripComments(source) {
  let out = '';
  let i = 0;
  let quote = null;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote || ch === '\n') {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (
      (ch === '"' && next === '"' && source[i + 2] === '"') ||
      (ch === "'" && next === "'" && source[i + 2] === "'")
    ) {
      const delim = ch.repeat(3);
      out += delim;
      i += 3;
      while (i < source.length && source.slice(i, i + 3) !== delim) {
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (source.slice(i, i + 3) === delim) {
        out += delim;
        i += 3;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') {
          out += '\n';
        }
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Return true if index falls inside a single-line string literal.
 * @param {string} text
 * @param {number} index
 * @returns {boolean}
 */
function isInsideStringLiteral(text, index) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  let quote = null;
  for (let i = lineStart; i < index; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    }
  }
  return quote !== null;
}

const JAVA_21_COMPAT_RE = /^(?:JavaVersion\.VERSION_21|VERSION_21|['"]?(?:21|1\.21)['"]?)$/;
const JVM_21_TARGET_RE = /^(?:(?:org\.jetbrains\.kotlin\.gradle\.dsl\.)?JvmTarget\.JVM_21|JVM_21|['"]?(?:21|1\.21)['"]?)$/;
const TOOLCHAIN_21_RE = /^(?:(?:JavaLanguageVersion\.of\s*\(\s*)?['"]?21['"]?(?:\s*\))?)$/;

/**
 * Extract RHS values for assignments, direct calls, or .set(...) / .convention(...) calls on a property name.
 * @param {string} text
 * @param {string} prop
 * @returns {string[]}
 */
function collectPropertyValues(text, prop) {
  const values = [];
  const patterns = [
    new RegExp(`\\b${prop}[ \\t]*=[ \\t]*([^\\n;{}]+)`, 'g'),
    new RegExp(`\\b${prop}[ \\t]+(?![.=])([^\\n;{}]+)`, 'g'),
    new RegExp(`\\b${prop}[ \\t]*\\(\\s*([^)\\n{}]+)\\s*\\)`, 'g'),
    new RegExp(
      `\\b${prop}\\s*\\.\\s*(?:set|convention)\\s*\\(\\s*((?:JavaLanguageVersion\\.of\\s*\\([^)]*\\)|[^\\n)]+))\\s*\\)`,
      'g',
    ),
  ];

  for (const re of patterns) {
    for (const match of text.matchAll(re)) {
      if (isInsideStringLiteral(text, match.index ?? 0)) {
        continue;
      }
      const value = match[1].trim().replace(/[,;]+$/, '').trim();
      if (value && !value.startsWith('{') && !value.startsWith('(')) {
        values.push(value);
      }
    }
  }
  return values;
}

/**
 * Extract the bodies of named brace blocks like `toolchain { ... }`.
 * @param {string} text
 * @param {string} blockName
 * @returns {string[]}
 */
function extractBlockBodies(text, blockName) {
  const bodies = [];
  const re = new RegExp(`\\b${blockName}\\s*\\{`, 'g');
  for (const match of text.matchAll(re)) {
    const start = (match.index ?? 0) + match[0].length;
    if (isInsideStringLiteral(text, match.index ?? 0)) {
      continue;
    }
    let depth = 1;
    let i = start;
    while (i < text.length && depth > 0) {
      if (text[i] === '{') depth += 1;
      else if (text[i] === '}') depth -= 1;
      i += 1;
    }
    if (depth === 0) {
      bodies.push(text.slice(start, i - 1));
    }
  }
  return bodies;
}

/**
 * Extract arguments from jvmToolchain(...) calls and JDK toolchain languageVersion settings.
 * @param {string} text
 * @returns {string[]}
 */
function collectToolchainValues(text) {
  const values = [];
  for (const match of text.matchAll(/\bjvmToolchain\s*(?:\(\s*([^)\n{}]+)\s*\)|[ \t]+([^\s\n;{}]+))/g)) {
    if (isInsideStringLiteral(text, match.index ?? 0)) {
      continue;
    }
    const raw = (match[1] ?? match[2] ?? '').trim();
    if (raw) {
      values.push(raw);
    }
  }
  for (const body of extractBlockBodies(text, 'toolchain')) {
    for (const value of collectPropertyValues(body, 'languageVersion')) {
      values.push(value);
    }
  }
  for (const value of collectPropertyValues(text, 'languageVersion')) {
    if (/^JavaLanguageVersion\b/.test(value) && !values.includes(value)) {
      values.push(value);
    }
  }
  return values;
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function usesKotlin(text) {
  return (
    /['"]org\.jetbrains\.kotlin\.android['"]/.test(text) ||
    /['"]kotlin-android['"]/.test(text) ||
    /\bkotlin\s*\(\s*['"]android['"]\s*\)/.test(text) ||
    /\b(?:kotlinOptions|compilerOptions)\s*\{/.test(text)
  );
}

/**
 * Validate a Gradle build file for Java 21 configuration.
 * @param {string} filePath
 * @returns {{ ok: boolean, filePath: string, errors: string[] }}
 */
export function checkGradleFile(filePath) {
  const errors = [];
  if (!fs.existsSync(filePath)) {
    return { ok: false, filePath, errors: [`Gradle file not found: ${filePath}`] };
  }

  const stripped = stripComments(fs.readFileSync(filePath, 'utf8'));

  for (const prop of ['sourceCompatibility', 'targetCompatibility']) {
    const values = collectPropertyValues(stripped, prop);
    if (values.length === 0) {
      errors.push(`Missing ${prop} = JavaVersion.VERSION_21`);
    } else if (!values.every((v) => JAVA_21_COMPAT_RE.test(v))) {
      errors.push(`Invalid ${prop} value(s): ${values.join(', ')} (expected Java 21)`);
    }
  }

  const toolchains = collectToolchainValues(stripped);
  const invalidToolchains = toolchains.filter((v) => !TOOLCHAIN_21_RE.test(v));
  if (invalidToolchains.length > 0) {
    errors.push(`Invalid toolchain version(s): ${invalidToolchains.join(', ')} (expected 21)`);
  }
  const hasJava21Toolchain = toolchains.length > 0 && invalidToolchains.length === 0;

  const jvmTargets = collectPropertyValues(stripped, 'jvmTarget');
  const invalidJvmTargets = jvmTargets.filter((v) => !JVM_21_TARGET_RE.test(v));
  if (invalidJvmTargets.length > 0) {
    errors.push(`Invalid Kotlin jvmTarget value(s): ${invalidJvmTargets.join(', ')} (expected 21 / JvmTarget.JVM_21)`);
  }

  if (usesKotlin(stripped) && jvmTargets.length === 0 && !hasJava21Toolchain) {
    errors.push('Kotlin Android module missing jvmTarget = 21 / JvmTarget.JVM_21 or jvmToolchain(21)');
  }

  return { ok: errors.length === 0, filePath, errors };
}

/**
 * Resolve gradle-path with automatic fallback from android/build.gradle to android/build.gradle.kts.
 * @param {string} requestedPath
 * @returns {string}
 */
export function resolveGradlePath(requestedPath) {
  if (fs.existsSync(requestedPath)) {
    return requestedPath;
  }
  if (requestedPath.endsWith('build.gradle')) {
    const ktsCandidate = `${requestedPath}.kts`;
    if (fs.existsSync(ktsCandidate)) {
      return ktsCandidate;
    }
  }
  return requestedPath;
}

const isDirectRun =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  const requested = process.env.GRADLE_PATH || 'android/build.gradle';
  const resolved = resolveGradlePath(requested);
  const result = checkGradleFile(resolved);
  if (result.ok) {
    console.log(`Java 21 check passed: ${result.filePath}`);
    process.exit(0);
  }
  console.error(`Java 21 check failed for ${result.filePath}:`);
  for (const error of result.errors) {
    console.error(`  - ${error}`);
  }
  process.exit(1);
}
