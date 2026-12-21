#!/usr/bin/env node
/**
 * Fast static Gradle build-file check for Capacitor Android modules.
 *
 * Reads android/build.gradle or build.gradle.kts and validates declared Java 21
 * compileOptions plus Kotlin JVM target and toolchain settings when Kotlin applies.
 * Does not execute Gradle or resolve the full project model.
 * Run this alongside Android Gradle CI builds rather than as a standalone runtime
 * Gradle configuration evaluator.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED_JAVA_COMPAT_VALUE = 'JavaVersion.VERSION_21';

const JVM_TOOLCHAIN_CALL_MARKER_RE = /\bjvmToolchain\s*\(/g;
const JVM_TOOLCHAIN_BARE_CALL_MARKER_RE = /\bjvmToolchain[ \t]+(?![=({\s.?])/g;
const JVM_TOOLCHAIN_BLOCK_MARKER_RE = /\bjvmToolchain(?:\s*\(\s*\)|\s*\()?\s*\{/g;

const JAVA_LANGUAGE_VERSION_EXACT_21_RE =
  /^(?:org\.gradle\.jvm\.toolchain\.)?JavaLanguageVersion\.of\s*\(\s*21\s*\)$/;
const JAVA_LANGUAGE_VERSION_EXACT_OTHER_RE =
  /^(?:org\.gradle\.jvm\.toolchain\.)?JavaLanguageVersion\.of\s*\(\s*(\d+)\s*\)$/;

const KOTLIN_PLUGIN_ID_RE =
  /\bkotlin-android\b|org\.jetbrains\.kotlin\.(?:android|jvm)\b/i;
const KOTLIN_VERSION_CATALOG_ALIAS_RE =
  /\balias\s*\([^)]*kotlin[^)]*android[^)]*\)/i;
const KOTLIN_BLOCK_RE = /\bkotlin(?:\s*\(\s*\)|\s*\()?\s*\{/;
const KOTLIN_OPTIONS_RE = /\bkotlinOptions\b|\bcompilerOptions\b/;

const COMPARISON_OPERATOR_PREFIX_RE = /^(?:===|!==|==|!=|<=|>=)/;

/**
 * @param {string} after text immediately following a matched identifier
 * @returns {string | null}
 */
/**
 * @param {string} after text following a property or setter name
 * @returns {string | null}
 */
function matchGroovyWhitespaceArgument(after) {
  const whitespace = after.match(/^[ \t]+/);
  if (!whitespace) {
    return null;
  }

  const afterWhitespace = after.slice(whitespace[0].length);
  const newlineIndex = afterWhitespace.search(/[\r\n]/);
  const sameLine =
    newlineIndex === -1 ? afterWhitespace : afterWhitespace.slice(0, newlineIndex);
  if (sameLine.trim().length === 0) {
    return null;
  }

  const rest = sameLine.trimStart();
  if (COMPARISON_OPERATOR_PREFIX_RE.test(rest)) {
    return null;
  }
  if (/^</.test(rest) && !/^<=/.test(rest)) {
    return null;
  }
  if (/^>/.test(rest) && !/^>=/.test(rest)) {
    return null;
  }
  if (rest.startsWith('.') || rest.startsWith('?.')) {
    return null;
  }

  return whitespace[0];
}

export function matchAssignmentSeparator(after) {
  const equalsAssign = after.match(/^[ \t]*=(?![=<>!])\s*/);
  if (equalsAssign) {
    return equalsAssign[0];
  }

  return matchGroovyWhitespaceArgument(after);
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param {string} identifier
 * @returns {string}
 */
function createIdentifierBoundaryPattern(identifier) {
  return String.raw`(?<![\w$])${escapeRegExp(identifier)}(?![\w$])`;
}

/**
 * @param {string} propertyName
 * @returns {RegExp}
 */
function createPropertySetMarkerRe(propertyName) {
  return new RegExp(String.raw`${createIdentifierBoundaryPattern(propertyName)}\s*\.\s*set\s*\(`, 'g');
}

const PROPERTY_PROVIDER_WRITE_METHODS = ['set', 'value'];

const PROJECT_QUALIFIED_CONFIGURATION_RECEIVER = 'project';

/**
 * @param {string} after text immediately following a setter name
 * @returns {string | null}
 */
function matchSetterWhitespaceArgument(after) {
  const whitespace = after.match(/^[ \t]+/);
  if (!whitespace) {
    return null;
  }

  const afterWhitespace = after.slice(whitespace[0].length);
  const newlineIndex = afterWhitespace.search(/[\r\n]/);
  const sameLine =
    newlineIndex === -1 ? afterWhitespace : afterWhitespace.slice(0, newlineIndex);
  if (sameLine.trim().length === 0) {
    return null;
  }

  const rest = sameLine.trimStart();
  if (rest.startsWith('(') || rest.startsWith('.') || rest.startsWith('?.')) {
    return null;
  }
  if (COMPARISON_OPERATOR_PREFIX_RE.test(rest)) {
    return null;
  }
  if (/^</.test(rest) && !/^<=/.test(rest)) {
    return null;
  }
  if (/^>/.test(rest) && !/^>=/.test(rest)) {
    return null;
  }

  return whitespace[0];
}

/**
 * @param {string} stripped
 * @param {string} setterName
 * @param {string} [masked]
 * @returns {{ index: number, expression: string }[]}
 */
export function collectJavaBeanSetterWrites(stripped, setterName, masked) {
  const scan = masked ?? maskStringLiterals(stripped);
  const writes = [];

  const parenMarker = new RegExp(
    String.raw`${createIdentifierBoundaryPattern(setterName)}\s*\(`,
    'g',
  );
  for (const match of scan.matchAll(parenMarker)) {
    const openParenIndex = match.index + match[0].length - 1;
    const inner = extractBalancedParenContent(stripped, openParenIndex, scan);
    if (inner !== null) {
      writes.push({ index: match.index, expression: normalizeExpression(inner) });
    }
  }

  const nameMarker = new RegExp(String.raw`${createIdentifierBoundaryPattern(setterName)}`, 'g');
  for (const match of scan.matchAll(nameMarker)) {
    const after = stripped.slice(match.index + match[0].length);
    if (/^[ \t]*\(/.test(after)) {
      continue;
    }

    const separator = matchSetterWhitespaceArgument(after);
    if (!separator) {
      continue;
    }

    const rhsStart = match.index + match[0].length + separator.length;
    const expression = normalizeExpression(extractAssignmentRhs(stripped, rhsStart, scan));
    writes.push({ index: match.index, expression });
  }

  return writes;
}

const TRAILING_CONTINUATION_RE =
  /(?:\?\?|\?:|\?\.|&&|\|\||->|\+\+|--|[+\-*/%?=:.])\s*$/;
const LEADING_CONTINUATION_RE =
  /^(?:\?\?|\?:|\?\.|&&|\|\||->|\+\+|--|[+\-*/%?=:.])/;

const JAVA_COMPAT_EXACT_21_RE = /^(?:org\.gradle\.api\.)?JavaVersion\.VERSION_21$/;
const JAVA_COMPAT_EXACT_OTHER_RE = /^(?:org\.gradle\.api\.)?JavaVersion\.(VERSION_\d+)$/;

const JVM_TARGET_EXACT_21_RES = [
  /^['"]21['"]$/,
  /^21$/,
  /^(?:org\.jetbrains\.kotlin\.gradle\.dsl\.)?JvmTarget\.JVM_21$/,
  /^(?:org\.gradle\.api\.)?JavaVersion\.VERSION_21\.toString\(\)$/,
];
const JVM_TARGET_EXACT_OTHER_ENUM_RE =
  /^(?:org\.jetbrains\.kotlin\.gradle\.dsl\.)?JvmTarget\.JVM_(\d+)$/;

/**
 * @param {string} line
 * @returns {boolean}
 */
export function lineStartsAsContinuation(line) {
  const trimmed = line.trimStart();
  return trimmed.startsWith('.') || LEADING_CONTINUATION_RE.test(trimmed);
}

/**
 * @param {string} line
 * @returns {boolean}
 */
export function lineContinuesExpression(line) {
  const trimmed = line.trimEnd();
  if (trimmed.endsWith('.')) {
    return true;
  }
  return TRAILING_CONTINUATION_RE.test(trimmed);
}

/**
 * @param {string} line
 * @returns {boolean}
 */
export function isNewStatementLine(line) {
  const trimmed = line.trimStart();
  if (trimmed.length === 0) {
    return false;
  }
  if (lineStartsAsContinuation(line)) {
    return false;
  }
  return /^@?[A-Za-z_][\w.]*\b/.test(trimmed);
}

/**
 * @param {string} stripped
 * @param {number} rhsStart
 * @returns {string}
 */
export function extractAssignmentRhs(stripped, rhsStart, masked) {
  const scan = masked ?? maskStringLiterals(stripped);
  let pos = rhsStart;
  const len = stripped.length;
  const depths = { paren: 0, brace: 0, bracket: 0 };
  let lineStart = rhsStart;

  while (pos < len && /\s/.test(stripped[pos]) && stripped[pos] !== '\n') {
    pos += 1;
  }
  lineStart = pos;

  while (pos < len) {
    const ch = scan[pos];

    if (ch === '"' || ch === "'") {
      const quote = ch;
      pos += 1;
      while (pos < len) {
        if (stripped[pos] === '\\' && pos + 1 < len) {
          pos += 2;
          continue;
        }
        if (stripped[pos] === quote) {
          pos += 1;
          break;
        }
        pos += 1;
      }
      continue;
    }

    if (ch === '(') {
      depths.paren += 1;
    } else if (ch === ')') {
      depths.paren = Math.max(0, depths.paren - 1);
    } else if (ch === '{') {
      depths.brace += 1;
    } else if (ch === '}') {
      if (depths.paren === 0 && depths.bracket === 0 && depths.brace === 0) {
        break;
      }
      depths.brace = Math.max(0, depths.brace - 1);
    } else if (ch === '[') {
      depths.bracket += 1;
    } else if (ch === ']') {
      depths.bracket = Math.max(0, depths.bracket - 1);
    }

    if (ch === ';' && depths.paren === 0 && depths.brace === 0 && depths.bracket === 0) {
      break;
    }

    if (
      ch === '\n' &&
      depths.paren === 0 &&
      depths.brace === 0 &&
      depths.bracket === 0
    ) {
      const line = stripped.slice(lineStart, pos);
      let probe = pos + 1;
      let nextLine = '';
      while (probe < len) {
        const nextNewline = stripped.indexOf('\n', probe);
        const candidate =
          nextNewline === -1 ? stripped.slice(probe) : stripped.slice(probe, nextNewline);
        if (candidate.trim().length > 0) {
          nextLine = candidate;
          break;
        }
        if (nextNewline === -1) {
          break;
        }
        probe = nextNewline + 1;
      }

      if (lineContinuesExpression(line) || lineStartsAsContinuation(nextLine)) {
        pos += 1;
        lineStart = pos;
        continue;
      }
      if (isNewStatementLine(nextLine)) {
        break;
      }
      break;
    }

    pos += 1;
  }

  return stripped.slice(rhsStart, pos).trim();
}

/**
 * @param {string} stripped
 * @param {string} identifier
 * @returns {{ index: number, expression: string }[]}
 */
/**
 * @param {string} stripped
 * @returns {string}
 */
export function maskStringLiterals(stripped, options = {}) {
  const groovySlashyStrings = options.groovySlashyStrings !== false;
  /** @type {string[]} */
  const out = stripped.split('');
  const len = stripped.length;
  let i = 0;

  while (i < len) {
    const triple = stripped.slice(i, i + 3);
    if (triple === '"""' || triple === "'''") {
      const close = triple;
      const contentStart = i + 3;
      let j = contentStart;
      while (j < len) {
        if (groovySlashyStrings && stripped[j] === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        if (stripped.slice(j, j + 3) === close) {
          for (let k = contentStart; k < j; k += 1) {
            if (out[k] !== '\n' && out[k] !== '\r') {
              out[k] = ' ';
            }
          }
          i = j + 3;
          break;
        }
        j += 1;
      }
      if (j >= len) {
        return out.join('');
      }
      continue;
    }

    if (groovySlashyStrings && stripped[i] === '$' && stripped[i + 1] === '/') {
      const contentStart = i + 2;
      const end = endOfDollarSlashyString(stripped, i) ?? len;
      const closeStart = end - 2;
      for (let k = contentStart; k < closeStart; k += 1) {
        if (out[k] !== '\n' && out[k] !== '\r') {
          out[k] = ' ';
        }
      }
      i = end;
      continue;
    }

    if (groovySlashyStrings && isLikelySlashyStringStart(stripped, i)) {
      const contentStart = i + 1;
      const end = endOfSlashyString(stripped, i);
      for (let k = contentStart; k < end - 1; k += 1) {
        if (out[k] !== '\n' && out[k] !== '\r') {
          out[k] = ' ';
        }
      }
      i = end;
      continue;
    }

    const quote = stripped[i];
    if (quote === '"' || quote === "'") {
      const contentStart = i + 1;
      let j = contentStart;
      while (j < len) {
        if (stripped[j] === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        if (stripped[j] === quote) {
          for (let k = contentStart; k < j; k += 1) {
            if (out[k] !== '\n' && out[k] !== '\r') {
              out[k] = ' ';
            }
          }
          i = j + 1;
          break;
        }
        j += 1;
      }
      if (j >= len) {
        return out.join('');
      }
      continue;
    }

    i += 1;
  }

  return out.join('');
}

/**
 * @param {string} stripped
 * @param {number} index
 * @returns {number}
 */
function skipHorizontalWhitespace(stripped, index) {
  let i = index;
  while (i < stripped.length && /[ \t]/.test(stripped[i])) {
    i += 1;
  }
  return i;
}

/**
 * @param {string} stripped
 * @param {number} index
 * @returns {number}
 */
function skipAllWhitespace(stripped, index) {
  let i = index;
  while (i < stripped.length && /\s/.test(stripped[i])) {
    i += 1;
  }
  return i;
}

/**
 * @param {string} stripped
 * @param {number} index
 * @returns {number}
 */
function skipPluginArgumentWhitespace(stripped, index) {
  let i = index;
  while (i < stripped.length && /[ \t\r\n]/.test(stripped[i])) {
    i += 1;
  }
  return i;
}

/**
 * @param {string} code
 * @param {number} index
 * @returns {boolean}
 */
/**
 * @param {string} code
 * @param {number} slashIndex
 * @returns {string}
 */
function nonWhitespacePrefixBeforeSlash(code, slashIndex) {
  return code.slice(0, slashIndex).replace(/[ \t\r\n]+$/g, '');
}

export function isLikelySlashyStringStart(code, index) {
  if (code[index] !== '/') {
    return false;
  }
  if (code[index + 1] === '/' || code[index + 1] === '*') {
    return false;
  }

  const prefix = nonWhitespacePrefixBeforeSlash(code, index);
  if (prefix.length === 0) {
    return true;
  }

  if (prefix.endsWith('++') || prefix.endsWith('--')) {
    return false;
  }

  const last = prefix[prefix.length - 1];
  if (last === ')' || last === ']' || last === "'" || last === '"') {
    return false;
  }

  if (/\b(?:return|in|case|assert)\s*$/i.test(prefix)) {
    return true;
  }

  if (/[\w$]$/.test(prefix)) {
    return false;
  }

  if (/[\d.]$/.test(prefix)) {
    return false;
  }

  const slashyAfterOperators = [
    '==~',
    '=~',
    '>>>',
    '>>',
    '<<',
    '**',
    '&&',
    '||',
    '->',
    '?:',
    '?.',
    '<=',
    '>=',
    '==',
    '!=',
  ];
  if (slashyAfterOperators.some((op) => prefix.endsWith(op))) {
    return true;
  }

  if ('=([{,:;?~+-*%&|^!<>'.includes(last)) {
    return true;
  }

  return false;
}

/**
 * @param {string} code
 * @param {number} slashIndex index of opening /
 * @returns {number} index after closing /
 */
function endOfSlashyString(code, slashIndex) {
  let j = slashIndex + 1;
  while (j < code.length) {
    if (code[j] === '\\' && j + 1 < code.length) {
      j += 2;
      continue;
    }
    if (code[j] === '/') {
      return j + 1;
    }
    j += 1;
  }
  return code.length;
}

/**
 * @param {string} code
 * @param {number} dollarIndex index of $
 * @returns {number | null}
 */
function endOfDollarSlashyString(code, dollarIndex) {
  if (code.slice(dollarIndex, dollarIndex + 2) !== '$/') {
    return null;
  }
  let j = dollarIndex + 2;
  while (j < code.length) {
    if (code[j] === '$' && (code[j + 1] === '/' || code[j + 1] === '$')) {
      j += 2;
      continue;
    }
    if (code[j] === '/' && code[j + 1] === '$') {
      return j + 2;
    }
    j += 1;
  }
  return code.length;
}

/**
 * @param {string} stripped
 * @param {number} index start of identifier
 * @returns {boolean}
 */
export function isShadowedLocalPropertyIdentifier(stripped, index) {
  const before = stripped.slice(0, index);
  if (/\b(?:def|val|var)\s+$/i.test(before)) {
    return true;
  }
  if (/\bfinal\s+$/i.test(before)) {
    return true;
  }

  const lineStart = before.lastIndexOf('\n') + 1;
  const sameLineBefore = before.slice(lineStart);
  const typeTail = sameLineBefore.match(/^([\w.]+)\s+$/);
  if (!typeTail) {
    return false;
  }

  const gradleReceivers = new Set([
    'compileOptions',
    'android',
    'kotlin',
    'java',
    'kotlinOptions',
    'compilerOptions',
    'tasks',
    'plugins',
  ]);

  return !gradleReceivers.has(typeTail[1]);
}

/**
 * @param {string} stripped
 * @param {number} index
 * @param {boolean} allowVerticalLeadingWhitespace
 * @returns {{ value: string, end: number } | null}
 */
function parseQuotedStringLiteralAt(stripped, index, allowVerticalLeadingWhitespace) {
  let i = allowVerticalLeadingWhitespace
    ? skipPluginArgumentWhitespace(stripped, index)
    : skipHorizontalWhitespace(stripped, index);
  const triple = stripped.slice(i, i + 3);
  if (triple === '"""' || triple === "'''") {
    const close = triple;
    const contentStart = i + 3;
    let j = contentStart;
    while (j < stripped.length) {
      if (stripped.slice(j, j + 3) === close) {
        return { value: stripped.slice(contentStart, j), end: j + 3 };
      }
      j += 1;
    }
    return null;
  }

  const quote = stripped[i];
  if (quote !== '"' && quote !== "'") {
    return null;
  }

  let j = i + 1;
  while (j < stripped.length) {
    if (stripped[j] === '\\' && j + 1 < stripped.length) {
      j += 2;
      continue;
    }
    if (stripped[j] === quote) {
      return { value: stripped.slice(i + 1, j), end: j + 1 };
    }
    j += 1;
  }

  return null;
}

/**
 * @param {string} stripped
 * @param {number} index
 * @returns {{ value: string, end: number } | null}
 */
export function parseQuotedStringLiteral(stripped, index) {
  return parseQuotedStringLiteralAt(stripped, index, false);
}

/**
 * @param {string} stripped
 * @param {number} index
 * @returns {{ value: string, end: number } | null}
 */
function parsePluginQuotedStringLiteral(stripped, index) {
  return parseQuotedStringLiteralAt(stripped, index, true);
}

/**
 * @param {string} callBody
 * @returns {boolean}
 */
function kotlinPluginIdFromApplyPluginArgument(callBody) {
  const pluginParam = callBody.match(/\bplugin\s*[=:]\s*/);
  if (!pluginParam || pluginParam.index === undefined) {
    return false;
  }
  const afterParam = callBody.slice(pluginParam.index + pluginParam[0].length);
  const literal = parseQuotedStringLiteral(afterParam, 0);
  return Boolean(literal && KOTLIN_PLUGIN_ID_RE.test(literal.value));
}

/**
 * @param {string} stripped
 * @param {number} statementStart
 * @returns {string}
 */
function gradleStatementText(stripped, statementStart) {
  let i = statementStart;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  while (i < stripped.length) {
    const ch = stripped[i];
    if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (
      (ch === '\n' || ch === ';') &&
      parenDepth === 0 &&
      braceDepth === 0 &&
      bracketDepth === 0
    ) {
      if (ch === '\n') {
        let prev = i - 1;
        while (prev >= statementStart && /[ \t\r]/.test(stripped[prev])) {
          prev -= 1;
        }
        let next = i + 1;
        while (next < stripped.length && /\s/.test(stripped[next])) {
          next += 1;
        }
        const continuesWithDot =
          (prev >= statementStart && stripped[prev] === '.') ||
          stripped[next] === '.' ||
          (stripped[next] === '?' && stripped[next + 1] === '.');
        if (continuesWithDot) {
          i += 1;
          continue;
        }
      }
      return stripped.slice(statementStart, i);
    }
    i += 1;
  }
  return stripped.slice(statementStart);
}

/**
 * @param {string} stripped
 * @param {number} statementStart
 * @returns {boolean}
 */
function gradleStatementHasApplyFalse(stripped, statementStart) {
  return /\bapply(?:\s+false\b|\s*\(\s*false\s*\))/.test(gradleStatementText(stripped, statementStart));
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @returns {boolean}
 */
function detectKotlinVersionCatalogAliases(stripped, masked) {
  for (const match of masked.matchAll(/\balias\s*\(/g)) {
    const statement = gradleStatementText(stripped, match.index);
    if (!KOTLIN_VERSION_CATALOG_ALIAS_RE.test(statement)) {
      continue;
    }
    if (!gradleStatementHasApplyFalse(stripped, match.index)) {
      return true;
    }
  }
  return false;
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @returns {boolean}
 */
function detectKotlinPluginDeclarations(stripped, masked) {
  for (const match of masked.matchAll(/\bapply\s*\(/g)) {
    const openParenIndex = match.index + match[0].length - 1;
    const inner = extractBalancedParenContent(stripped, openParenIndex, masked);
    if (inner !== null && kotlinPluginIdFromApplyPluginArgument(inner)) {
      return true;
    }
  }

  for (const match of masked.matchAll(/\bapply\s+plugin\b/g)) {
    let pos = match.index + match[0].length;
    pos = skipHorizontalWhitespace(stripped, pos);
    if (stripped[pos] === ':') {
      pos = skipHorizontalWhitespace(stripped, pos + 1);
    }
    const literal = parseQuotedStringLiteral(stripped, pos);
    if (literal && KOTLIN_PLUGIN_ID_RE.test(literal.value)) {
      return true;
    }
  }

  for (const match of masked.matchAll(/\bid\b/g)) {
    let pos = match.index + match[0].length;
    pos = skipHorizontalWhitespace(stripped, pos);
    if (stripped[pos] === '(') {
      pos = skipPluginArgumentWhitespace(stripped, pos + 1);
      const literal = parsePluginQuotedStringLiteral(stripped, pos);
      if (literal && KOTLIN_PLUGIN_ID_RE.test(literal.value)) {
        if (!gradleStatementHasApplyFalse(stripped, match.index)) {
          return true;
        }
      }
      continue;
    }
    const literal = parseQuotedStringLiteral(stripped, pos);
    if (literal && KOTLIN_PLUGIN_ID_RE.test(literal.value)) {
      if (!gradleStatementHasApplyFalse(stripped, match.index)) {
        return true;
      }
    }
  }

  for (const match of masked.matchAll(/\bkotlin\s*\(/g)) {
    const openParenIndex = match.index + match[0].length - 1;
    const inner = extractBalancedParenContent(stripped, openParenIndex, masked);
    if (inner === null) {
      continue;
    }
    const literal = parsePluginQuotedStringLiteral(inner, 0);
    if (literal && /^(?:android|jvm)$/i.test(literal.value.trim())) {
      if (!gradleStatementHasApplyFalse(stripped, match.index)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * @param {string} stripped
 * @param {string} identifier
 * @param {string} [masked]
 * @returns {{ index: number, expression: string }[]}
 */
export function collectIdentifierAssignmentWrites(stripped, identifier, masked) {
  const scan = masked ?? maskStringLiterals(stripped);
  const header = new RegExp(String.raw`${createIdentifierBoundaryPattern(identifier)}`, 'g');
  const writes = [];

  for (const match of scan.matchAll(header)) {
    if (isShadowedLocalPropertyIdentifier(stripped, match.index)) {
      continue;
    }

    const after = stripped.slice(match.index + match[0].length);
    const separator = matchAssignmentSeparator(after);
    if (!separator) {
      continue;
    }

    const rhsStart = match.index + match[0].length + separator.length;
    const expression = normalizeExpression(extractAssignmentRhs(stripped, rhsStart, scan));
    writes.push({ index: match.index, expression });
  }

  return writes;
}

/**
 * @param {string} stripped
 * @param {number} openParenIndex
 * @returns {string | null}
 */
export function extractBalancedParenContent(stripped, openParenIndex, masked) {
  const scan = masked ?? maskStringLiterals(stripped);
  if (scan[openParenIndex] !== '(') {
    return null;
  }

  let depth = 0;
  const start = openParenIndex + 1;

  for (let i = openParenIndex; i < scan.length; i += 1) {
    const ch = scan[i];
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return stripped.slice(start, i);
      }
    }
  }

  return null;
}

/**
 * @param {string} stripped
 * @param {number} openBraceIndex
 * @param {string} [masked]
 * @returns {string | null}
 */
export function extractBalancedBraceContent(stripped, openBraceIndex, masked) {
  const scan = masked ?? maskStringLiterals(stripped);
  if (scan[openBraceIndex] !== '{') {
    return null;
  }

  let depth = 0;
  const start = openBraceIndex + 1;

  for (let i = openBraceIndex; i < scan.length; i += 1) {
    const ch = scan[i];
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return stripped.slice(start, i);
      }
    }
  }

  return null;
}

/**
 * @param {string} stripped
 * @param {string} propertyName
 * @returns {string[]}
 */
export function collectPropertySetArguments(stripped, propertyName, masked) {
  const scan = masked ?? maskStringLiterals(stripped);
  const marker = createPropertySetMarkerRe(propertyName);
  const argumentsList = [];

  for (const match of scan.matchAll(marker)) {
    const openParenIndex = match.index + match[0].length - 1;
    const inner = extractBalancedParenContent(stripped, openParenIndex, scan);
    if (inner !== null) {
      argumentsList.push(inner.trim());
    }
  }

  return argumentsList;
}

/**
 * @param {string} stripped
 * @param {string} propertyName
 * @returns {{ index: number, expression: string }[]}
 */
export function collectPropertySetWrites(stripped, propertyName, masked) {
  const scan = masked ?? maskStringLiterals(stripped);
  const setMarker = createPropertySetMarkerRe(propertyName);
  const writes = [];

  for (const match of scan.matchAll(setMarker)) {
    const openParenIndex = match.index + match[0].length - 1;
    const inner = extractBalancedParenContent(stripped, openParenIndex, scan);
    if (inner !== null) {
      writes.push({ index: match.index, expression: normalizeExpression(inner) });
    }
  }

  return writes;
}

/**
 * Gradle Property writes via .set(...) or .value(...) (not .convention, a fallback default).
 * @param {string} stripped
 * @param {string} propertyName
 * @param {string} [masked]
 * @returns {{ index: number, expression: string }[]}
 */
const PROPERTY_FLUENT_CHAIN_METHODS = new Set([
  ...PROPERTY_PROVIDER_WRITE_METHODS,
  'convention',
  'unset',
  'unsetConvention',
  'finalizeValue',
  'finalizeValueOnRead',
  'disallowChanges',
  'disallowUnsafeRead',
]);

function collectPropertyFluentChainWrites(stripped, propertyName, masked, wantConvention) {
  const scan = masked ?? maskStringLiterals(stripped);
  const writes = [];
  const targetMethods = wantConvention
    ? new Set(['convention', 'unsetConvention'])
    : new Set([...PROPERTY_PROVIDER_WRITE_METHODS, 'unset']);
  const chainStartMethods = [...PROPERTY_FLUENT_CHAIN_METHODS].join('|');
  const getterName = `get${propertyName[0].toUpperCase()}${propertyName.slice(1)}`;
  const propAccessPattern = String.raw`(?:${createIdentifierBoundaryPattern(propertyName)}|${createIdentifierBoundaryPattern(getterName)}\s*\(\s*\))`;
  const startMarker = new RegExp(
    String.raw`${propAccessPattern}\s*\??\.\s*(${chainStartMethods})(?:\s*\(|[ \t]+(?![=(\s]))`,
    'g',
  );

  for (const match of scan.matchAll(startMarker)) {
    const propIndex = match.index;
    const firstMethod = match[1];
    const matchedText = match[0];
    let pos;
    if (matchedText.endsWith('(')) {
      const openParenIndex = propIndex + matchedText.length - 1;
      const inner = extractBalancedParenContent(stripped, openParenIndex, scan);
      if (inner === null) {
        continue;
      }
      if (targetMethods.has(firstMethod)) {
        const expr =
          firstMethod === 'unset' || firstMethod === 'unsetConvention'
            ? `${firstMethod}()`
            : normalizeExpression(inner);
        writes.push({
          index: propIndex,
          expression: expr,
          ...(wantConvention ? { isConvention: true } : {}),
        });
      }
      pos = openParenIndex + inner.length + 2;
    } else {
      const argStart = propIndex + matchedText.length;
      const rhs = extractAssignmentRhs(stripped, argStart, scan);
      if (rhs && targetMethods.has(firstMethod)) {
        writes.push({
          index: propIndex,
          expression: normalizeExpression(rhs),
          ...(wantConvention ? { isConvention: true } : {}),
        });
      }
      continue;
    }

    while (pos < stripped.length) {
      const dotPos = skipAllWhitespace(stripped, pos);
      if (!(stripped[dotPos] === '.' || (stripped[dotPos] === '?' && stripped[dotPos + 1] === '.'))) {
        break;
      }
      const tail = scan.slice(dotPos);
      const nextCall = tail.match(
        new RegExp(String.raw`^\??\.\s*(${chainStartMethods})\s*\(`),
      );
      if (nextCall) {
        const nextMethod = nextCall[1];
        const nextOpenParen = dotPos + nextCall[0].length - 1;
        const nextInner = extractBalancedParenContent(stripped, nextOpenParen, scan);
        if (nextInner === null) {
          break;
        }
        if (targetMethods.has(nextMethod)) {
          const expr =
            nextMethod === 'unset' || nextMethod === 'unsetConvention'
              ? `${nextMethod}()`
              : normalizeExpression(nextInner);
          writes.push({
            index: propIndex,
            expression: expr,
            ...(wantConvention ? { isConvention: true } : {}),
          });
        }
        pos = nextOpenParen + nextInner.length + 2;
        continue;
      }
      const nextWsCall = tail.match(
        new RegExp(String.raw`^\??\.\s*(${chainStartMethods})[ \t]+(?!=)`),
      );
      if (!nextWsCall) {
        break;
      }
      const nextMethod = nextWsCall[1];
      const nextArgStart = dotPos + nextWsCall[0].length;
      const rhs = extractAssignmentRhs(stripped, nextArgStart, scan);
      if (rhs && targetMethods.has(nextMethod)) {
        writes.push({
          index: propIndex,
          expression: normalizeExpression(rhs),
          ...(wantConvention ? { isConvention: true } : {}),
        });
      }
      break;
    }
  }

  writes.sort((left, right) => left.index - right.index);
  return writes;
}

export function collectPropertyProviderWrites(stripped, propertyName, masked) {
  return collectPropertyFluentChainWrites(stripped, propertyName, masked, false);
}

/**
 * Gradle Property fallback defaults via .convention(...).
 * @param {string} stripped
 * @param {string} propertyName
 * @param {string} [masked]
 * @returns {{ index: number, expression: string, isConvention: true }[]}
 */
export function collectPropertyConventionWrites(stripped, propertyName, masked) {
  return collectPropertyFluentChainWrites(stripped, propertyName, masked, true);
}

/**
 * Keep explicit property writes when present; otherwise validate fallback conventions.
 * @template {{ index: number }} T
 * @param {T[]} explicitWrites
 * @param {T[]} conventionWrites
 * @returns {T[]}
 */
function selectEffectivePropertyWrites(explicitWrites, conventionWrites) {
  if (explicitWrites.length > 0) {
    return explicitWrites;
  }
  if (conventionWrites.length <= 1) {
    return conventionWrites;
  }
  const sorted = [...conventionWrites].sort((left, right) => left.index - right.index);
  return [sorted.at(-1)];
}

/**
 * @param {string} stripped
 * @param {string} propertyName
 * @returns {{ index: number, expression: string }[]}
 */
export function collectPropertyMethodCallWrites(stripped, propertyName, masked) {
  const scan = masked ?? maskStringLiterals(stripped);
  const callMarker = new RegExp(
    String.raw`${createIdentifierBoundaryPattern(propertyName)}\s*\(`,
    'g',
  );
  const writes = [];

  for (const match of scan.matchAll(callMarker)) {
    const openParenIndex = match.index + match[0].length - 1;
    const inner = extractBalancedParenContent(stripped, openParenIndex, scan);
    if (inner !== null) {
      writes.push({ index: match.index, expression: normalizeExpression(inner) });
    }
  }

  return writes;
}

/**
 * @param {string} gradlePath
 * @returns {boolean}
 */
export function isKotlinDslGradlePath(gradlePath) {
  return /\.kts$/i.test(gradlePath);
}

/**
 * @param {string} code
 * @param {{ nestedBlockComments?: boolean }} [options]
 * @returns {string}
 */
export function stripComments(code, options = {}) {
  const nestedBlockComments = options.nestedBlockComments === true;
  const groovySlashyStrings = options.groovySlashyStrings !== false;
  let result = '';
  let i = 0;
  const len = code.length;

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];

    const triple = code.slice(i, i + 3);
    if (triple === '"""' || triple === "'''") {
      const close = triple;
      result += triple;
      i += 3;
      while (i < len) {
        if (groovySlashyStrings && code[i] === '\\' && i + 1 < len) {
          result += code.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (code.slice(i, i + 3) === close) {
          result += close;
          i += 3;
          break;
        }
        result += code[i];
        i += 1;
      }
      continue;
    }

    if (groovySlashyStrings && ch === '$' && next === '/') {
      const end = endOfDollarSlashyString(code, i) ?? len;
      result += code.slice(i, end);
      i = end;
      continue;
    }

    if (groovySlashyStrings && isLikelySlashyStringStart(code, i)) {
      const end = endOfSlashyString(code, i);
      result += code.slice(i, end);
      i = end;
      continue;
    }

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
      const before = result.length > 0 ? result[result.length - 1] : '';
      i += 2;
      let commentDepth = 1;
      while (i < len && commentDepth > 0) {
        if (nestedBlockComments && code[i] === '/' && code[i + 1] === '*') {
          commentDepth += 1;
          i += 2;
          continue;
        }
        if (code[i] === '*' && code[i + 1] === '/') {
          commentDepth -= 1;
          i += 2;
          if (commentDepth === 0) {
            break;
          }
          continue;
        }
        if (code[i] === '\n' || code[i] === '\r') {
          result += code[i];
        }
        i += 1;
      }
      const after = i < len ? code[i] : '';
      if (/\w/.test(before) && /\w/.test(after)) {
        result += ' ';
      }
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
export function usesKotlin(stripped, masked) {
  const scan = masked ?? maskStringLiterals(stripped);
  return (
    detectKotlinPluginDeclarations(stripped, scan) ||
    detectKotlinVersionCatalogAliases(stripped, scan) ||
    KOTLIN_BLOCK_RE.test(scan) ||
    KOTLIN_OPTIONS_RE.test(scan)
  );
}

/**
 * @param {string} raw
 * @returns {string}
 */
export function normalizeExpression(raw) {
  let value = raw.trim().replace(/,+$/, '').replace(/;+$/, '').trim();
  while (value.startsWith('(') && value.endsWith(')')) {
    const inner = value.slice(1, -1).trim();
    if (inner.length === 0) {
      break;
    }
    value = inner;
  }
  return value;
}

/**
 * @param {string} raw
 * @returns {string}
 */
export function normalizeCompatAssignmentValue(raw) {
  return normalizeExpression(raw);
}

/**
 * @param {string} raw
 * @returns {{ ok: true } | { ok: false, reason: 'other_version' | 'unverified', detail?: string }}
 */
export function validateExactJavaCompatExpression(raw) {
  const expr = normalizeExpression(raw);
  const embedded = [...expr.matchAll(/\bJavaVersion\.(VERSION_\d+)\b/g)].map((match) => match[0]);
  if (embedded.some((version) => version !== 'JavaVersion.VERSION_21')) {
    return { ok: false, reason: 'other_version', detail: embedded.find((v) => v !== 'JavaVersion.VERSION_21') };
  }

  if (JAVA_COMPAT_EXACT_21_RE.test(expr)) {
    return { ok: true };
  }

  if (embedded.length > 0) {
    return { ok: false, reason: 'unverified' };
  }

  const other = expr.match(JAVA_COMPAT_EXACT_OTHER_RE);
  if (other) {
    return { ok: false, reason: 'other_version', detail: other[0] };
  }

  return { ok: false, reason: 'unverified' };
}

/**
 * @param {string} value
 * @returns {boolean}
 */
export function isAllowedJavaCompatValue(value) {
  return validateExactJavaCompatExpression(value).ok;
}

/**
 * @param {string} inner
 * @returns {boolean}
 */
export function isAllowedJavaCompatSetArgument(inner) {
  return validateExactJavaCompatExpression(inner).ok;
}

/**
 * @param {string} raw
 * @returns {{ ok: true, version: '21' } | { ok: false, reason: 'other_version' | 'unverified', version?: string }}
 */
export function validateExactJvmTargetExpression(raw) {
  const expr = normalizeExpression(raw);
  const embeddedJvm = [...expr.matchAll(/JvmTarget\.JVM_(\d+)/g)].map((match) => match[1]);
  if (embeddedJvm.some((version) => version !== '21')) {
    return {
      ok: false,
      reason: 'other_version',
      version: embeddedJvm.find((v) => v !== '21'),
    };
  }

  if (JVM_TARGET_EXACT_21_RES.some((re) => re.test(expr))) {
    return { ok: true, version: '21' };
  }

  if (embeddedJvm.length > 0) {
    return { ok: false, reason: 'unverified' };
  }

  const quoted = expr.match(/^['"](\d+)['"]$/);
  if (quoted) {
    return { ok: false, reason: 'other_version', version: quoted[1] };
  }

  const otherEnum = expr.match(JVM_TARGET_EXACT_OTHER_ENUM_RE);
  if (otherEnum) {
    return { ok: false, reason: 'other_version', version: otherEnum[1] };
  }

  return { ok: false, reason: 'unverified' };
}

/**
 * @param {string} stripped
 * @param {number} androidKeywordIndex
 * @returns {boolean}
 */
export function isAllowedAndroidConfigurationBlockStart(stripped, androidKeywordIndex) {
  return isAllowedJavaExtensionBlockStart(stripped, androidKeywordIndex);
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @returns {{ start: number, end: number }[]}
 */

function collectTypedExtensionBlockOpenBraces(stripped, scan, typeRegex, nameRegex = null) {
  /** @type {number[]} */
  const braces = [];
  const seen = new Set();
  const addBrace = (idx) => {
    if (idx >= 0 && !seen.has(idx)) {
      seen.add(idx);
      braces.push(idx);
    }
  };
  const matchesTarget = (rawArgs, maskedArgs) =>
    typeRegex.test(maskedArgs) || (nameRegex !== null && nameRegex.test(rawArgs.trim()));

  for (const match of scan.matchAll(/\b(configure|the|getByType|findByType|getByName|findByName)\s*(<|\()/g)) {
    const method = match[1];
    const delim = match[2];
    const receiver = explicitReceiverChainBefore(stripped, match.index);
    const isExtensionsReceiver = receiver === 'extensions' || receiver === 'project.extensions';
    const isProjectTypedHelper =
      (receiver === null || receiver === 'project') &&
      ((method === 'configure' && delim === '<') || method === 'the');
    if (!isExtensionsReceiver && !isProjectTypedHelper) {
      continue;
    }
    const delimIndex = match.index + match[0].length - 1;
    let pos = -1;
    if (match[2] === '<') {
      const closeAngle = stripped.indexOf('>', delimIndex + 1);
      if (closeAngle === -1) {
        continue;
      }
      if (!typeRegex.test(scan.slice(delimIndex + 1, closeAngle))) {
        continue;
      }
      pos = skipAllWhitespace(stripped, closeAngle + 1);
      if (stripped[pos] === '(') {
        const inner = extractBalancedParenContent(stripped, pos, scan);
        if (inner === null) {
          continue;
        }
        const argBrace = findTrailingClosureOpenBraceInArgList(stripped, pos, inner.length, scan);
        if (argBrace !== -1) {
          addBrace(argBrace);
        }
        pos = skipAllWhitespace(stripped, pos + inner.length + 2);
      }
    } else {
      const inner = extractBalancedParenContent(stripped, delimIndex, scan);
      if (inner === null) {
        continue;
      }
      const innerRaw = stripped.slice(delimIndex + 1, delimIndex + 1 + inner.length);
      const innerScan = scan.slice(delimIndex + 1, delimIndex + 1 + inner.length);
      if (!matchesTarget(innerRaw, innerScan)) {
        continue;
      }
      const argBrace = findTrailingClosureOpenBraceInArgList(stripped, delimIndex, inner.length, scan);
      if (argBrace !== -1) {
        addBrace(argBrace);
      }
      pos = skipAllWhitespace(stripped, delimIndex + inner.length + 2);
    }
    if (pos >= 0 && stripped[pos] === '{') {
      addBrace(pos);
      continue;
    }
    if (pos >= 0) {
      const chainMatch = stripped
        .slice(pos)
        .match(/^\??\.\s*(?:apply|run|let|also|with)(?:\s*\(\s*\)|\s*\()?\s*\{/);
      if (chainMatch) {
        addBrace(pos + chainMatch[0].length - 1);
      }
    }
  }

  for (const match of scan.matchAll(/\b(configure|getByName|findByName)[ \t]+(?![(<])/g)) {
    const receiver = explicitReceiverChainBefore(stripped, match.index);
    if (receiver !== 'extensions' && receiver !== 'project.extensions') {
      continue;
    }
    const argsStart = match.index + match[0].length;
    if (argsStart >= scan.length || /[{;\r\n}]/.test(scan[argsStart])) {
      continue;
    }
    let parenDepth = 0;
    let bracketDepth = 0;
    let lastNonWs = '';
    for (let i = argsStart; i < scan.length; i++) {
      const ch = scan[i];
      if (ch === '(') { parenDepth++; lastNonWs = ch; continue; }
      if (ch === ')') { if (parenDepth === 0) break; parenDepth--; lastNonWs = ch; continue; }
      if (ch === '[') { bracketDepth++; lastNonWs = ch; continue; }
      if (ch === ']') { if (bracketDepth === 0) break; bracketDepth--; lastNonWs = ch; continue; }
      if (parenDepth === 0 && bracketDepth === 0) {
        if (ch === ';' || ch === '}') break;
        if (ch === '\n') { if (lastNonWs !== ',') break; continue; }
        if (ch === '{') {
          const rawHeader = stripped.slice(argsStart, i);
          const scanHeader = scan.slice(argsStart, i);
          if (matchesTarget(rawHeader, scanHeader) && /,$/.test(rawHeader.trimEnd())) {
            addBrace(i);
          }
          break;
        }
      }
      if (!/\s/.test(ch)) lastNonWs = ch;
    }
  }

  return braces;
}

function collectTypedExtensionBlockRanges(stripped, masked, typeRegex, nameRegex = null) {
  const scan = masked ?? maskStringLiterals(stripped);
  /** @type {{ start: number, end: number, closureParam: string }[]} */
  const ranges = [];
  for (const openBrace of collectTypedExtensionBlockOpenBraces(stripped, scan, typeRegex, nameRegex)) {
    const body = extractBalancedBraceContent(stripped, openBrace, scan);
    if (body === null) {
      continue;
    }
    ranges.push({
      start: openBrace + 1,
      end: openBrace + 1 + body.length,
      closureParam: parseKotlinCompileClosureParameter(stripped, openBrace + 1),
    });
  }
  return ranges;
}

function collectJavaExtensionBlockOpenBraces(stripped, scan, extRanges) {
  /** @type {number[]} */
  const openBraces = [];
  const seen = new Set();
  for (const javaMatch of scan.matchAll(/\bjava(?:\s*\(\s*\)|\s*\()?\s*\{/g)) {
    const javaBlockStart = javaMatch.index;
    if (!isAllowedJavaExtensionBlockStart(stripped, javaBlockStart)) {
      continue;
    }
    if (extRanges.some((range) => javaBlockStart >= range.start && javaBlockStart < range.end)) {
      continue;
    }
    const openBrace = javaMatch.index + javaMatch[0].length - 1;
    if (!seen.has(openBrace)) {
      seen.add(openBrace);
      openBraces.push(openBrace);
    }
  }
  for (const openBrace of collectTypedExtensionBlockOpenBraces(stripped, scan, /\bJavaPluginExtension\b/, /^(['"])java\1(?:\s*,|\s*$)/)) {
    if (extRanges.some((range) => openBrace >= range.start && openBrace < range.end)) {
      continue;
    }
    if (!seen.has(openBrace)) {
      seen.add(openBrace);
      openBraces.push(openBrace);
    }
  }
  return openBraces;
}

export function collectAndroidBlockRanges(stripped, masked) {
  return [
    ...collectFilteredBlockBodyRanges(
      stripped,
      masked,
      /\bandroid(?:\s*\(\s*\)|\s*\()?\s*\{/g,
      isAllowedAndroidConfigurationBlockStart,
    ),
    ...collectTypedExtensionBlockRanges(
      stripped,
      masked,
      /\b(?:LibraryExtension|ApplicationExtension|BaseExtension|CommonExtension)\b/,
      /^(['"])android\1(?:\s*,|\s*$)/,
    ),
  ];
}

export function collectCompileOptionsBlockRanges(stripped, masked) {
  const scan = masked ?? maskStringLiterals(stripped);
  const androidRanges = collectAndroidBlockRanges(stripped, masked);
  const spoofRanges = collectExcludedKotlinSpoofBlockRanges(stripped, masked);
  /** @type {{ start: number, end: number }[]} */
  const ranges = [];

  for (const match of scan.matchAll(/\bcompileOptions(?:\s*\(\s*\)|\s*\()?\s*\{/g)) {
    const blockStart = match.index;
    const matchingAndroidRanges = androidRanges.filter(
      (range) => blockStart >= range.start && blockStart < range.end,
    );
    const insideAndroidBlock = matchingAndroidRanges.length > 0;
    const afterCompileOptions = stripped.slice(blockStart);
    const qualifiedAndroidCompileOptions =
      (hasDottedReceiverBefore(stripped, blockStart, 'android.') &&
        /^compileOptions(?:\s*\(\s*\)|\s*\()?\s*\{/.test(afterCompileOptions)) ||
      (hasDottedReceiverBefore(stripped, blockStart, 'project.android.') &&
        /^compileOptions(?:\s*\(\s*\)|\s*\()?\s*\{/.test(afterCompileOptions));
    if (!insideAndroidBlock && !qualifiedAndroidCompileOptions) {
      continue;
    }
    const blockReceiver = explicitReceiverChainBefore(stripped, blockStart);
    const matchesAndroidClosureParam =
      insideAndroidBlock &&
      blockReceiver !== null &&
      (blockReceiver === matchingAndroidRanges[matchingAndroidRanges.length - 1].closureParam ||
        blockReceiver === 'this' ||
        blockReceiver === 'delegate');
    if (
      !matchesAndroidClosureParam &&
      !isAllowedCompileOptionsConfigurationReceiver(stripped, blockStart)
    ) {
      continue;
    }
    if (spoofRanges.some((range) => blockStart >= range.start && blockStart < range.end)) {
      continue;
    }
    const openBraceIndex = match.index + match[0].length - 1;
    const body = extractBalancedBraceContent(stripped, openBraceIndex, scan);
    if (body !== null) {
      ranges.push({
        start: openBraceIndex + 1,
        end: openBraceIndex + 1 + body.length,
        closureParam: parseKotlinCompileClosureParameter(stripped, openBraceIndex + 1),
      });
    }
  }

  return ranges;
}

/**
 * @param {string} stripped
 * @param {number} index
 * @returns {boolean}
 */
export function isAllowedKotlinOptionsConfigurationBlockStart(stripped, index) {
  const receiver = explicitReceiverChainBefore(stripped, index);
  if (receiver === null) {
    return true;
  }
  return new Set(['android', 'kotlin', 'project', 'project.android', 'delegate', 'kotlinTask']).has(receiver);
}

/**
 * @param {string} stripped
 * @param {number} index
 * @returns {boolean}
 */
export function isAllowedKotlinConfigurationBlockStart(stripped, index) {
  const receiver = explicitReceiverChainBefore(stripped, index);
  if (receiver === null) {
    return true;
  }
  return receiver === PROJECT_QUALIFIED_CONFIGURATION_RECEIVER;
}

/**
 * @param {string} before text before a property name at end of a dotted receiver chain
 * @returns {string}
 */
export function normalizeDottedReceiverPrefix(before) {
  return before
    .replace(/[ \t\r\n]+\?\./g, '?.')
    .replace(/\?\.[ \t\r\n]+/g, '?.')
    .replace(/[ \t\r\n]+\./g, '.')
    .replace(/\.[ \t\r\n]+/g, '.')
    .replace(/[ \t\r\n]+$/g, '');
}

/**
 * @param {string} stripped
 * @param {number} index
 * @param {string} receiverWithDot e.g. compileOptions.
 * @returns {boolean}
 */
export function hasDottedReceiverBefore(stripped, index, receiverWithDot) {
  const before = normalizeDottedReceiverPrefix(stripped.slice(0, index));
  const escaped = receiverWithDot.replace(/\./g, '\\??\\.');
  if (new RegExp(String.raw`(?:^|[^\w.?])(?:[\w]+\??\.)*${escaped}$`).test(before)) {
    return true;
  }
  const normalizedChain = explicitReceiverChainBefore(stripped, index);
  if (normalizedChain === null) {
    return false;
  }
  const suffix = receiverWithDot.endsWith('.') ? receiverWithDot.slice(0, -1) : receiverWithDot;
  return normalizedChain === suffix || normalizedChain.endsWith(`.${suffix}`);
}

/**
 * @param {string} stripped
 * @param {number} index start index of a property identifier
 * @returns {string | null}
 */
function canonicalizeExtensionLookupReceivers(before) {
  const replacements = [
    {
      canonical: 'java',
      typeNames: 'JavaPluginExtension',
      extName: 'java',
    },
    {
      canonical: 'android',
      typeNames: 'LibraryExtension|AppExtension|BaseExtension|CommonExtension|TestedExtension',
      extName: 'android',
    },
    {
      canonical: 'kotlin',
      typeNames:
        'KotlinAndroidProjectExtension|KotlinJvmProjectExtension|KotlinProjectExtension|KotlinMultiplatformExtension',
      extName: 'kotlin',
    },
  ];
  let normalized = before;
  for (const { canonical, typeNames, extName } of replacements) {
    const typeArg = `(?:[\\w.]+\\.)?(?:${typeNames})(?:\\s*(?:::\\s*class(?:\\.java)?|\\.class))?`;
    const typeGeneric = `<\\s*(?:[\\w.]+\\.)?(?:${typeNames})\\s*>\\s*\\(\\s*\\)`;
    const extPrefix = `(?:project\\s*\\??\\.\\s*)?(?:extensions|getExtensions\\s*\\(\\s*\\))\\s*\\??\\.\\s*`;
    const projPrefix = `(?:project\\s*\\??\\.\\s*)?`;
    const quotedName = `(?:'${extName}'|"${extName}")`;
    const lookupExpr =
      `(?:${extPrefix}(?:getByType|findByType)\\s*(?:${typeGeneric}|\\(\\s*${typeArg}\\s*\\))` +
      `|${extPrefix}(?:getByName|findByName)\\s*\\(\\s*${quotedName}\\s*\\)` +
      `|${projPrefix}the\\s*(?:${typeGeneric}|\\(\\s*${typeArg}\\s*\\)))`;
    const wrappedOrCast = `(?:\\(\\s*${lookupExpr}(?:\\s+as\\??\\s+(?:[\\w.]+\\.)?(?:${typeNames}))?\\s*\\)|${lookupExpr})`;
    const re = new RegExp(`(^|[^\\w.])${wrappedOrCast}(?=\\s*\\??\\.)`, 'g');
    normalized = normalized.replace(re, `$1${canonical}`);
  }
  const taskPrefix = `(?:project\\s*\\??\\.\\s*)?(?:tasks|getTasks\\s*\\(\\s*\\))`;
  const kotlinTaskType = `(?:[\\w.]+\\.)?Kotlin(?:Jvm)?Compile`;
  const kotlinTaskName = `(?:'[^'\\r\\n]*[Kk]otlin[^'\\r\\n]*'|"[^"\\r\\n]*[Kk]otlin[^"\\r\\n]*")`;
  const anyQuotedName = `(?:'[^'\\r\\n]*'|"[^"\\r\\n]*")`;
  const taskMethod = `(?:getByName|findByName|named|maybeCreate|replace|getByPath|findByPath)`;
  const taskLookup =
    `(?:${taskPrefix}\\s*\\??\\.\\s*${taskMethod}\\s*` +
    `(?:<\\s*${kotlinTaskType}\\s*>\\s*\\(\\s*${anyQuotedName}\\s*\\)` +
    `|\\(\\s*${anyQuotedName}\\s*,\\s*${kotlinTaskType}(?:\\s*(?:::\\s*class(?:\\.java)?|\\.class))?\\s*\\)` +
    `|\\(\\s*${kotlinTaskName}\\s*\\))` +
    `|${taskPrefix}\\s*\\[\\s*${kotlinTaskName}\\s*\\])` +
    `(?:\\s*\\??\\.\\s*get\\s*\\(\\s*\\))?`;
  const wrappedTaskLookup = `(?:\\(\\s*${taskLookup}(?:\\s+as\\??\\s+${kotlinTaskType})?\\s*\\)|${taskLookup})`;
  normalized = normalized.replace(
    new RegExp(`(^|[^\\w.])${wrappedTaskLookup}(?=\\s*\\??\\.)`, 'g'),
    '$1kotlinTask',
  );
  return normalized;
}

export function explicitReceiverChainBefore(stripped, index) {
  const before = canonicalizeExtensionLookupReceivers(
    normalizeDottedReceiverPrefix(stripped.slice(0, index)),
  );
  const match = before.match(
    /(?:^|[^\w.?])([\w]+(?:\s*\(\s*\))?(?:\??\.[\w]+(?:\s*\(\s*\))?)*)\??\.$/,
  );
  if (!match) {
    return null;
  }
  return match[1]
    .replace(/\?\./g, '.')
    .split('.')
    .map((segment) => {
      const getterMatch = segment.match(/^get([A-Z]\w*)\s*\(\s*\)$/);
      if (getterMatch) {
        return getterMatch[1][0].toLowerCase() + getterMatch[1].slice(1);
      }
      return segment;
    })
    .join('.');
}

const JAVA_COMPAT_ALLOWED_RECEIVERS = new Set([
  'this',
  'it',
  'delegate',
  'options',
  'compileOptions',
  'delegate.compileOptions',
  'android.compileOptions',
  'project.android.compileOptions',
  'project.compileOptions',
]);

const JVM_TARGET_ALLOWED_RECEIVERS = new Set([
  'this',
  'it',
  'delegate',
  'options',
  'kotlinOptions',
  'compilerOptions',
  'delegate.kotlinOptions',
  'delegate.compilerOptions',
  'android.kotlinOptions',
  'kotlin.compilerOptions',
  'project.android.kotlinOptions',
  'project.kotlin.compilerOptions',
  'kotlinTask.kotlinOptions',
  'kotlinTask.compilerOptions',
]);

const LANGUAGE_VERSION_ALLOWED_RECEIVERS = new Set([
  'this',
  'it',
  'delegate',
  'options',
  'toolchain',
  'delegate.toolchain',
  'java',
  'kotlin',
  'project.java',
  'project.kotlin',
]);

const JVM_TOOLCHAIN_DECLARATION_ALLOWED_RECEIVERS = new Set([
  'kotlin',
  'java',
  'this',
  'it',
  'delegate',
  'project.kotlin',
  'project.java',
]);

const JAVA_TOOLCHAIN_PROPERTY_CHAIN_RECEIVERS = new Set(['java.toolchain', 'project.java.toolchain']);

const JAVA_TOOLCHAIN_BLOCK_RECEIVERS = new Set(['java', 'project.java']);

const JAVA_EXTENSION_BLOCK_ALLOWED_RECEIVERS = new Set(['project']);

const JAVA_BLOCK_TOOLCHAIN_PROPERTY_CHAIN_RECEIVER = 'toolchain';

/**
 * @param {string | null} receiver
 * @param {Set<string>} allowed
 * @returns {boolean}
 */
function isAllowedExplicitReceiver(receiver, allowed) {
  if (receiver === null) {
    return true;
  }
  return allowed.has(receiver);
}

export function hasCompileOptionsReceiverBefore(stripped, index) {
  return (
    hasDottedReceiverBefore(stripped, index, 'compileOptions.') ||
    hasDottedReceiverBefore(stripped, index, 'project.android.compileOptions.')
  );
}

/**
 * @param {string} stripped
 * @param {number} compileOptionsBlockStart
 * @returns {boolean}
 */
export function isAllowedCompileOptionsConfigurationReceiver(stripped, compileOptionsBlockStart) {
  const receiver = explicitReceiverChainBefore(stripped, compileOptionsBlockStart);
  if (receiver === null) {
    return true;
  }
  const afterCompileOptions = stripped.slice(compileOptionsBlockStart);
  return (
    (hasDottedReceiverBefore(stripped, compileOptionsBlockStart, 'android.') &&
      /^compileOptions(?:\s*\(\s*\)|\s*\()?\s*\{/.test(afterCompileOptions)) ||
    (hasDottedReceiverBefore(stripped, compileOptionsBlockStart, 'project.android.') &&
      /^compileOptions(?:\s*\(\s*\)|\s*\()?\s*\{/.test(afterCompileOptions))
  );
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @param {number} index
 * @returns {boolean}
 */
export function isWriteInCompileOptionsScope(stripped, masked, index) {
  const ranges = collectCompileOptionsBlockRanges(stripped, masked);
  if (ranges.some((range) => index >= range.start && index < range.end)) {
    return true;
  }
  return hasCompileOptionsReceiverBefore(stripped, index);
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @param {{ index: number, expression: string }[]} writes
 * @returns {{ index: number, expression: string }[]}
 */
export function filterCompileOptionsScopedWrites(stripped, masked, writes) {
  const compileOptionsRanges = collectCompileOptionsBlockRanges(stripped, masked);
  const androidRanges = collectAndroidBlockRanges(stripped, masked);
  const spoofRanges = collectExcludedKotlinSpoofBlockRanges(stripped, masked);
  return writes.filter((write) => {
    const matchingRanges = compileOptionsRanges.filter(
      (range) => write.index >= range.start && write.index < range.end,
    );
    const inScope =
      matchingRanges.length > 0 || hasCompileOptionsReceiverBefore(stripped, write.index);
    if (!inScope) {
      return false;
    }
    const receiver = explicitReceiverChainBefore(stripped, write.index);
    if (isAllowedExplicitReceiver(receiver, JAVA_COMPAT_ALLOWED_RECEIVERS)) {
      return true;
    }
    const innermostCompileOptions =
      matchingRanges.length > 0 ? matchingRanges[matchingRanges.length - 1] : null;
    if (innermostCompileOptions !== null && receiver !== null) {
      if (receiver === innermostCompileOptions.closureParam) {
        return true;
      }
    }
    if (
      receiver !== null &&
      !spoofRanges.some((range) => write.index >= range.start && write.index < range.end)
    ) {
      const matchingAndroid = androidRanges.filter(
        (range) => write.index >= range.start && write.index < range.end,
      );
      if (matchingAndroid.length > 0) {
        const innermostAndroid = matchingAndroid[matchingAndroid.length - 1];
        const isShadowedByInnerParam =
          innermostCompileOptions !== null &&
          innermostCompileOptions.closureParam !== null &&
          innermostCompileOptions.closureParam === innermostAndroid.closureParam;
        if (
          (!isShadowedByInnerParam &&
            receiver === `${innermostAndroid.closureParam}.compileOptions`) ||
          receiver === 'this.compileOptions' ||
          receiver === 'delegate.compileOptions'
        ) {
          return true;
        }
      }
    }
    return false;
  });
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @param {RegExp} blockOpenRe
 * @returns {{ start: number, end: number }[]}
 */
function collectBlockBodyRanges(stripped, masked, blockOpenRe) {
  const scan = masked ?? maskStringLiterals(stripped);
  /** @type {{ start: number, end: number }[]} */
  const ranges = [];

  for (const match of scan.matchAll(blockOpenRe)) {
    const openBraceIndex = match.index + match[0].length - 1;
    const body = extractBalancedBraceContent(stripped, openBraceIndex, scan);
    if (body !== null) {
      ranges.push({
        start: openBraceIndex + 1,
        end: openBraceIndex + 1 + body.length,
      });
    }
  }

  return ranges;
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @param {RegExp} blockOpenRe
 * @param {(stripped: string, index: number) => boolean} allowBlockStart
 * @returns {{ start: number, end: number }[]}
 */
function collectFilteredBlockBodyRanges(stripped, masked, blockOpenRe, allowBlockStart) {
  const scan = masked ?? maskStringLiterals(stripped);
  /** @type {{ start: number, end: number }[]} */
  const ranges = [];

  for (const match of scan.matchAll(blockOpenRe)) {
    if (!allowBlockStart(stripped, match.index)) {
      continue;
    }
    const openBraceIndex = match.index + match[0].length - 1;
    const body = extractBalancedBraceContent(stripped, openBraceIndex, scan);
    if (body !== null) {
      ranges.push({
        start: openBraceIndex + 1,
        end: openBraceIndex + 1 + body.length,
        closureParam: parseKotlinCompileClosureParameter(stripped, openBraceIndex + 1),
      });
    }
  }

  return ranges;
}

/**
 * @param {string} stripped
 * @param {number} bodyContentStart
 * @returns {string}
 */
function parseKotlinCompileClosureParameter(stripped, bodyContentStart) {
  const pos = skipAllWhitespace(stripped, bodyContentStart);
  const slice = stripped.slice(pos, pos + 240);
  const groovyParam = slice.match(
    /^(?:final\s+)?(?:[A-Za-z_][\w$.]*(?:<[^>{};=()]*>)?\s+)?([A-Za-z_][\w]*)\s*->/,
  );
  if (groovyParam) {
    return groovyParam[1];
  }
  const kotlinParam = slice.match(
    /^([A-Za-z_][\w]*)\s*:\s*[A-Za-z_][\w$.]*(?:<[^>{};=()]*>)?\??\s*->/,
  );
  return kotlinParam ? kotlinParam[1] : 'it';
}

/**
 * @param {string} masked
 * @param {number} writeIndex
 * @param {{ start: number, end: number }} configureRange
 * @param {'kotlinOptions' | 'compilerOptions'} name
 * @returns {boolean}
 */
function isKotlinJvmTargetImplicitReceiverShadowed(masked, writeIndex, configureRange, name) {
  const prefix = masked.slice(configureRange.start, writeIndex);
  const shadowDecl = new RegExp(
    String.raw`(?:^|[\n;{}])\s*(?:def|val|var)\s+${createIdentifierBoundaryPattern(name)}\b`,
    'g',
  );
  return shadowDecl.test(prefix);
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @returns {{ start: number, end: number }[]}
 */
export function collectExcludedKotlinSpoofBlockRanges(stripped, masked) {
  return [
    ...collectBlockBodyRanges(stripped, masked, /\bext\s*\{/g),
    ...collectBlockBodyRanges(stripped, masked, /\bjava(?:\s*\(\s*\)|\s*\()?\s*\{/g),
  ];
}

/**
 * @param {string} stripped
 * @param {number} afterTypeTokenIndex index after KotlinCompile type paren or generic close
 * @param {string} scan
 * @param {boolean} allowCallParens
 * @returns {number}
 */
function kotlinCompileConfigureOpenBraceIndex(stripped, afterTypeTokenIndex, scan, allowCallParens) {
  let pos = skipHorizontalWhitespace(stripped, afterTypeTokenIndex);
  if (allowCallParens && stripped[pos] === '(') {
    const callArgs = extractBalancedParenContent(stripped, pos, scan);
    if (callArgs !== null) {
      pos += callArgs.length + 2;
      pos = skipHorizontalWhitespace(stripped, pos);
    }
  }
  if (stripped[pos] === '{') {
    return pos;
  }
  while (true) {
    const dotPos = skipAllWhitespace(stripped, pos);
    if (!(stripped[dotPos] === '.' || (stripped[dotPos] === '?' && stripped[dotPos + 1] === '.'))) {
      return -1;
    }
    const tail = stripped.slice(dotPos);
    const methodMatch = tail.match(/^\??\.\s*(?:configureEach|configure|all)(?:\s*\(\s*\)|\s*\()?\s*\{/);
    if (methodMatch) {
      return dotPos + methodMatch[0].length - 1;
    }
    const filterMatch = tail.match(/^\??\.\s*matching\b/);
    if (!filterMatch) {
      return -1;
    }
    pos = skipAllWhitespace(stripped, dotPos + filterMatch[0].length);
    let advanced = false;
    if (stripped[pos] === '(') {
      const args = extractBalancedParenContent(stripped, pos, scan);
      if (args === null) {
        return -1;
      }
      pos += args.length + 2;
      advanced = true;
      pos = skipHorizontalWhitespace(stripped, pos);
    }
    if (stripped[pos] === '{') {
      const body = extractBalancedBraceContent(stripped, pos, scan);
      if (body === null) {
        return -1;
      }
      pos += body.length + 2;
      advanced = true;
    }
    if (!advanced) {
      return -1;
    }
  }
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @returns {{ start: number, end: number, closureParam: string }[]}
 */
function isAllowedTasksConfigurationBlockStart(stripped, index) {
  const receiver = explicitReceiverChainBefore(stripped, index);
  return receiver === null || receiver === PROJECT_QUALIFIED_CONFIGURATION_RECEIVER;
}

function isAllowedTaskSelectionReceiver(stripped, index, taskContainerRanges) {
  const receiver = explicitReceiverChainBefore(stripped, index);
  if (receiver === 'tasks' || receiver === 'project.tasks') {
    return true;
  }
  const matchingContainers = taskContainerRanges.filter(
    (range) => index >= range.start && index < range.end,
  );
  if (matchingContainers.length === 0) {
    return false;
  }
  if (receiver === null || receiver === 'this' || receiver === 'delegate') {
    return true;
  }
  const innermost = matchingContainers[matchingContainers.length - 1];
  return receiver === innermost.closureParam;
}

function buildKotlinCompileTaskScopeKey(chainHeader, bodyStart, bodyEnd) {
  const namedTask = chainHeader.match(
    /(?:\btasks\s*\??\.\s*)?\b(?:named|register|create|getByName|findByName|maybeCreate|replace)\s*(?:<[^>]*>)?(?:\s*\(\s*|[ \t]+)(['"])([^'"]+)\1/,
  );
  if (namedTask) {
    return `task:named:${namedTask[2]}`;
  }
  if (/(?:\btasks\s*\??\.\s*)?\bwithType\b/.test(chainHeader) && !/\.\s*matching\b/.test(chainHeader)) {
    const typeMatch = chainHeader.match(/\b(Kotlin(?:Jvm)?Compile)\b/);
    if (typeMatch) {
      return `task:withType:${typeMatch[1]}`;
    }
  }
  return `task:block:${bodyStart}:${bodyEnd}`;
}

/**
 * Find a trailing configuration closure passed as the last argument inside a
 * task-selection call's parentheses, e.g.
 * `tasks.withType(KotlinCompile, { task -> ... })`,
 * `tasks.named('compileReleaseKotlin', KotlinCompile, { ... })`, or
 * `tasks.withType<KotlinCompile>({ ... })`.
 * @param {string} stripped
 * @param {number} openParenIndex
 * @param {number} innerLength
 * @param {string} scan
 * @returns {number}
 */
function findTrailingClosureOpenBraceInArgList(stripped, openParenIndex, innerLength, scan) {
  const argsStart = openParenIndex + 1;
  let effectiveEnd = argsStart + innerLength;
  while (effectiveEnd > argsStart && /\s/.test(stripped[effectiveEnd - 1])) {
    effectiveEnd--;
  }
  if (effectiveEnd > argsStart && scan[effectiveEnd - 1] === ',') {
    effectiveEnd--;
    while (effectiveEnd > argsStart && /\s/.test(stripped[effectiveEnd - 1])) {
      effectiveEnd--;
    }
  }
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let lastArgStart = argsStart;
  for (let i = argsStart; i < effectiveEnd; i++) {
    const ch = scan[i];
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth--;
    else if (ch === ',' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      lastArgStart = i + 1;
    }
  }
  const argPos = skipAllWhitespace(stripped, lastArgStart);
  if (argPos >= effectiveEnd) {
    return -1;
  }
  let braceIndex = -1;
  if (stripped[argPos] === '{') {
    braceIndex = argPos;
  } else {
    const tail = stripped.slice(argPos, effectiveEnd);
    const actionMatch = tail.match(
      /^(?:org\.gradle\.api\.)?Action(?:\s*<[^>]*>)?(?:\s*\(\s*\)|\s*\()?\s*\{/,
    );
    if (actionMatch) {
      braceIndex = argPos + actionMatch[0].length - 1;
    }
  }
  if (braceIndex === -1) {
    return -1;
  }
  const body = extractBalancedBraceContent(stripped, braceIndex, scan);
  if (body === null) {
    return -1;
  }
  let afterBody = skipAllWhitespace(stripped, braceIndex + body.length + 2);
  if (afterBody < effectiveEnd && stripped[afterBody] === ')') {
    afterBody = skipAllWhitespace(stripped, afterBody + 1);
  }
  return afterBody === effectiveEnd ? braceIndex : -1;
}

export function collectKotlinCompileTaskConfigureRanges(stripped, masked) {
  const scan = masked ?? maskStringLiterals(stripped);
  const taskContainerRanges = collectFilteredBlockBodyRanges(
    stripped,
    masked,
    /\btasks(?:\s*\(\s*\)|\s*\()?\s*\{/g,
    isAllowedTasksConfigurationBlockStart,
  );
  /** @type {{ start: number, end: number, closureParam: string, taskScopeKey: string, taskType: string | null }[]} */
  const ranges = [];

  const pushRangeForOpenBrace = (matchIndex, openBraceIndex, requireKotlinOptions = false) => {
    const bodyStart = openBraceIndex + 1;
    const body = extractBalancedBraceContent(stripped, openBraceIndex, scan);
    if (body === null) {
      return;
    }
    const bodyEnd = bodyStart + body.length;
    if (requireKotlinOptions && !/\b(?:kotlinOptions|compilerOptions|getKotlinOptions|getCompilerOptions)\b/.test(scan.slice(bodyStart, bodyEnd))) {
      return;
    }
    const chainHeader = stripped.slice(matchIndex, openBraceIndex);
    const taskTypeMatch = chainHeader.match(/\b(Kotlin(?:Jvm)?Compile)\b/);
    ranges.push({
      start: bodyStart,
      end: bodyEnd,
      closureParam: parseKotlinCompileClosureParameter(stripped, bodyStart),
      taskScopeKey: buildKotlinCompileTaskScopeKey(chainHeader, bodyStart, bodyEnd),
      taskType: taskTypeMatch ? taskTypeMatch[1] : null,
    });
  };

  for (const match of scan.matchAll(/\b(?:withType|named|register|create|getByName|findByName|maybeCreate|replace)\s*\(/g)) {
    if (!isAllowedTaskSelectionReceiver(stripped, match.index, taskContainerRanges)) {
      continue;
    }
    const openParenIndex = match.index + match[0].length - 1;
    const inner = extractBalancedParenContent(stripped, openParenIndex, scan);
    if (inner === null) {
      continue;
    }
    const innerScan = scan.slice(openParenIndex + 1, openParenIndex + 1 + inner.length);
    const hasExplicitKotlinType = /\bKotlin(?:Jvm)?Compile\b/.test(innerScan);
    const isUntypedNamedTask =
      !hasExplicitKotlinType &&
      /^(?:named|getByName|findByName|maybeCreate|replace)\s*\($/.test(match[0]) &&
      !/\b(?:JavaCompile|Test|Jar|Copy|Delete|Exec|DefaultTask)\b/.test(innerScan);
    if (!hasExplicitKotlinType && !isUntypedNamedTask) {
      continue;
    }
    const argClosureOpenBrace = findTrailingClosureOpenBraceInArgList(
      stripped,
      openParenIndex,
      inner.length,
      scan,
    );
    if (argClosureOpenBrace !== -1) {
      pushRangeForOpenBrace(match.index, argClosureOpenBrace, isUntypedNamedTask);
    }
    const afterParen = openParenIndex + inner.length + 2;
    const openBraceIndex = kotlinCompileConfigureOpenBraceIndex(stripped, afterParen, scan, false);
    if (openBraceIndex !== -1) {
      pushRangeForOpenBrace(match.index, openBraceIndex, isUntypedNamedTask);
    }
  }

  for (const match of scan.matchAll(/\b(?:withType|named|register|create|getByName|findByName|maybeCreate|replace)\s*</g)) {
    if (!isAllowedTaskSelectionReceiver(stripped, match.index, taskContainerRanges)) {
      continue;
    }
    const closeAngle = stripped.indexOf('>', match.index);
    if (closeAngle === -1) {
      continue;
    }
    const typeArg = scan.slice(match.index, closeAngle + 1);
    if (!/\bKotlin(?:Jvm)?Compile\b/.test(typeArg)) {
      continue;
    }
    const afterAngle = skipHorizontalWhitespace(stripped, closeAngle + 1);
    if (stripped[afterAngle] === '(') {
      const callArgs = extractBalancedParenContent(stripped, afterAngle, scan);
      if (callArgs !== null) {
        const argClosureOpenBrace = findTrailingClosureOpenBraceInArgList(
          stripped,
          afterAngle,
          callArgs.length,
          scan,
        );
        if (argClosureOpenBrace !== -1) {
          pushRangeForOpenBrace(match.index, argClosureOpenBrace);
        }
      }
    }
    const openBraceIndex = kotlinCompileConfigureOpenBraceIndex(stripped, closeAngle + 1, scan, true);
    if (openBraceIndex !== -1) {
      pushRangeForOpenBrace(match.index, openBraceIndex);
    }
  }

  for (const match of scan.matchAll(/\b(withType|named|register|create|getByName|findByName|maybeCreate|replace)[ \t]+(?![(<])/g)) {
    if (!isAllowedTaskSelectionReceiver(stripped, match.index, taskContainerRanges)) {
      continue;
    }
    const methodName = match[1];
    const argsStart = match.index + match[0].length;
    if (argsStart >= scan.length || /[{;\r\n}]/.test(scan[argsStart])) {
      continue;
    }
    let parenDepth = 0;
    let bracketDepth = 0;
    let lastNonWs = '';
    for (let i = argsStart; i < scan.length; i++) {
      const ch = scan[i];
      if (ch === '(') {
        parenDepth++;
        lastNonWs = ch;
        continue;
      }
      if (ch === ')') {
        if (parenDepth === 0) break;
        parenDepth--;
        lastNonWs = ch;
        continue;
      }
      if (ch === '[') {
        bracketDepth++;
        lastNonWs = ch;
        continue;
      }
      if (ch === ']') {
        if (bracketDepth === 0) break;
        bracketDepth--;
        lastNonWs = ch;
        continue;
      }
      if (parenDepth === 0 && bracketDepth === 0) {
        if (ch === ';' || ch === '}') {
          break;
        }
        if (ch === '\n') {
          if (lastNonWs !== ',') {
            break;
          }
          continue;
        }
        if (ch === '{') {
          const headerScan = scan.slice(argsStart, i);
          const hasExplicitKotlinType = /\bKotlin(?:Jvm)?Compile\b/.test(headerScan);
          const isUntypedNamedTask =
            !hasExplicitKotlinType &&
            /^(?:named|getByName|findByName|maybeCreate|replace)$/.test(methodName) &&
            !/\b(?:JavaCompile|Test|Jar|Copy|Delete|Exec|DefaultTask)\b/.test(headerScan);
          if (!hasExplicitKotlinType && !isUntypedNamedTask) {
            break;
          }
          const trimmedHeader = stripped.slice(argsStart, i).trimEnd();
          const hasCommaClosure = /,$/.test(trimmedHeader);
          const hasActionClosure =
            /,\s*(?:org\.gradle\.api\.)?Action(?:\s*<[^>]*>)?(?:\s*\(\s*\)|\s*\()?$/.test(
              trimmedHeader,
            );
          const hasCommandChainConfigure =
            /\s+(?:configureEach|configure|all)(?:\s*\(\s*\)|\s*\()?$/.test(trimmedHeader);
          if (hasCommaClosure || hasActionClosure || hasCommandChainConfigure) {
            pushRangeForOpenBrace(match.index, i, isUntypedNamedTask);
          }
          break;
        }
      }
      if (!/\s/.test(ch)) {
        lastNonWs = ch;
      }
    }
  }

  return ranges;
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @returns {{ start: number, end: number }[]}
 */
export function collectKotlinBlockRanges(stripped, masked) {
  return [
    ...collectFilteredBlockBodyRanges(
      stripped,
      masked,
      /\bkotlin(?:\s*\(\s*\)|\s*\()?\s*\{/g,
      isAllowedKotlinConfigurationBlockStart,
    ),
    ...collectTypedExtensionBlockRanges(
      stripped,
      masked,
      /\b(?:Kotlin(?:Android|Jvm|Multiplatform)?ProjectExtension|KotlinMultiplatformExtension|KotlinBaseExtension)\b/,
      /^(['"])kotlin\1(?:\s*,|\s*$)/,
    ),
  ];
}

function collectKotlinOptionsBlockRanges(stripped, masked) {
  const androidRanges = collectAndroidBlockRanges(stripped, masked);
  const kotlinRanges = collectKotlinBlockRanges(stripped, masked);
  const enclosingParents = [...androidRanges, ...kotlinRanges];
  const allowOptionsBlockStart = (text, index) => {
    if (isAllowedKotlinOptionsConfigurationBlockStart(text, index)) {
      return true;
    }
    const receiver = explicitReceiverChainBefore(text, index);
    if (receiver === null) {
      return true;
    }
    const matchingParents = enclosingParents.filter(
      (range) => index >= range.start && index < range.end,
    );
    return matchingParents.some(
      (range) => receiver === range.closureParam || receiver === 'this' || receiver === 'delegate',
    );
  };
  return [
    ...collectFilteredBlockBodyRanges(
      stripped,
      masked,
      /\bkotlinOptions(?:\s*\(\s*\)|\s*\()?\s*\{/g,
      allowOptionsBlockStart,
    ),
    ...collectFilteredBlockBodyRanges(
      stripped,
      masked,
      /\bcompilerOptions(?:\s*\(\s*\)|\s*\()?\s*\{/g,
      allowOptionsBlockStart,
    ),
  ];
}

export function collectKotlinConfigBlockRanges(stripped, masked) {
  return [
    ...collectKotlinOptionsBlockRanges(stripped, masked),
    ...collectKotlinBlockRanges(stripped, masked),
    ...collectKotlinCompileTaskConfigureRanges(stripped, masked),
  ];
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @param {number} index
 * @returns {boolean}
 */
function indexInsideRanges(index, ranges) {
  return ranges.some((range) => index >= range.start && index < range.end);
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @param {number} index
 * @returns {boolean}
 */
export function isWriteInKotlinJvmTargetScope(stripped, masked, index) {
  if (indexInsideRanges(index, collectExcludedKotlinSpoofBlockRanges(stripped, masked))) {
    return false;
  }

  if (indexInsideRanges(index, collectKotlinConfigBlockRanges(stripped, masked))) {
    return true;
  }

  return (
    hasDottedReceiverBefore(stripped, index, 'kotlinOptions.') ||
    hasDottedReceiverBefore(stripped, index, 'compilerOptions.') ||
    hasDottedReceiverBefore(stripped, index, 'android.kotlinOptions.') ||
    hasDottedReceiverBefore(stripped, index, 'kotlin.compilerOptions.') ||
    hasDottedReceiverBefore(stripped, index, 'project.android.kotlinOptions.') ||
    hasDottedReceiverBefore(stripped, index, 'project.kotlin.compilerOptions.')
  );
}

/**
 * @param {string | null} receiver
 * @returns {boolean}
 */
function isAllowedJvmToolchainDeclarationReceiver(receiver) {
  if (receiver === null) {
    return true;
  }
  return JVM_TOOLCHAIN_DECLARATION_ALLOWED_RECEIVERS.has(receiver);
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @param {number} index
 * @returns {boolean}
 */
/**
 * @param {string} stripped
 * @param {number} javaKeywordIndex
 * @returns {boolean}
 */
export function isAllowedJavaExtensionBlockStart(stripped, javaKeywordIndex) {
  const before = normalizeDottedReceiverPrefix(stripped.slice(0, javaKeywordIndex));
  const receiverMatch = before.match(/(?:^|[^\w.])([\w]+(?:\.[\w]+)*)\.$/);
  if (!receiverMatch) {
    return true;
  }
  return JAVA_EXTENSION_BLOCK_ALLOWED_RECEIVERS.has(receiverMatch[1]);
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @returns {{ index: number, kind: 'chain', body: string }[]}
 */
export function collectJavaToolchainPropertyChainDeclarations(stripped, masked) {
  const scan = masked ?? maskStringLiterals(stripped);
  const extRanges = collectBlockBodyRanges(stripped, masked, /\bext\s*\{/g);
  const filterChainWrite = (write) => {
    if (indexInsideRanges(write.index, extRanges)) {
      return false;
    }
    const receiver = explicitReceiverChainBefore(stripped, write.index);
    if (receiver === null) {
      return false;
    }
    return JAVA_TOOLCHAIN_PROPERTY_CHAIN_RECEIVERS.has(receiver);
  };
  const explicitWrites = [
    ...collectIdentifierAssignmentWrites(stripped, 'languageVersion', scan),
    ...collectPropertyProviderWrites(stripped, 'languageVersion', scan),
    ...collectPropertyMethodCallWrites(stripped, 'languageVersion', scan),
    ...collectJavaBeanSetterWrites(stripped, 'setLanguageVersion', scan),
  ].filter(filterChainWrite);
  const conventionWrites = collectPropertyConventionWrites(stripped, 'languageVersion', scan).filter(
    filterChainWrite,
  );

  return selectEffectivePropertyWrites(explicitWrites, conventionWrites).map((write) => ({
    index: write.index,
    kind: 'chain',
    body: write.expression,
    ...(write.isConvention ? { isConvention: true } : {}),
  }));
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @returns {{ index: number, kind: 'block', body: string }[]}
 */
export function collectQualifiedJavaToolchainBlockDeclarations(stripped, masked) {
  const scan = masked ?? maskStringLiterals(stripped);
  const extRanges = collectBlockBodyRanges(stripped, masked, /\bext\s*\{/g);
  /** @type {{ index: number, kind: 'block', body: string }[]} */
  const declarations = [];

  for (const match of scan.matchAll(/\btoolchain(?:\s*\(\s*\)|\s*\()?\s*\{/g)) {
    const blockStart = match.index;
    if (extRanges.some((range) => blockStart >= range.start && blockStart < range.end)) {
      continue;
    }
    const afterToolchain = stripped.slice(blockStart);
    if (!/^toolchain(?:\s*\(\s*\)|\s*\()?\s*\{/.test(afterToolchain)) {
      continue;
    }
    const receiver = explicitReceiverChainBefore(stripped, blockStart);
    if (receiver === null || !JAVA_TOOLCHAIN_BLOCK_RECEIVERS.has(receiver)) {
      continue;
    }
    const openBraceIndex = blockStart + match[0].length - 1;
    const body = extractBalancedBraceContent(stripped, openBraceIndex, scan);
    if (body !== null) {
      declarations.push({ index: blockStart, kind: 'block', body });
    }
  }

  return declarations;
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @returns {{ index: number, kind: 'chain', body: string }[]}
 */
export function collectJavaBlockToolchainPropertyChainDeclarations(
  stripped,
  masked,
  maskOptions = { groovySlashyStrings: true },
) {
  const scan = masked ?? maskStringLiterals(stripped, maskOptions);
  const extRanges = collectBlockBodyRanges(stripped, masked, /\bext\s*\{/g);
  /** @type {{ index: number, kind: 'chain', body: string }[]} */
  const declarations = [];

  for (const javaOpenBrace of collectJavaExtensionBlockOpenBraces(stripped, scan, extRanges)) {
    const javaBody = extractBalancedBraceContent(stripped, javaOpenBrace, scan);
    if (javaBody === null) {
      continue;
    }
    const javaBodyStart = javaOpenBrace + 1;
    const javaBodyMasked = maskStringLiterals(javaBody, maskOptions);
    const javaClosureParam = parseKotlinCompileClosureParameter(javaBody, 0);
    const nestedExtRanges = collectBlockBodyRanges(javaBody, javaBodyMasked, /\bext\s*\{/g);
    const filterBlockChainWrite = (write) => {
      if (indexInsideRanges(write.index, nestedExtRanges)) {
        return false;
      }
      const receiver = explicitReceiverChainBefore(javaBody, write.index);
      return (
        receiver === JAVA_BLOCK_TOOLCHAIN_PROPERTY_CHAIN_RECEIVER ||
        receiver === `${javaClosureParam}.${JAVA_BLOCK_TOOLCHAIN_PROPERTY_CHAIN_RECEIVER}` ||
        receiver === `this.${JAVA_BLOCK_TOOLCHAIN_PROPERTY_CHAIN_RECEIVER}` ||
        receiver === `delegate.${JAVA_BLOCK_TOOLCHAIN_PROPERTY_CHAIN_RECEIVER}`
      );
    };
    const explicitWrites = [
      ...collectIdentifierAssignmentWrites(javaBody, 'languageVersion', javaBodyMasked),
      ...collectPropertyProviderWrites(javaBody, 'languageVersion', javaBodyMasked),
      ...collectPropertyMethodCallWrites(javaBody, 'languageVersion', javaBodyMasked),
      ...collectJavaBeanSetterWrites(javaBody, 'setLanguageVersion', javaBodyMasked),
    ].filter(filterBlockChainWrite);
    const conventionWrites = collectPropertyConventionWrites(
      javaBody,
      'languageVersion',
      javaBodyMasked,
    ).filter(filterBlockChainWrite);

    for (const write of selectEffectivePropertyWrites(explicitWrites, conventionWrites)) {
      declarations.push({
        index: javaBodyStart + write.index,
        kind: 'chain',
        body: write.expression,
        ...(write.isConvention ? { isConvention: true } : {}),
      });
    }
  }

  return declarations;
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @returns {({ index: number, kind: 'block', body: string } | { index: number, kind: 'chain', body: string })[]}
 */
export function collectAllJavaToolchainDeclarations(
  stripped,
  masked,
  maskOptions = { groovySlashyStrings: true },
) {
  const combined = [
    ...collectJavaExtensionToolchainDeclarations(stripped, masked, maskOptions),
    ...collectQualifiedJavaToolchainBlockDeclarations(stripped, masked),
    ...collectJavaToolchainPropertyChainDeclarations(stripped, masked),
    ...collectJavaBlockToolchainPropertyChainDeclarations(stripped, masked, maskOptions),
  ];
  const tagged = combined.map((decl) => {
    if (decl.kind !== 'block') {
      return decl;
    }
    const blockMasked = maskStringLiterals(decl.body, maskOptions);
    const writes = collectLanguageVersionWrites(decl.body, blockMasked);
    if (writes.length === 0) {
      return { ...decl, missingLanguageVersion: true };
    }
    if (writes.every((write) => write.isConvention === true)) {
      return { ...decl, isConvention: true };
    }
    return decl;
  });
  const withLanguageVersion = tagged.filter((decl) => !decl.missingLanguageVersion);
  const candidateDecls = withLanguageVersion.length > 0 ? withLanguageVersion : tagged;
  const explicitCombined = candidateDecls.filter((decl) => !decl.isConvention);
  if (explicitCombined.length > 0) {
    return explicitCombined;
  }
  if (candidateDecls.length > 1 && candidateDecls.every((decl) => decl.isConvention)) {
    const sorted = [...candidateDecls].sort((left, right) => left.index - right.index);
    return [sorted.at(-1)];
  }
  return candidateDecls;
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @returns {{ index: number, kind: 'block', body: string }[]}
 */
export function collectJavaExtensionToolchainDeclarations(
  stripped,
  masked,
  maskOptions = { groovySlashyStrings: true },
) {
  const scan = masked ?? maskStringLiterals(stripped, maskOptions);
  const extRanges = collectBlockBodyRanges(stripped, masked, /\bext\s*\{/g);
  /** @type {{ index: number, kind: 'block', body: string }[]} */
  const declarations = [];

  for (const javaOpenBrace of collectJavaExtensionBlockOpenBraces(stripped, scan, extRanges)) {
    const javaBody = extractBalancedBraceContent(stripped, javaOpenBrace, scan);
    if (javaBody === null) {
      continue;
    }
    const javaBodyMasked = maskStringLiterals(javaBody, maskOptions);
    const javaClosureParam = parseKotlinCompileClosureParameter(javaBody, 0);
    for (const toolchainMatch of javaBodyMasked.matchAll(/\btoolchain(?:\s*\(\s*\)|\s*\()?\s*\{/g)) {
      const toolchainReceiver = explicitReceiverChainBefore(javaBody, toolchainMatch.index);
      if (
        toolchainReceiver !== null &&
        toolchainReceiver !== javaClosureParam &&
        toolchainReceiver !== 'this' &&
        toolchainReceiver !== 'delegate'
      ) {
        continue;
      }
      const toolchainOpenBrace = toolchainMatch.index + toolchainMatch[0].length - 1;
      const toolchainBody = extractBalancedBraceContent(javaBody, toolchainOpenBrace, javaBodyMasked);
      if (toolchainBody === null) {
        continue;
      }
      declarations.push({
        index: javaOpenBrace + 1 + toolchainMatch.index,
        kind: 'block',
        body: toolchainBody,
      });
    }
  }

  return declarations;
}

export function isJvmToolchainInKotlinScope(stripped, masked, index, maskOptions = { groovySlashyStrings: true }) {
  const extRanges = collectBlockBodyRanges(stripped, masked, /\bext\s*\{/g);
  if (indexInsideRanges(index, extRanges)) {
    return false;
  }

  if (
    collectAllJavaToolchainDeclarations(stripped, masked, maskOptions).some(
      (declaration) => declaration.index === index,
    )
  ) {
    return true;
  }

  if (indexInsideRanges(index, collectExcludedKotlinSpoofBlockRanges(stripped, masked))) {
    return false;
  }

  const receiver = explicitReceiverChainBefore(stripped, index);

  const matchingKotlinRanges = collectKotlinConfigBlockRanges(stripped, masked).filter(
    (range) => index >= range.start && index < range.end,
  );
  if (matchingKotlinRanges.length > 0) {
    if (isAllowedJvmToolchainDeclarationReceiver(receiver)) {
      return true;
    }
    const innermost = matchingKotlinRanges[matchingKotlinRanges.length - 1];
    return receiver !== null && receiver === innermost.closureParam;
  }

  if (receiver === null) {
    return false;
  }

  if (isAllowedJvmToolchainDeclarationReceiver(receiver)) {
    return true;
  }

  return hasDottedReceiverBefore(stripped, index, 'kotlin.jvmToolchain');
}

/**
 * @param {string} stripped
 * @param {string} masked
 * @param {{ index: number, expression: string }[]} writes
 * @returns {{ index: number, expression: string }[]}
 */
/**
 * @param {string} stripped
 * @param {string} masked
 * @param {number} writeIndex
 * @param {string | null} receiver
 * @returns {boolean}
 */
/**
 * @param {string} stripped
 * @param {string} masked
 * @param {{ start: number, end: number, closureParam: string }} configureRange
 * @returns {{ start: number, end: number, closureParam: string, allowed: boolean }[]}
 */
function collectNestedTaskKotlinOptionsRanges(stripped, masked, configureRange) {
  const scan = masked ?? maskStringLiterals(stripped);
  const bodySlice = scan.slice(configureRange.start, configureRange.end);
  const param = configureRange.closureParam;
  /** @type {{ start: number, end: number, closureParam: string, allowed: boolean }[]} */
  const ranges = [];

  for (const match of bodySlice.matchAll(/\b(kotlinOptions|compilerOptions)(?:\s*\(\s*\)|\s*\()?\s*\{/g)) {
    const optionName = /** @type {'kotlinOptions' | 'compilerOptions'} */ (match[1]);
    const blockStart = configureRange.start + match.index;
    const blockReceiver = explicitReceiverChainBefore(stripped, blockStart);
    const allowed =
      blockReceiver === null
        ? !isKotlinJvmTargetImplicitReceiverShadowed(scan, blockStart, configureRange, optionName)
        : blockReceiver === 'this' || blockReceiver === 'delegate' || blockReceiver === param;
    const openBraceIndex = blockStart + match[0].length - 1;
    const body = extractBalancedBraceContent(stripped, openBraceIndex, scan);
    if (body === null) {
      continue;
    }
    const bodyStart = openBraceIndex + 1;
    ranges.push({
      start: bodyStart,
      end: bodyStart + body.length,
      closureParam: parseKotlinCompileClosureParameter(stripped, bodyStart),
      allowed,
    });
  }

  return ranges;
}

export function isAllowedKotlinJvmTargetExplicitReceiver(stripped, masked, writeIndex, receiver) {
  const configureRanges = collectKotlinCompileTaskConfigureRanges(stripped, masked);
  const insideConfigure = configureRanges.find(
    (range) => writeIndex >= range.start && writeIndex < range.end,
  );
  if (insideConfigure) {
    const nestedOptionsRanges = collectNestedTaskKotlinOptionsRanges(
      stripped,
      masked,
      insideConfigure,
    );
    const matchingNested = nestedOptionsRanges.filter(
      (range) => writeIndex >= range.start && writeIndex < range.end,
    );
    if (matchingNested.length > 0) {
      const innermost = matchingNested[matchingNested.length - 1];
      const outerParam = insideConfigure.closureParam;
      if (
        receiver !== null &&
        outerParam !== innermost.closureParam &&
        (receiver === `${outerParam}.kotlinOptions` ||
          receiver === `${outerParam}.compilerOptions`)
      ) {
        return true;
      }
      if (!innermost.allowed) {
        return false;
      }
      if (receiver === null) {
        return true;
      }
      return (
        receiver === innermost.closureParam ||
        isAllowedExplicitReceiver(receiver, JVM_TARGET_ALLOWED_RECEIVERS)
      );
    }
    if (receiver === null) {
      return true;
    }
    const param = insideConfigure.closureParam;
    if (
      receiver === `${param}.kotlinOptions` ||
      receiver === `${param}.compilerOptions` ||
      receiver === 'this.kotlinOptions' ||
      receiver === 'this.compilerOptions' ||
      receiver === 'delegate.kotlinOptions' ||
      receiver === 'delegate.compilerOptions'
    ) {
      return true;
    }
    if (
      receiver !== 'kotlinOptions' &&
      receiver !== 'compilerOptions' &&
      isAllowedExplicitReceiver(receiver, JVM_TARGET_ALLOWED_RECEIVERS)
    ) {
      return true;
    }
    if (receiver === 'kotlinOptions') {
      return !isKotlinJvmTargetImplicitReceiverShadowed(
        masked,
        writeIndex,
        insideConfigure,
        'kotlinOptions',
      );
    }
    if (receiver === 'compilerOptions') {
      return !isKotlinJvmTargetImplicitReceiverShadowed(
        masked,
        writeIndex,
        insideConfigure,
        'compilerOptions',
      );
    }
    return false;
  }
  if (receiver === null) {
    return true;
  }
  if (isAllowedExplicitReceiver(receiver, JVM_TARGET_ALLOWED_RECEIVERS)) {
    return true;
  }
  const optionsRanges = collectKotlinOptionsBlockRanges(stripped, masked);
  const matchingOptions = optionsRanges.filter(
    (range) => writeIndex >= range.start && writeIndex < range.end,
  );
  if (matchingOptions.length > 0) {
    const innermost = matchingOptions[matchingOptions.length - 1];
    if (receiver === innermost.closureParam) {
      return true;
    }
  }
  const enclosingParents = [
    ...collectAndroidBlockRanges(stripped, masked),
    ...collectKotlinBlockRanges(stripped, masked),
  ].filter((range) => writeIndex >= range.start && writeIndex < range.end);
  for (const parent of enclosingParents) {
    if (
      receiver === `${parent.closureParam}.kotlinOptions` ||
      receiver === `${parent.closureParam}.compilerOptions` ||
      receiver === 'this.kotlinOptions' ||
      receiver === 'this.compilerOptions' ||
      receiver === 'delegate.kotlinOptions' ||
      receiver === 'delegate.compilerOptions'
    ) {
      return true;
    }
  }
  return false;
}

export function filterKotlinJvmTargetScopedWrites(stripped, masked, writes) {
  return writes.filter((write) => {
    if (!isWriteInKotlinJvmTargetScope(stripped, masked, write.index)) {
      return false;
    }
    const receiver = explicitReceiverChainBefore(stripped, write.index);
    return isAllowedKotlinJvmTargetExplicitReceiver(stripped, masked, write.index, receiver);
  });
}

/**
 * @param {string} stripped
 * @param {'sourceCompatibility' | 'targetCompatibility'} label
 * @returns {{ index: number, expression: string }[]}
 */
export function collectCompatibilityWrites(stripped, label, masked) {
  /** @type {{ index: number, expression: string }[]} */
  const writes = [];

  writes.push(...collectIdentifierAssignmentWrites(stripped, label, masked));
  writes.push(...collectPropertySetWrites(stripped, label, masked));
  writes.push(...collectPropertyMethodCallWrites(stripped, label, masked));
  if (label === 'sourceCompatibility') {
    writes.push(...collectJavaBeanSetterWrites(stripped, 'setSourceCompatibility', masked));
  } else {
    writes.push(...collectJavaBeanSetterWrites(stripped, 'setTargetCompatibility', masked));
  }

  const scoped = filterCompileOptionsScopedWrites(stripped, masked, writes);
  scoped.sort((left, right) => left.index - right.index);
  return scoped;
}

/**
 * @param {string} stripped
 * @param {'sourceCompatibility' | 'targetCompatibility'} label
 * @returns {string[]}
 */
export function collectCompatibilityAssignments(stripped, label, masked) {
  return collectCompatibilityWrites(stripped, label, masked).map((write) => write.expression);
}

/**
 * @param {string} raw
 * @returns {string | null}
 */
export function parseJvmTargetVersionFromAssignment(raw) {
  const result = validateExactJvmTargetExpression(raw);
  if (result.ok) {
    return result.version;
  }
  if (result.reason === 'other_version' && result.version) {
    return result.version;
  }
  return null;
}

/**
 * @param {string} inner
 * @returns {string[]}
 */
export function jvmTargetVersionsFromSetArgument(inner) {
  const result = validateExactJvmTargetExpression(inner);
  if (result.ok) {
    return [result.version];
  }
  if (result.reason === 'other_version' && result.version) {
    return [result.version];
  }
  return ['invalid'];
}

/**
 * @param {string} stripped
 * @param {'sourceCompatibility' | 'targetCompatibility'} label
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function validateJavaVersionAssignments(stripped, label, masked) {
  const assignments = collectCompatibilityAssignments(stripped, label, masked);

  if (assignments.length === 0) {
    return {
      ok: false,
      message: `${label} must be set to JavaVersion.VERSION_21 (e.g. ${label} JavaVersion.VERSION_21).`,
    };
  }

  const rejected = assignments.filter((value) => !validateExactJavaCompatExpression(value).ok);
  if (rejected.length > 0) {
    const hasUnverified = rejected.some(
      (value) => validateExactJavaCompatExpression(value).reason === 'unverified',
    );
    return {
      ok: false,
      message: hasUnverified
        ? `Every ${label} assignment must be an exact JavaVersion.VERSION_21 literal, not a dynamic or conditional expression.`
        : `Every ${label} assignment must be JavaVersion.VERSION_21; found conflicting values.`,
    };
  }

  return { ok: true };
}

/**
 * @param {string} callBody
 * @returns {{ ok: true, version: '21' } | { ok: false, reason: string, version?: string }}
 */
export function validateJvmToolchainCallArgument(callBody) {
  const expr = normalizeExpression(callBody);
  if (/^21$/.test(expr)) {
    return { ok: true, version: '21' };
  }
  if (/^\d+$/.test(expr)) {
    return { ok: false, reason: 'other_version', version: expr };
  }
  return { ok: false, reason: 'unverified' };
}

/**
 * @param {string} expression
 * @returns {{ ok: true, version: '21' } | { ok: false, reason: string, version?: string }}
 */
export function validateJavaLanguageVersionExpression(expression) {
  const expr = normalizeExpression(expression);
  const embedded = [...expr.matchAll(/JavaLanguageVersion\.of\s*\(\s*(\d+)\s*\)/g)].map(
    (match) => match[1],
  );
  if (embedded.some((version) => version !== '21')) {
    return {
      ok: false,
      reason: 'other_version',
      version: embedded.find((v) => v !== '21'),
    };
  }

  if (JAVA_LANGUAGE_VERSION_EXACT_21_RE.test(expr)) {
    return { ok: true, version: '21' };
  }

  if (embedded.length > 0) {
    return { ok: false, reason: 'unverified' };
  }

  const other = expr.match(JAVA_LANGUAGE_VERSION_EXACT_OTHER_RE);
  if (other) {
    return { ok: false, reason: 'other_version', version: other[1] };
  }
  return { ok: false, reason: 'unverified' };
}

/**
 * @param {string} blockBody
 * @returns {{ index: number, expression: string }[]}
 */
export function collectLanguageVersionWrites(blockBody, masked) {
  const blockMasked = masked ?? maskStringLiterals(blockBody);
  const closureParam = parseKotlinCompileClosureParameter(blockBody, 0);
  const nestedSpoofRanges = collectBlockBodyRanges(blockBody, blockMasked, /\bext\s*\{/g);
  const filterLvWrite = (write) => {
    if (indexInsideRanges(write.index, nestedSpoofRanges)) {
      return false;
    }
    const receiver = explicitReceiverChainBefore(blockBody, write.index);
    if (isAllowedExplicitReceiver(receiver, LANGUAGE_VERSION_ALLOWED_RECEIVERS)) {
      return true;
    }
    return receiver !== null && receiver === closureParam;
  };
  const explicitScoped = [
    ...collectIdentifierAssignmentWrites(blockBody, 'languageVersion', blockMasked),
    ...collectPropertyProviderWrites(blockBody, 'languageVersion', blockMasked),
    ...collectJavaBeanSetterWrites(blockBody, 'setLanguageVersion', blockMasked),
  ].filter(filterLvWrite);
  const conventionScoped = collectPropertyConventionWrites(
    blockBody,
    'languageVersion',
    blockMasked,
  ).filter(filterLvWrite);

  const scoped = selectEffectivePropertyWrites(explicitScoped, conventionScoped);
  scoped.sort((left, right) => left.index - right.index);
  return scoped;
}

/**
 * @param {string} blockBody
 * @returns {{ ok: true, version: '21' } | { ok: false, reason: string, version?: string }}
 */
export function validateJvmToolchainBlockBody(blockBody, masked) {
  const writes = collectLanguageVersionWrites(blockBody, masked);

  if (writes.length === 0) {
    return { ok: false, reason: 'missing_language_version' };
  }

  for (const write of writes) {
    const result = validateJavaLanguageVersionExpression(write.expression);
    if (!result.ok) {
      return result;
    }
  }

  return { ok: true, version: '21' };
}

/**
 * @param {string} stripped
 * @returns {{ index: number, kind: 'call' | 'block', body: string }[]}
 */
export function collectJvmToolchainDeclarations(stripped, masked, maskOptions = { groovySlashyStrings: true }) {
  const scan = masked ?? maskStringLiterals(stripped, maskOptions);
  /** @type {{ index: number, kind: 'call' | 'block', body: string }[]} */
  const declarations = [];

  const seenIndices = new Set();

  for (const match of scan.matchAll(JVM_TOOLCHAIN_BLOCK_MARKER_RE)) {
    const openBraceIndex = match.index + match[0].length - 1;
    const body = extractBalancedBraceContent(stripped, openBraceIndex, scan);
    if (body !== null) {
      seenIndices.add(match.index);
      declarations.push({ index: match.index, kind: 'block', body });
    }
  }

  for (const match of scan.matchAll(JVM_TOOLCHAIN_CALL_MARKER_RE)) {
    if (seenIndices.has(match.index)) {
      continue;
    }
    const openParenIndex = match.index + match[0].length - 1;
    const body = extractBalancedParenContent(stripped, openParenIndex, scan);
    if (body !== null) {
      seenIndices.add(match.index);
      declarations.push({ index: match.index, kind: 'call', body });
    }
  }

  for (const match of scan.matchAll(JVM_TOOLCHAIN_BARE_CALL_MARKER_RE)) {
    if (seenIndices.has(match.index)) {
      continue;
    }
    const argStart = match.index + match[0].length;
    const rhs = extractAssignmentRhs(stripped, argStart, scan);
    if (rhs) {
      seenIndices.add(match.index);
      declarations.push({ index: match.index, kind: 'call', body: rhs });
    }
  }

  declarations.push(...collectAllJavaToolchainDeclarations(stripped, scan, maskOptions));

  const scoped = declarations.filter((declaration) =>
    isJvmToolchainInKotlinScope(stripped, scan, declaration.index, maskOptions),
  );

  const tagged = scoped.map((decl) => {
    if (decl.kind !== 'block') {
      return decl;
    }
    const blockMasked = maskStringLiterals(decl.body, maskOptions);
    const writes = collectLanguageVersionWrites(decl.body, blockMasked);
    if (writes.length === 0) {
      return { ...decl, missingLanguageVersion: true };
    }
    if (writes.every((write) => write.isConvention === true)) {
      return { ...decl, isConvention: true };
    }
    return decl;
  });
  const withLanguageVersion = tagged.filter((decl) => !decl.missingLanguageVersion);
  const candidateDecls = withLanguageVersion.length > 0 ? withLanguageVersion : tagged;
  const explicitScoped = candidateDecls.filter((decl) => !decl.isConvention);
  let effective = explicitScoped.length > 0 ? explicitScoped : candidateDecls;
  effective.sort((left, right) => left.index - right.index);
  if (
    explicitScoped.length === 0 &&
    effective.length > 1 &&
    effective.every((decl) => decl.isConvention)
  ) {
    effective = [effective.at(-1)];
  }
  return effective;
}

/**
 * @param {{ kind: 'call' | 'block', body: string }} declaration
 * @returns {{ ok: true, version: '21' } | { ok: false, reason: string, version?: string }}
 */
export function evaluateJvmToolchainDeclaration(declaration, masked) {
  if (declaration.kind === 'call') {
    return validateJvmToolchainCallArgument(declaration.body);
  }
  if (declaration.kind === 'chain') {
    return validateJavaLanguageVersionExpression(declaration.body);
  }
  return validateJvmToolchainBlockBody(declaration.body, masked);
}

/**
 * @param {string} stripped
 * @returns {{ index: number, kind: 'call' | 'block', body: string, result: ReturnType<typeof evaluateJvmToolchainDeclaration> }[]}
 */
export function collectJvmToolchainEvaluations(stripped, masked, maskOptions) {
  const scan = masked ?? maskStringLiterals(stripped, maskOptions);
  return collectJvmToolchainDeclarations(stripped, scan, maskOptions).map((declaration) => ({
    ...declaration,
    result: evaluateJvmToolchainDeclaration(
      declaration,
      declaration.kind === 'block'
        ? maskStringLiterals(declaration.body, maskOptions)
        : undefined,
    ),
  }));
}

/**
 * @param {string} stripped
 * @returns {string[]}
 */
export function collectJvmToolchainVersions(stripped, masked, maskOptions) {
  return collectJvmToolchainEvaluations(stripped, masked, maskOptions)
    .filter((entry) => entry.result.ok)
    .map((entry) => entry.result.version);
}

/**
 * @param {string} stripped
 * @returns {boolean}
 */
export function hasValidJvmToolchain21(stripped, masked, maskOptions) {
  const evaluations = collectJvmToolchainEvaluations(stripped, masked, maskOptions);
  if (evaluations.length === 0) {
    return false;
  }
  if (evaluations.some((entry) => !entry.result.ok)) {
    return false;
  }
  return evaluations.at(-1)?.result.ok === true && evaluations.at(-1)?.result.version === '21';
}

/**
 * @param {string} stripped
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function validateJvmToolchainCalls(stripped, masked, maskOptions) {
  const evaluations = collectJvmToolchainEvaluations(stripped, masked, maskOptions);
  if (evaluations.length === 0) {
    return { ok: true };
  }

  const failed = evaluations.find((entry) => !entry.result.ok);
  if (failed) {
    const message =
      failed.result.reason === 'unverified' || failed.result.reason === 'missing_language_version'
        ? 'Every jvmToolchain or java toolchain declaration must target Java 21 with an exact literal (jvmToolchain(21), java { toolchain { languageVersion ... } }, java.toolchain.languageVersion, or JavaLanguageVersion.of(21)).'
        : 'Every jvmToolchain or java toolchain declaration must use Java 21; found a conflicting override.';
    return { ok: false, message };
  }

  const last = evaluations.at(-1);
  if (!last?.result.ok || last.result.version !== '21') {
    return {
      ok: false,
      message:
        'The last jvmToolchain or java toolchain declaration must target Java 21.',
    };
  }

  return { ok: true };
}

/**
 * @param {string} stripped
 * @returns {{ index: number, expression: string }[]}
 */
export function collectJvmTargetWrites(stripped, masked) {
  /** @type {{ index: number, expression: string }[]} */
  const writes = [];

  writes.push(...collectIdentifierAssignmentWrites(stripped, 'jvmTarget', masked));
  writes.push(...collectPropertyProviderWrites(stripped, 'jvmTarget', masked));
  writes.push(...collectPropertyMethodCallWrites(stripped, 'jvmTarget', masked));
  writes.push(...collectJavaBeanSetterWrites(stripped, 'setJvmTarget', masked));

  const explicitScoped = filterKotlinJvmTargetScopedWrites(stripped, masked, writes);
  const conventionScoped = filterKotlinJvmTargetScopedWrites(
    stripped,
    masked,
    collectPropertyConventionWrites(stripped, 'jvmTarget', masked),
  );
  const blockRanges = collectKotlinConfigBlockRanges(stripped, masked);
  const scopeKeyForWrite = (write) => {
    const rawReceiver = explicitReceiverChainBefore(stripped, write.index) ?? '';
    const normReceiver = rawReceiver
      .replace(/^project\./, '')
      .replace(/^(?:this|it|delegate)\.?/, '');

    const enclosing = blockRanges
      .filter((range) => write.index >= range.start && write.index < range.end)
      .sort((a, b) => (b.end - b.start) - (a.end - a.start));

    const headerScan = masked ?? maskStringLiterals(stripped);
    const blockHeaderBefore = (rangeStart) => {
      const minPos = Math.max(0, rangeStart - 300);
      let parenDepth = 0;
      let bracketDepth = 0;
      let headerStart = minPos;
      for (let pos = rangeStart - 2; pos >= minPos; pos -= 1) {
        const ch = headerScan[pos];
        if (ch === ')') {
          parenDepth += 1;
        } else if (ch === '(') {
          parenDepth = Math.max(0, parenDepth - 1);
        } else if (ch === ']') {
          bracketDepth += 1;
        } else if (ch === '[') {
          bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (parenDepth === 0 && bracketDepth === 0 && (ch === '}' || ch === ';' || ch === '{')) {
          headerStart = pos + 1;
          break;
        }
      }
      return stripped.slice(headerStart, rangeStart);
    };

    const extractNamedTaskFromText = (text) => {
      const typeMatch = text.match(/\b(Kotlin(?:Jvm)?Compile)\b/);
      const taskType = typeMatch ? typeMatch[1] : null;
      const methodMatches = [
        ...text.matchAll(
          /(?:\btasks|\bgetTasks\s*\(\s*\))\s*\??\.\s*(?:named|register|create|getByName|findByName|maybeCreate|replace|getByPath|findByPath)\s*(?:<[^>]*>)?\s*\(\s*(['"])([^'"]+)\1/g,
        ),
      ];
      if (methodMatches.length > 0) {
        return { taskName: methodMatches.at(-1)[2], taskType };
      }
      const indexMatches = [
        ...text.matchAll(/(?:\btasks|\bgetTasks\s*\(\s*\))\s*\[\s*(['"])([^'"]+)\1\s*\]/g),
      ];
      if (indexMatches.length > 0) {
        return { taskName: indexMatches.at(-1)[2], taskType };
      }
      return null;
    };

    if (normReceiver === 'kotlinTask.compilerOptions' || normReceiver === 'kotlinTask.kotlinOptions') {
      const directHeader = blockHeaderBefore(write.index);
      const directNamedTask = extractNamedTaskFromText(directHeader);
      if (directNamedTask) {
        return { key: `task:named:${directNamedTask.taskName}`, taskType: directNamedTask.taskType };
      }
    }
    if (normReceiver === 'android.kotlinOptions') {
      return { key: 'ext:android.kotlinOptions', taskType: null };
    }
    if (normReceiver === 'kotlin.compilerOptions') {
      return { key: 'ext:kotlin.compilerOptions', taskType: null };
    }

    for (const range of enclosing) {
      if (range.taskScopeKey) {
        return { key: range.taskScopeKey, taskType: range.taskType ?? null };
      }
      const header = blockHeaderBefore(range.start);
      const headerTypeMatch = header.match(/\b(Kotlin(?:Jvm)?Compile)\b/);
      const headerTaskType = headerTypeMatch ? headerTypeMatch[1] : null;
      const namedTask = extractNamedTaskFromText(header);
      if (namedTask) {
        return { key: `task:named:${namedTask.taskName}`, taskType: namedTask.taskType };
      }
      if (/\btasks\s*\??\.\s*withType\b/.test(header) && !/\.\s*matching\b/.test(header)) {
        if (headerTaskType) {
          return { key: `task:withType:${headerTaskType}`, taskType: headerTaskType };
        }
      }
      if (/\btasks\s*\??\.\s*(?:withType|matching|configureEach|all)\b/.test(header)) {
        return { key: `task:block:${range.start}:${range.end}`, taskType: headerTaskType };
      }
    }

    const matchesClosureOptions = (optionsProp) =>
      enclosing.some(
        (r) =>
          typeof r.closureParam === 'string' &&
          r.closureParam.length > 0 &&
          normReceiver === `${r.closureParam}.${optionsProp}`,
      );

    if (
      normReceiver === 'android.kotlinOptions' ||
      normReceiver === 'kotlinOptions' ||
      matchesClosureOptions('kotlinOptions') ||
      enclosing.some((r) => /\bkotlinOptions(?:\s*\(\s*\)|\s*\()?\s*\{\s*$/.test(stripped.slice(Math.max(0, r.start - 40), r.start)))
    ) {
      return { key: 'ext:android.kotlinOptions', taskType: null };
    }
    if (
      normReceiver === 'kotlin.compilerOptions' ||
      normReceiver === 'compilerOptions' ||
      matchesClosureOptions('compilerOptions') ||
      enclosing.some((r) => /\bcompilerOptions(?:\s*\(\s*\)|\s*\()?\s*\{\s*$/.test(stripped.slice(Math.max(0, r.start - 40), r.start)))
    ) {
      return { key: 'ext:kotlin.compilerOptions', taskType: null };
    }
    return {
      key: enclosing.length > 0
        ? `block:${enclosing.at(-1).start}:${enclosing.at(-1).end}`
        : `receiver:${normReceiver}`,
      taskType: null,
    };
  };
  const explicitScopeKeys = new Set(explicitScoped.map((write) => scopeKeyForWrite(write).key));
  const isCoveredByExplicitWithType = (taskType) =>
    Boolean(taskType) && explicitScopeKeys.has(`task:withType:${taskType}`);
  const latestConventionByScope = new Map();
  for (const write of conventionScoped) {
    const info = scopeKeyForWrite(write);
    if (explicitScopeKeys.has(info.key) || isCoveredByExplicitWithType(info.taskType)) {
      continue;
    }
    const prev = latestConventionByScope.get(info.key);
    if (!prev || write.index >= prev.index) {
      latestConventionByScope.set(info.key, write);
    }
  }
  const effectiveConventions = [...latestConventionByScope.values()];
  const scoped = [...explicitScoped, ...effectiveConventions];
  scoped.sort((left, right) => left.index - right.index);
  return scoped;
}

/**
 * @param {string} stripped
 * @returns {string[]}
 */
export function collectExplicitJvmTargetVersions(stripped, masked) {
  return collectJvmTargetWrites(stripped, masked).map((write) => {
    const version = parseJvmTargetVersionFromAssignment(write.expression);
    return version ?? 'invalid';
  });
}

/**
 * @param {string} stripped
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
/**
 * @param {string | undefined} gradlePath
 * @returns {string}
 */
function gradleFileMessageLabel(gradlePath) {
  if (gradlePath !== undefined && gradlePath.trim() !== '') {
    return gradlePath.trim();
  }
  return 'the Gradle build file';
}

export function validateKotlinJvmTarget(stripped, masked, maskOptions, gradlePath) {
  const explicit = collectExplicitJvmTargetVersions(stripped, masked);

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

  if (hasValidJvmToolchain21(stripped, masked, maskOptions)) {
    return { ok: true };
  }

  return {
    ok: false,
    message:
      `Kotlin is used in ${gradleFileMessageLabel(gradlePath)}; set jvmTarget to 21 (e.g. jvmTarget = "21", JvmTarget.JVM_21, jvmToolchain(21), or java { toolchain { languageVersion ... } }).`,
  };
}

/**
 * @param {string} content
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function validateGradleContent(content, options = {}) {
  const gradlePath = options.gradlePath;
  const stripped = stripComments(content, {
    nestedBlockComments: options.kotlinDsl === true,
    groovySlashyStrings: options.kotlinDsl !== true,
  });
  const maskOptions = { groovySlashyStrings: options.kotlinDsl !== true };
  const masked = maskStringLiterals(stripped, maskOptions);

  if (!/\b(?:compileOptions\b|getCompileOptions\s*\(\s*\))/.test(masked)) {
    return {
      ok: false,
      message: `${gradleFileMessageLabel(gradlePath)} must define compileOptions with Java 21 sourceCompatibility and targetCompatibility.`,
    };
  }

  const sourceResult = validateJavaVersionAssignments(stripped, 'sourceCompatibility', masked);
  if (!sourceResult.ok) {
    return sourceResult;
  }

  const targetResult = validateJavaVersionAssignments(stripped, 'targetCompatibility', masked);
  if (!targetResult.ok) {
    return targetResult;
  }

  const toolchainResult = validateJvmToolchainCalls(stripped, masked, maskOptions);
  if (!toolchainResult.ok) {
    return toolchainResult;
  }

  if (usesKotlin(stripped, masked)) {
    const kotlinResult = validateKotlinJvmTarget(stripped, masked, maskOptions, gradlePath);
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
  return validateGradleContent(content, {
    kotlinDsl: isKotlinDslGradlePath(gradlePath),
    gradlePath,
  });
}

function main() {
  const envPath = process.env.GRADLE_PATH;
  const gradlePath =
    envPath !== undefined && envPath.trim() !== '' ? envPath.trim() : 'android/build.gradle';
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