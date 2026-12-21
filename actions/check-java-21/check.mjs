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

/**
 * Return true if the property occurrence at index is a local declaration (def/val/var/final)
 * or accessed on an explicit receiver outside allowedReceivers.
 * @param {string} text
 * @param {number} index
 * @param {Set<string>} allowedReceivers
 * @returns {boolean}
 */
function isLocalOrForeignReceiver(text, index, allowedReceivers) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  const prefix = text.slice(lineStart, index).trimEnd();
  if (/\b(?:def|val|var|final)$/.test(prefix)) {
    return true;
  }
  if (prefix.endsWith('.')) {
    const recvMatch = prefix.slice(0, -1).match(/([A-Za-z_][A-Za-z0-9_.]*)$/);
    if (!recvMatch || !allowedReceivers.has(recvMatch[1])) {
      return true;
    }
  }
  return false;
}

/**
 * If the next non-blank line after matchEnd starts with a member continuation dot `.`,
 * append it so chained expressions like `.let { ... }` are not silently truncated.
 * @param {string} text
 * @param {number} matchEnd
 * @param {string} value
 * @returns {string}
 */
function appendDotContinuation(text, matchEnd, value) {
  const nl = text.indexOf('\n', matchEnd);
  if (nl === -1) {
    return value;
  }
  const rest = text.slice(nl + 1).replace(/^[ \t]*\n/gm, '');
  const trimmed = rest.trimStart();
  if (trimmed.startsWith('.')) {
    const contLine = trimmed.split('\n', 1)[0].trim();
    return `${value} ${contLine}`;
  }
  return value;
}

const JAVA_21_COMPAT_RE = /^(?:JavaVersion\.VERSION_21|VERSION_21|['"]?(?:21|1\.21)['"]?)$/;
const JVM_21_TARGET_RE = /^(?:(?:org\.jetbrains\.kotlin\.gradle\.dsl\.)?JvmTarget\.JVM_21|JVM_21|['"]?21['"]?)$/;
const TOOLCHAIN_21_RE = /^(?:(?:JavaLanguageVersion\.of\s*\(\s*)?['"]?21['"]?(?:\s*\))?)$/;

/**
 * Extract RHS values for assignments, direct calls, or .set(...) / .convention(...) calls on a property name.
 * @param {string} text
 * @param {string} prop
 * @param {Set<string>} [allowedReceivers]
 * @returns {string[]}
 */
function collectPropertyValues(text, prop, allowedReceivers = new Set()) {
  const values = [];
  const idStart = `(?<![A-Za-z0-9_$])${prop}`;
  const patterns = [
    new RegExp(`${idStart}[ \\t]*=[ \\t]*(?:\\n[ \\t]*)?([^\\n;{}]+)`, 'g'),
    new RegExp(`${idStart}[ \\t]+(?![\\s.=])([^\\n;{}]+)`, 'g'),
    new RegExp(`${idStart}[ \\t]*\\(\\s*([^)\\n{}]+)\\s*\\)`, 'g'),
    new RegExp(
      `${idStart}\\s*\\.\\s*(?:set|convention)\\s*\\(\\s*((?:JavaLanguageVersion\\.of\\s*\\([^)]*\\)|[^\\n)]+))\\s*\\)`,
      'g',
    ),
  ];

  for (const re of patterns) {
    for (const match of text.matchAll(re)) {
      const idx = match.index ?? 0;
      if (isInsideStringLiteral(text, idx) || isLocalOrForeignReceiver(text, idx, allowedReceivers)) {
        continue;
      }
      const raw = match[1].trim().replace(/[,;]+$/, '').trim();
      const value = appendDotContinuation(text, idx + match[0].length, raw);
      if (value && !value.startsWith('{') && !value.startsWith('(')) {
        values.push(value);
      }
    }
  }
  return values;
}

/**
 * Extract the bodies of named brace blocks like `compileOptions { ... }`.
 * @param {string} text
 * @param {string} blockName
 * @returns {string[]}
 */
function extractBlockBodies(text, blockName) {
  const bodies = [];
  const re = new RegExp(`(?<![A-Za-z0-9_$])${blockName}\\s*\\{`, 'g');
  for (const match of text.matchAll(re)) {
    const idx = match.index ?? 0;
    if (isInsideStringLiteral(text, idx)) {
      continue;
    }
    const start = idx + match[0].length;
    let depth = 1;
    let i = start;
    let quote = null;
    while (i < text.length && depth > 0) {
      const ch = text[i];
      if (quote) {
        if (ch === '\\' && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (ch === quote || ch === '\n') {
          quote = null;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
      }
      i += 1;
    }
    if (depth === 0) {
      bodies.push(text.slice(start, i - 1));
    }
  }
  return bodies;
}

/**
 * Extract compatibility property values declared in Android compileOptions blocks
 * or via qualified `compileOptions.<prop>` statements.
 * @param {string} text
 * @param {string} prop
 * @returns {string[]}
 */
/**
 * Return the matched statement plus the following non-blank line so multiline
 * `= \n rhs` and `.continuation` lines are preserved for qualified property statements.
 * @param {string} text
 * @param {number} start
 * @param {number} end
 * @returns {string}
 */
function extractQualifiedSlice(text, start, end) {
  const nl = text.indexOf('\n', end);
  if (nl === -1) {
    return text.slice(start, end);
  }
  const rest = text.slice(nl + 1).replace(/^[ \t]*\n/gm, '');
  const nextLine = rest.split('\n', 1)[0];
  return `${text.slice(start, end)}\n${nextLine}`;
}

function collectCompileOptionValues(text, prop) {
  const values = [];
  const allowed = new Set(['compileOptions', 'android.compileOptions', 'it', 'this']);
  for (const androidBody of extractBlockBodies(text, 'android')) {
    for (const compileBody of extractBlockBodies(androidBody, 'compileOptions')) {
      values.push(...collectPropertyValues(compileBody, prop, allowed));
    }
    for (const m of androidBody.matchAll(new RegExp(`(?<![A-Za-z0-9_$.])compileOptions\\s*\\.\\s*${prop}\\b[^\\n;{}]*`, 'g'))) {
      const idx = m.index ?? 0;
      if (!isInsideStringLiteral(androidBody, idx)) {
        values.push(...collectPropertyValues(extractQualifiedSlice(androidBody, idx, idx + m[0].length), prop, allowed));
      }
    }
  }
  for (const m of text.matchAll(new RegExp(`(?<![A-Za-z0-9_$.])android\\s*\\.\\s*compileOptions\\s*\\.\\s*${prop}\\b[^\\n;{}]*`, 'g'))) {
    const idx = m.index ?? 0;
    if (!isInsideStringLiteral(text, idx)) {
      values.push(...collectPropertyValues(extractQualifiedSlice(text, idx, idx + m[0].length), prop, allowed));
    }
  }
  return values;
}

/**
 * Extract Kotlin jvmTarget values from kotlinOptions / compilerOptions blocks
 * or qualified `kotlinOptions.jvmTarget` / `compilerOptions.jvmTarget` statements.
 * @param {string} text
 * @returns {string[]}
 */
function collectKotlinJvmTargets(text) {
  const values = [];
  const allowed = new Set([
    'kotlinOptions',
    'compilerOptions',
    'android.kotlinOptions',
    'kotlin.compilerOptions',
    'it',
    'this',
  ]);
  for (const blockName of ['kotlinOptions', 'compilerOptions']) {
    for (const body of extractBlockBodies(text, blockName)) {
      values.push(...collectPropertyValues(body, 'jvmTarget', allowed));
    }
    for (const m of text.matchAll(
      new RegExp(`(?<![A-Za-z0-9_$.])(?:(?:android|kotlin)\\s*\\.\\s*)?${blockName}\\s*\\.\\s*jvmTarget\\b[^\\n;{}]*`, 'g'),
    )) {
      const idx = m.index ?? 0;
      if (!isInsideStringLiteral(text, idx)) {
        values.push(...collectPropertyValues(extractQualifiedSlice(text, idx, idx + m[0].length), 'jvmTarget', allowed));
      }
    }
  }
  return values;
}

/**
 * Extract arguments from jvmToolchain(...) calls, toolchain/jvmToolchain blocks,
 * and qualified `toolchain.languageVersion` statements.
 * @param {string} text
 * @returns {string[]}
 */
function collectToolchainValues(text) {
  const values = [];
  for (const match of text.matchAll(/(?<![A-Za-z0-9_$])jvmToolchain\s*(?:\(\s*([^)\n{}]+)\s*\)|[ \t]+(?![\s.=])([^\s\n;{}]+))/g)) {
    if (isInsideStringLiteral(text, match.index ?? 0)) {
      continue;
    }
    const raw = (match[1] ?? match[2] ?? '').trim();
    if (raw) {
      values.push(raw);
    }
  }
  const allowed = new Set(['toolchain', 'java.toolchain', 'jvmToolchain', 'kotlin.jvmToolchain', 'it', 'this']);
  for (const blockName of ['toolchain', 'jvmToolchain']) {
    for (const body of extractBlockBodies(text, blockName)) {
      values.push(...collectPropertyValues(body, 'languageVersion', allowed));
    }
  }
  for (const m of text.matchAll(/(?<![A-Za-z0-9_$.])(?:java\s*\.\s*)?toolchain\s*\.\s*languageVersion\b[^\n;{}]*/g)) {
    const idx = m.index ?? 0;
    if (!isInsideStringLiteral(text, idx)) {
      const slice = extractQualifiedSlice(text, idx, idx + m[0].length);
      for (const v of collectPropertyValues(slice, 'languageVersion', allowed)) {
        if (!values.includes(v)) {
          values.push(v);
        }
      }
    }
  }
  return values;
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function usesKotlin(text) {
  const pluginPatterns = [
    /(?<![A-Za-z0-9_$])id\s*(?:\(\s*|\s+)['"](?:org\.jetbrains\.kotlin\.android|kotlin-android)['"]/g,
    /(?<![A-Za-z0-9_$])apply\s+(?:plugin\s*:\s*|\(\s*plugin\s*=\s*)['"](?:org\.jetbrains\.kotlin\.android|kotlin-android)['"]/g,
    /(?<![A-Za-z0-9_$])kotlin\s*\(\s*['"]android['"]\s*\)/g,
  ];
  for (const re of pluginPatterns) {
    for (const match of text.matchAll(re)) {
      if (!isInsideStringLiteral(text, match.index ?? 0)) {
        return true;
      }
    }
  }
  for (const match of text.matchAll(/\b(?:kotlinOptions|compilerOptions)\s*\{/g)) {
    if (!isInsideStringLiteral(text, match.index ?? 0)) {
      return true;
    }
  }
  return false;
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
    const values = collectCompileOptionValues(stripped, prop);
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

  const jvmTargets = collectKotlinJvmTargets(stripped);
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
