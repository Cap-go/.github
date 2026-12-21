import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import {
  checkGradleFile,
  collectCompatibilityWrites,
  collectIdentifierAssignmentWrites,
  collectKotlinCompileTaskConfigureRanges,
  isAllowedKotlinJvmTargetExplicitReceiver,
  maskStringLiterals,
  stripComments,
  validateGradleContent,
} from './check.mjs';

const JAVA_21_COMPILE = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;

describe('multiline assignment rhs extraction', () => {
  const compileBlock = (body) => `
android {
  compileOptions {
${body}
  }
}
`;

  it('fails sourceCompatibility with multiline .let override to VERSION_17', () => {
    const content = compileBlock(`    sourceCompatibility = JavaVersion.VERSION_21
      .let { JavaVersion.VERSION_17 }
    targetCompatibility = JavaVersion.VERSION_21`);
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('passes multiline languageVersion JavaLanguageVersion.of with 21 on next line', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain {
    languageVersion = JavaLanguageVersion.of(
      21
    )
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = '21'
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails multiline jvmTarget .let override to JVM_17', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = JvmTarget.JVM_21
      .let { JvmTarget.JVM_17 }
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('fails multiline sourceCompatibility Elvis override to VERSION_17', () => {
    const content = compileBlock(`    sourceCompatibility = JavaVersion.VERSION_21
      ?: JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_21`);
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('passes multiline sourceCompatibility equals on next line', () => {
    const content = compileBlock(`    sourceCompatibility =
      JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21`);
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('keeps consecutive assignment lines separate', () => {
    const stripped = `sourceCompatibility = JavaVersion.VERSION_21
targetCompatibility = JavaVersion.VERSION_21`;
    const sourceWrites = collectIdentifierAssignmentWrites(stripped, 'sourceCompatibility');
    const targetWrites = collectIdentifierAssignmentWrites(stripped, 'targetCompatibility');
    assert.equal(sourceWrites.length, 1);
    assert.equal(targetWrites.length, 1);
    assert.equal(sourceWrites[0].expression, 'JavaVersion.VERSION_21');
    assert.equal(targetWrites[0].expression, 'JavaVersion.VERSION_21');
  });
});

describe('Kotlin scoped jvmTarget and jvmToolchain writes', () => {
  const java21KotlinPlugin = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;

  it('fails when jvmTarget is only in ext extra properties', () => {
    const content = `
${java21KotlinPlugin}
ext {
  jvmTarget = '21'
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('fails when languageVersion and jvmToolchain are only in ext', () => {
    const content = `
${java21KotlinPlugin}
ext {
  languageVersion = JavaLanguageVersion.of(21)
  jvmToolchain {
    languageVersion = JavaLanguageVersion.of(21)
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });
});

describe('CodeRabbit review 6437822400 regressions', () => {
  it('passes Java-only module when Kotlin plugin uses apply false', () => {
    const content = `
plugins {
  id("org.jetbrains.kotlin.android") version "2.0.0" apply false
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`;
    assert.equal(validateGradleContent(content, { kotlinDsl: true }).ok, true);
  });

  it('fails Kotlin DSL sourceCompatibility .let after blank line from stripped comment', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    // Select another version.
      .let { JavaVersion.VERSION_17 }
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`;
    assert.equal(validateGradleContent(content, { kotlinDsl: true }).ok, false);
  });

  it('passes Kotlin DSL with postfix not-slashy division before compileOptions', () => {
    const content = `
val half = size!! / 2
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
plugins {
  id("org.jetbrains.kotlin.android")
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile::class.java).configureEach {
  compilerOptions {
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
  }
}
`;
    assert.equal(validateGradleContent(content, { kotlinDsl: true }).ok, true);
  });

  it('fails unrelated metadata.sourceCompatibility inside compileOptions', () => {
    const content = `
android {
  compileOptions {
    def metadata = [:]
    metadata.sourceCompatibility = JavaVersion.VERSION_21
    metadata.targetCompatibility = JavaVersion.VERSION_21
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('fails unrelated metadata.jvmTarget inside kotlinOptions', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    def metadata = [:]
    metadata.jvmTarget = '21'
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('fails unrelated metadata.languageVersion inside jvmToolchain block', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain {
    def metadata = [:]
    metadata.languageVersion = JavaLanguageVersion.of(21)
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = '21'
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });
});

describe('Kotlin nested block comments in stripComments', () => {
  const nestedCommentFakeConfig = `
android {
  compileOptions {
  }
}
/*
outer
/* Java version */
compileOptions {
  sourceCompatibility = JavaVersion.VERSION_21
  targetCompatibility = JavaVersion.VERSION_21
}
still outer
*/
`;

  it('fails Kotlin DSL when Java 21 config is inside nested outer block comment', () => {
    assert.equal(
      validateGradleContent(nestedCommentFakeConfig, { kotlinDsl: true }).ok,
      false,
    );
  });

  it('fails Groovy when fake config is exposed after first block comment terminator', () => {
    const groovyContent = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
    /* outer
    /* inner */
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
    tail */
  }
}
`;
    const result = validateGradleContent(groovyContent, { kotlinDsl: false });
    assert.equal(result.ok, false);
  });
});

describe('slashy string braces in configuration blocks', () => {
  it('fails when slashy closing brace precedes Java 17 overrides in compileOptions', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
    def closingBrace = /}/
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('passes when slashy closing brace precedes Java 21 declarations in compileOptions', () => {
    const content = `
android {
  compileOptions {
    def closingBrace = /}/
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails when dollar-slashy closing brace precedes Java 17 overrides in compileOptions', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
    def closingBrace = $/}/$
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('passes when dollar-slashy closing brace precedes Java 21 declarations in compileOptions', () => {
    const content = `
android {
  compileOptions {
    def closingBrace = $/}/$
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });
});

describe('division versus slashy string delimiters', () => {
  const java21Android = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;

  for (const prefix of [
    'def half = 10 / 2\n',
    'def ratio = foo / bar\n',
    'def avg = (a + b) / 2\n',
  ]) {
    it(`passes Java 21 build after spaced division: ${prefix.trim()}`, () => {
      assert.equal(validateGradleContent(`${prefix}${java21Android}`).ok, true);
    });
  }

  it('still masks fake compileOptions inside slashy string after equals', () => {
    const content = `
android {
  compileOptions {
  }
}
def doc = /compileOptions { sourceCompatibility JavaVersion.VERSION_21 }/
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('still masks slashy string after return keyword', () => {
    const content = `
android {
  compileOptions {
  }
}
def check() {
  return /compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }/
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('still masks slashy string after opening parenthesis', () => {
    const content = `
android {
  compileOptions {
  }
}
println(/jvmTarget = '21' compileOptions sourceCompatibility JavaVersion.VERSION_21/)
`;
    assert.equal(validateGradleContent(content).ok, false);
  });
});

describe('CodeRabbit lexical and scope regressions', () => {
  it('ignores compileOptions text inside Groovy slashy and dollar-slashy strings', () => {
    const content = `
android {
  compileOptions {
  }
}
def doc = /compileOptions {
  sourceCompatibility JavaVersion.VERSION_21
  targetCompatibility JavaVersion.VERSION_21
}/
def other = $/
jvmTarget = '21'
/$
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('detects id with multiline parenthesized kotlin-android plugin string', () => {
    const content = `
plugins {
  id(
    "org.jetbrains.kotlin.android"
  )
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('fails when def locals shadow compileOptions without real assignments', () => {
    const content = `
android {
  compileOptions {
    def sourceCompatibility = JavaVersion.VERSION_21
    def targetCompatibility = JavaVersion.VERSION_21
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('preserves triple-quoted strings containing quotes and line comments', () => {
    const content = `
"""
Use " here and // not a comment
sourceCompatibility JavaVersion.VERSION_17
"""
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('preserves block comment boundaries for VERSION token and splits embedded word digits', () => {
    const passContent = `
android {
  compileOptions {
    sourceCompatibility/*x*/JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;
    assert.equal(validateGradleContent(passContent).ok, true);

    const dottedPass = `
android {
  compileOptions {
    sourceCompatibility JavaVersion./*x*/VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;
    assert.equal(validateGradleContent(dottedPass).ok, true);

    const failContent = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_/*x*/21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;
    assert.equal(validateGradleContent(failContent).ok, false);
  });
});

describe('multiline dotted qualified receivers', () => {
  const java21CompileBlock = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`;

  it('fails android.compileOptions newline then sourceCompatibility VERSION_17', () => {
    const content = `${java21CompileBlock}
android.compileOptions.
sourceCompatibility = JavaVersion.VERSION_17
android.compileOptions.targetCompatibility = JavaVersion.VERSION_21
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('fails android.compileOptions newline dot sourceCompatibility VERSION_17', () => {
    const content = `${java21CompileBlock}
android.compileOptions
.sourceCompatibility = JavaVersion.VERSION_17
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('passes multiline qualified android.compileOptions sourceCompatibility VERSION_21', () => {
    const content = `
android {
  compileOptions {
  }
}
android.compileOptions.
sourceCompatibility = JavaVersion.VERSION_21
android.compileOptions.
targetCompatibility = JavaVersion.VERSION_21
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails jvmToolchain 21 with multiline kotlinOptions jvmTarget 17 dot break', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
kotlinOptions.
jvmTarget = "17"
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('fails jvmToolchain 21 with multiline kotlinOptions newline dot jvmTarget 17', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
kotlinOptions
.jvmTarget = "17"
`;
    assert.equal(validateGradleContent(content).ok, false);
  });
});

describe('compileOptions scoped compatibility writes', () => {
  it('fails when Java 21 compat is only in ext extra properties', () => {
    const content = `
ext {
  sourceCompatibility = JavaVersion.VERSION_21
  targetCompatibility = JavaVersion.VERSION_21
}
android {
  compileOptions {
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('passes android compileOptions block assignments', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('passes qualified android.compileOptions dotted assignments', () => {
    const content = `
android {
  compileOptions {
  }
}
android.compileOptions.sourceCompatibility = JavaVersion.VERSION_21
android.compileOptions.targetCompatibility = JavaVersion.VERSION_21
`;
    assert.equal(validateGradleContent(content).ok, true);
  });
});

describe('comparison operators are not assignment writes', () => {
  it('passes with assert android.compileOptions.sourceCompatibility == VERSION_21', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
assert android.compileOptions.sourceCompatibility == JavaVersion.VERSION_21
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('passes with if sourceCompatibility != VERSION_17', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
if (sourceCompatibility != JavaVersion.VERSION_17) {
  println 'ok'
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('passes println compileOptions property read with trailing line comment', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
println android.compileOptions.sourceCompatibility // print current value
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('passes compileOptions property read with trailing spaces before newline', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
tasks.register('debugCompat') {
  doLast {
    println android.compileOptions.sourceCompatibility
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('passes with assert jvmTarget == "21" alongside kotlin Java 21 config', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = '21'
  }
}
assert jvmTarget == "21"
`;
    assert.equal(validateGradleContent(content).ok, true);
  });
});

describe('string literals do not masquerade as configuration writes', () => {
  it('passes compliant Java 21 and Kotlin build after emoji println and comment', () => {
    const content = `
println '🚀 Building Android'
// ship 🛠️✨
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = '21'
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('passes compliant Java 21 build with println mentioning sourceCompatibility', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
println 'sourceCompatibility must be Java 21'
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('passes compliant Kotlin build with println mentioning jvmTarget', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = "21"
  }
}
println "jvmTarget should be 21"
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails when compileOptions only appears inside an unused triple-quoted string', () => {
    const content = `
android {
}
"""compileOptions { sourceCompatibility JavaVersion.VERSION_21
 targetCompatibility JavaVersion.VERSION_21 }"""
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('fails Kotlin when jvmTarget assignment only appears inside a triple-quoted string', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
'''jvmTarget = "21"'''
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('passes real quoted jvmTarget string literals', () => {
    for (const jvm of [`jvmTarget = "21"`, `jvmTarget = '21'`]) {
      const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    ${jvm}
  }
}
`;
      assert.equal(validateGradleContent(content).ok, true, jvm);
    }
  });
});

describe('validateGradleContent', () => {
  it('passes valid Java-only build.gradle with JavaVersion.VERSION_21', () => {
    const result = validateGradleContent(JAVA_21_COMPILE);
    assert.equal(result.ok, true);
  });

  it('passes with Groovy assignment syntax', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('passes multiline assignments after equals', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility =
      JavaVersion.VERSION_21
    targetCompatibility =
      JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget =
      '21'
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('passes with aligned multi-space assignments', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility   = JavaVersion.VERSION_21
    targetCompatibility   = JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget   = '21'
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails when compileOptions is missing', () => {
    const content = `
android {
  defaultConfig {
    minSdkVersion 23
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /compileOptions/);
  });

  it('fails when JavaVersion.VERSION_17 is used', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_17
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /sourceCompatibility/);
  });

  it('fails when parenthesized compileOptions calls override Java 21', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
    sourceCompatibility(JavaVersion.VERSION_17)
    targetCompatibility(JavaVersion.VERSION_17)
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /sourceCompatibility|targetCompatibility/);
  });

  it('passes parenthesized compileOptions Java 21 calls', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility(JavaVersion.VERSION_21)
    targetCompatibility(JavaVersion.VERSION_21)
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails when JavaBean setters override Java 21 compat assignments', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
    setSourceCompatibility(JavaVersion.VERSION_17)
    setTargetCompatibility(JavaVersion.VERSION_17)
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('passes setSourceCompatibility and setTargetCompatibility Java 21', () => {
    const content = `
android {
  compileOptions {
    setSourceCompatibility(JavaVersion.VERSION_21)
    setTargetCompatibility(JavaVersion.VERSION_21)
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails setJvmTarget 17 after valid jvmTarget assignment', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = '21'
    setJvmTarget('17')
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('passes setJvmTarget 21 for Kotlin build', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    setJvmTarget('21')
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails jvmToolchain setLanguageVersion of 17', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain {
    setLanguageVersion(JavaLanguageVersion.of(17))
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = '21'
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('fails when jvmTarget method call overrides assignment to 21', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = '21'
    jvmTarget('17')
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget/i);
  });

  it('fails when a later sourceCompatibility assignment is not VERSION_21', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    sourceCompatibility JavaVersion.VERSION_17
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /sourceCompatibility/);
  });

  it('fails when string compatibility overrides follow JavaVersion.VERSION_21', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
    sourceCompatibility = '17'
    targetCompatibility = '17'
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /sourceCompatibility|targetCompatibility/);
  });

  it('fails on sourceCompatibility 17 without equals', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility 17
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /sourceCompatibility/);
  });

  const kotlinToolchainBase = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;

  it('fails when jvmToolchain(21) is overridden by block JavaLanguageVersion 17', () => {
    const content = `${kotlinToolchainBase}
kotlin {
  jvmToolchain(21)
  jvmToolchain {
    languageVersion = JavaLanguageVersion.of(17)
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
    assert.match(validateGradleContent(content).message, /jvmToolchain/);
  });

  it('fails when languageVersion assignment overrides earlier set to 21', () => {
    const content = `${kotlinToolchainBase}
kotlin {
  jvmToolchain {
    languageVersion.set(JavaLanguageVersion.of(21))
    languageVersion = JavaLanguageVersion.of(17)
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmToolchain|Java 21/i);
  });

  it('passes languageVersion.set with spaced JavaLanguageVersion.of( 21 )', () => {
    const content = `${kotlinToolchainBase}
kotlin {
  jvmToolchain {
    languageVersion.set(JavaLanguageVersion.of( 21 ))
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = '21'
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails when only an unused JvmTarget import is present', () => {
    const content = `
import org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21

plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('passes jvmToolchain block with languageVersion.set JavaLanguageVersion.of(21)', () => {
    const content = `${kotlinToolchainBase}
kotlin {
  jvmToolchain {
    languageVersion.set(JavaLanguageVersion.of(21))
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = '21'
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails on non-literal jvmToolchain argument', () => {
    const content = `${kotlinToolchainBase}
kotlin {
  jvmToolchain(javaVersion)
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmToolchain/);
  });

  it('fails on jvmToolchain(17) for Kotlin projects', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(17)
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmToolchain/);
  });

  it('fails when compatibility lines exist only in comments', () => {
    const content = `
android {
  compileOptions {
    // sourceCompatibility JavaVersion.VERSION_21
    /* targetCompatibility JavaVersion.VERSION_21 */
    sourceCompatibility JavaVersion.VERSION_17
    targetCompatibility JavaVersion.VERSION_17
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
  });

  const kotlinVersionCatalogBase = `
plugins {
  alias(libs.plugins.kotlin.android)
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;

  it('fails compatibility Elvis fallback expressions', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility = project.findProperty('javaVersion') ?: JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /exact|dynamic|conditional|unverified/i);
  });

  it('fails conditional jvmTarget expressions', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = if (useJava21) JvmTarget.JVM_21 else JvmTarget.JVM_17
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|explicit/i);
  });

  it('passes exact compatibility and jvmTarget literal forms', () => {
    const cases = [
      { compat: 'JavaVersion.VERSION_21', jvm: "jvmTarget = '21'" },
      { compat: 'JavaVersion.VERSION_21', jvm: 'jvmTarget = "21"' },
      { compat: 'JavaVersion.VERSION_21', jvm: 'jvmTarget = JvmTarget.JVM_21' },
      {
        compat: 'JavaVersion.VERSION_21',
        jvm: 'jvmTarget = JavaVersion.VERSION_21.toString()',
      },
    ];

    for (const { compat, jvm } of cases) {
      const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility ${compat}
    targetCompatibility ${compat}
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    ${jvm}
  }
}
`;
      assert.equal(validateGradleContent(content).ok, true, jvm);
    }
  });

  it('fails version catalog kotlin alias without jvmTarget 21', () => {
    const result = validateGradleContent(kotlinVersionCatalogBase);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('passes version catalog kotlin alias with jvmTarget 21', () => {
    const content = `${kotlinVersionCatalogBase}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = '21'
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  const java21CompileKts = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`;

  it('fails apply(plugin = org.jetbrains.kotlin.android) without jvmTarget', () => {
    const content = `
apply(plugin = "org.jetbrains.kotlin.android")
${java21CompileKts}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('passes apply(plugin = org.jetbrains.kotlin.android) with jvmTarget.set JVM_21', () => {
    const content = `
apply(plugin = "org.jetbrains.kotlin.android")
${java21CompileKts}
kotlin {
  compilerOptions {
    jvmTarget.set(JvmTarget.JVM_21)
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails apply(plugin: kotlin-android) without jvmTarget', () => {
    const content = `
apply(plugin: 'kotlin-android')
${java21CompileKts}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('fails Kotlin plugin with jvmTarget 17', () => {
    const content = `
plugins {
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  compilerOptions {
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  const kotlinJvmBase = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
`;

  it('fails when jvmToolchain(21) is paired with jvmTarget 17', () => {
    const content = `${kotlinJvmBase}
    jvmTarget = '17'
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('fails when jvmToolchain(21) is paired with provider jvmTarget.set JVM_17', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
kotlin {
  compilerOptions {
    jvmTarget.set(provider { org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17 })
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('fails when jvmToolchain(21) is paired with jvmTarget.set(JvmTarget.JVM_17)', () => {
    const content = `${kotlinJvmBase}
    jvmTarget.set(JvmTarget.JVM_17)
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('fails when jvmToolchain(21) is paired with multiline jvmTarget .set JVM_17', () => {
    const content = `${kotlinJvmBase}
    jvmTarget
      .set(JvmTarget.JVM_17)
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('passes when jvmTarget uses spaced .set JVM_21', () => {
    const content = `${kotlinJvmBase}
    jvmTarget .set(JvmTarget.JVM_21)
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('passes jvmToolchain block with multiline languageVersion .set of 21', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain {
    languageVersion
      .set(JavaLanguageVersion.of(21))
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = '21'
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails jvmToolchain block with multiline languageVersion .set of 17', () => {
    const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain {
    languageVersion
      .set(JavaLanguageVersion.of(17))
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    jvmTarget = '21'
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('passes when jvmToolchain(21) and jvmTarget 21 are both set', () => {
    const content = `${kotlinJvmBase}
    jvmTarget = '21'
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  for (const snippet of [
    "jvmTarget = '21'",
    'jvmTarget = "21"',
    'jvmTarget.set(JvmTarget.JVM_21)',
    'jvmTarget = JvmTarget.JVM_21',
    'jvmToolchain(21)',
  ]) {
    it(`passes Kotlin with ${snippet}`, () => {
      const content = `
plugins {
  id 'kotlin-android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions {
    ${snippet}
  }
}
`;
      const result = validateGradleContent(content);
      assert.equal(result.ok, true, result.ok === false ? result.message : '');
    });
  }
  it('rejects Groovy delegate-qualified compileOptions override back to Java 17', () => {
    const result = validateGradleContent(`
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
    delegate.sourceCompatibility = JavaVersion.VERSION_17
    delegate.targetCompatibility = JavaVersion.VERSION_17
  }
}
`);
    assert.equal(result.ok, false);
  });

  it('accepts Groovy delegate-qualified Java 21 compileOptions assignments', () => {
    const result = validateGradleContent(`
android {
  compileOptions {
    delegate.sourceCompatibility = JavaVersion.VERSION_21
    delegate.targetCompatibility = JavaVersion.VERSION_21
  }
}
`);
    assert.equal(result.ok, true);
  });

  it('handles Groovy delegate-qualified kotlinOptions jvmTarget writes', () => {
    const bad = validateGradleContent(`
apply plugin: "kotlin-android"
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
  kotlinOptions {
    jvmTarget = "21"
    delegate.jvmTarget = "17"
  }
}
`);
    assert.equal(bad.ok, false);

    const good = validateGradleContent(`
apply plugin: "kotlin-android"
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
  kotlinOptions {
    delegate.jvmTarget = "21"
  }
}
`);
    assert.equal(good.ok, true);
  });

  it('rejects Groovy delegate-qualified jvmToolchain languageVersion below 21', () => {
    const result = validateGradleContent(`
apply plugin: "kotlin-android"
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain {
    languageVersion = JavaLanguageVersion.of(21)
    delegate.languageVersion = JavaLanguageVersion.of(17)
  }
}
`);
    assert.equal(result.ok, false);
  });

});

describe('review thread regressions b6e7f03', () => {
  it('accepts project.android.compileOptions Java 21 assignments', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
project.android.compileOptions.sourceCompatibility = JavaVersion.VERSION_21
project.android.compileOptions.targetCompatibility = JavaVersion.VERSION_21
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails compileOptions only declared inside ext block', () => {
    const content = `
ext {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
android {
  compileOptions {
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('reports gradle path in Kotlin jvmTarget error message', () => {
    const result = validateGradleContent(
      `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
plugins { id 'kotlin-android' }
`,
      { gradlePath: 'plugin/android/build.gradle.kts', kotlinDsl: true },
    );
    assert.equal(result.ok, false);
    assert.match(result.message, /plugin\/android\/build\.gradle\.kts/);
  });

  it('ignores languageVersion inside nested ext within jvmToolchain block', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain {
    ext {
      languageVersion = JavaLanguageVersion.of(21)
    }
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions { jvmTarget = '21' }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('treats semicolon-separated apply false as not applying first kotlin id', () => {
    const content = `
plugins {
  id 'org.jetbrains.kotlin.android' apply false;
  id 'com.android.library'
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('detects kotlin jvm plugin shorthand as Kotlin module', () => {
    const missingJvm = validateGradleContent(`
plugins {
  kotlin("jvm")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`);
    assert.equal(missingJvm.ok, false);
    assert.match(missingJvm.message, /jvmTarget|Kotlin/i);
  });

  it('accepts top-level android.compileOptions block without android wrapper', () => {
    const content = `
android.compileOptions {
  sourceCompatibility = JavaVersion.VERSION_21
  targetCompatibility = JavaVersion.VERSION_21
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('accepts top-level project.android.compileOptions block', () => {
    const content = `
project.android.compileOptions {
  sourceCompatibility = JavaVersion.VERSION_21
  targetCompatibility = JavaVersion.VERSION_21
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('passes Kotlin when Java extension toolchain sets languageVersion 21', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion = JavaLanguageVersion.of(21)
  }
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails Kotlin on java.toolchain.languageVersion.set with Java 17', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
java.toolchain.languageVersion.set(JavaLanguageVersion.of(17))
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /java toolchain|jvmToolchain/i);
  });

  it('passes Kotlin when java.toolchain.languageVersion targets 21', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
java.toolchain.languageVersion = JavaLanguageVersion.of(21)
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('ignores wrong.java.toolchain.languageVersion for Kotlin toolchain', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
wrong.java.toolchain.languageVersion = JavaLanguageVersion.of(21)
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('ignores jvmTarget.convention when jvmTarget.set targets JVM_21', () => {
    const content = `
plugins {
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  compilerOptions {
    jvmTarget.convention(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
  }
}
`;
    assert.equal(validateGradleContent(content, { kotlinDsl: true }).ok, true);
  });

  it('fails KotlinCompile closure task.kotlinOptions.jvmTarget 17', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach { task ->
  task.kotlinOptions.jvmTarget = '17'
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|JVM 21|Kotlin/i);
  });

  it('passes KotlinCompile closure it.kotlinOptions.jvmTarget 21', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  it.kotlinOptions.jvmTarget = '21'
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails Kotlin when compilerOptions uses jvmTarget.value with JVM_17', () => {
    const content = `
plugins {
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
  compilerOptions {
    jvmTarget.value(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
  }
}
`;
    const result = validateGradleContent(content, { kotlinDsl: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|JVM 21|Kotlin/i);
  });

  it('passes Kotlin when compilerOptions uses jvmTarget.value with JVM_21', () => {
    const content = `
plugins {
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  compilerOptions {
    jvmTarget.value(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
  }
}
`;
    assert.equal(validateGradleContent(content, { kotlinDsl: true }).ok, true);
  });

  it('fails Kotlin on languageVersion.value with Java 17 inside jvmToolchain block', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain {
    languageVersion.value(JavaLanguageVersion.of(17))
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions { jvmTarget = '21' }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /java toolchain|jvmToolchain|Java 21/i);
  });

  it('fails Kotlin on java block toolchain.languageVersion property chain with Java 17', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
java {
  toolchain.languageVersion.set(JavaLanguageVersion.of(17))
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /java toolchain|jvmToolchain/i);
  });

  it('passes Kotlin when java.toolchain block sets languageVersion 21', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
java.toolchain {
  languageVersion = JavaLanguageVersion.of(21)
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('passes Kotlin when project.java.toolchain block sets languageVersion 21', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
project.java.toolchain {
  languageVersion = JavaLanguageVersion.of(21)
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('ignores wrong.java.toolchain block for Kotlin toolchain', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
wrong.java.toolchain {
  languageVersion = JavaLanguageVersion.of(21)
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('ignores wrong.java extension toolchain block', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
wrong.java {
  toolchain {
    languageVersion = JavaLanguageVersion.of(21)
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('fails Kotlin when Java extension toolchain sets languageVersion 17', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion = JavaLanguageVersion.of(17)
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('does not treat metadata.jvmToolchain call as valid toolchain', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
def metadata = [:]
metadata.jvmToolchain(21)
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });
});

describe('review thread regressions 0710f2c', () => {
  it('fails KotlinCompile generic withType().configureEach jvmTarget 17 override', () => {
    const content = `
plugins { id 'org.jetbrains.kotlin.android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType<KotlinCompile>().configureEach { task ->
  task.kotlinOptions.jvmTarget = "17"
}
`;
    const result = validateGradleContent(content, { kotlinDsl: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('ignores dollar-prefixed identifier spoofs for Java compatibility', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
def old$sourceCompatibility = JavaVersion.VERSION_21
def old$targetCompatibility = JavaVersion.VERSION_21
`;
    const stripped = stripComments(content);
    const masked = maskStringLiterals(stripped);
    const sourceWrites = collectCompatibilityWrites(stripped, 'sourceCompatibility', masked);
    const targetWrites = collectCompatibilityWrites(stripped, 'targetCompatibility', masked);
    assert.equal(sourceWrites.length, 1);
    assert.equal(targetWrites.length, 1);
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('rejects metadata.compileOptions block inside android', () => {
    const content = `
android {
  metadata.compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
  compileOptions {
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('does not false-pass kts slashy after java block x!! / 2 with nested toolchain 21', () => {
    const content = `
plugins { id("org.jetbrains.kotlin.android") }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
val x = 1
java {
  x!! / 2
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(21))
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
  compilerOptions {
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
  }
}
`;
    assert.equal(validateGradleContent(content, { kotlinDsl: true }).ok, true);
  });

  it('passes implicit kotlinOptions.jvmTarget 21 inside KotlinCompile configureEach', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions.jvmTarget = '21'
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('passes implicit compilerOptions jvmTarget 21 inside KotlinCompile configureEach', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
}
`;
    assert.equal(validateGradleContent(content).ok, true);
  });

  it('fails implicit kotlinOptions.jvmTarget 17 inside KotlinCompile configureEach', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  kotlinOptions.jvmTarget = '17'
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('fails compileTask kotlinOptions jvmTarget 17 and rejects unrelated closure receiver', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach { compileTask ->
  other.kotlinOptions.jvmTarget = '21'
  compileTask.kotlinOptions.jvmTarget = '17'
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);

    const snippet = `
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach { compileTask ->
  other.kotlinOptions.jvmTarget = '21'
}
`;
    const stripped = stripComments(snippet);
    const masked = maskStringLiterals(stripped);
    const ranges = collectKotlinCompileTaskConfigureRanges(stripped, masked);
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].closureParam, 'compileTask');
    const otherWriteIndex = stripped.indexOf('other.kotlinOptions');
    assert.equal(
      isAllowedKotlinJvmTargetExplicitReceiver(stripped, masked, otherWriteIndex, 'other.kotlinOptions'),
      false,
    );
  });

  it('exposes ACTION_PATH in action.yml run step', () => {
    const actionYaml = fs.readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'action.yml'),
      'utf8',
    );
    assert.match(actionYaml, /ACTION_PATH:\s*\$\{\{\s*github\.action_path\s*\}\}/);
    assert.match(actionYaml, /node\s+"\$ACTION_PATH\/check\.mjs"/);
  });
});

describe('review thread regressions bd81c84 p2', () => {
  it('fails multiline KotlinCompile closure header with task.kotlinOptions jvmTarget 17', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  task ->
  task.kotlinOptions.jvmTarget = '17'
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('fails project.android.compileOptions VERSION_17 nested inside android block', () => {
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
  project.android.compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
}
`;
    assert.equal(validateGradleContent(content).ok, false);
  });

  it('fails KotlinCompile tasks.withType(...).all closure with jvmTarget 17', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).all { task ->
  task.kotlinOptions.jvmTarget = '17'
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('fails shadowed kotlinOptions local inside KotlinCompile configureEach', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  def kotlinOptions = [:]
  kotlinOptions.jvmTarget = '21'
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('fails when nested compilerOptions block inside KotlinCompile configureEach uses this.jvmTarget = JVM_17', () => {
    const content = `
plugins { id("kotlin-android") }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
  compilerOptions {
    this.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('fails when KotlinCompile configureEach uses this.compilerOptions.jvmTarget = JVM_17', () => {
    const content = `
plugins { id("kotlin-android") }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
  this.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('ignores spoof receiver compilerOptions block inside KotlinCompile configureEach', () => {
    const content = `
plugins { id("kotlin-android") }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
  fake.compilerOptions {
    this.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget|Kotlin/i);
  });

  it('ignores implicit jvmTarget inside spoof receiver kotlinOptions block inside KotlinCompile configureEach', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach {
  fake.kotlinOptions {
    jvmTarget = '17'
  }
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, true);
  });

  it('fails when multiline tasks.withType().configureEach chain sets jvmTarget to 17', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile)
  .configureEach { task ->
    task.kotlinOptions.jvmTarget = '17'
  }
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('fails when typed Groovy KotlinCompile configureEach closure sets jvmTarget to 17', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach { org.jetbrains.kotlin.gradle.tasks.KotlinCompile task ->
  task.kotlinOptions.jvmTarget = '17'
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('fails when typed Kotlin DSL KotlinCompile configureEach lambda sets jvmTarget to JVM_17', () => {
    const content = `
plugins { id("kotlin-android") }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach { task: org.jetbrains.kotlin.gradle.tasks.KotlinCompile ->
  task.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('fails when nullable typed Kotlin DSL lambda sets jvmTarget to JVM_17', () => {
    const content = `
plugins { id("kotlin-android") }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach { task: KotlinCompile? ->
  task.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('fails when KotlinJvmCompile configureEach sets jvmTarget to JVM_17', () => {
    const content = `
plugins { id 'kotlin-android' }
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinJvmCompile).configureEach { task ->
  task.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}
`;
    const result = validateGradleContent(content);
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('fails when Groovy typed tasks.named KotlinCompile closure sets jvmTarget to 17', () => {
    const gradle = `
apply plugin: 'kotlin-android'
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.named('compileDebugKotlin', org.jetbrains.kotlin.gradle.tasks.KotlinCompile) { task ->
  task.kotlinOptions.jvmTarget = '17'
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle', { hasKotlinSources: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('fails when Kotlin DSL tasks.named<KotlinCompile> sets jvmTarget to 17', () => {
    const gradle = `
plugins {
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.named<KotlinCompile>("compileDebugKotlin") {
  kotlinOptions.jvmTarget = "17"
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle.kts', { hasKotlinSources: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('fails when tasks.named<KotlinJvmCompile>(...).configure sets jvmTarget to JVM_17', () => {
    const gradle = `
plugins {
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.named<KotlinJvmCompile>("compileReleaseKotlin").configure { task: KotlinJvmCompile ->
  task.compilerOptions.jvmTarget.set(JvmTarget.JVM_17)
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle.kts', { hasKotlinSources: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('fails when Groovy safe-navigation compileOptions?.sourceCompatibility/targetCompatibility overrides to 17', () => {
    const gradle = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
android.compileOptions?.sourceCompatibility = JavaVersion.VERSION_17
android.compileOptions?.targetCompatibility = JavaVersion.VERSION_17
`;
    const result = validateGradleContent(gradle, 'android/build.gradle');
    assert.equal(result.ok, false);
    assert.match(result.message, /Every sourceCompatibility assignment must be JavaVersion\.VERSION_21/i);
  });

  it('fails when Groovy safe-navigation kotlinOptions?.jvmTarget overrides toolchain to 17', () => {
    const gradle = `
apply plugin: 'kotlin-android'
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
android?.kotlinOptions?.jvmTarget = '17'
`;
    const result = validateGradleContent(gradle, 'android/build.gradle', { hasKotlinSources: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('ignores compatibility assignments inside Groovy triple-quoted string with escaped delimiter', () => {
    const gradle = `
def example = """escaped \\"""
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
"""
`;
    const result = validateGradleContent(gradle, 'android/build.gradle');
    assert.equal(result.ok, false);
  });

  it('ignores compatibility assignments inside Groovy dollar-slashy string with $/$$ escape', () => {
    const gradle = `
def example = $/ $/$$
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
/$
`;
    const result = validateGradleContent(gradle, 'android/build.gradle');
    assert.equal(result.ok, false);
  });

  it('rejects spoof safe-navigation receiver metadata?.sourceCompatibility inside compileOptions', () => {
    const gradle = `
android {
  compileOptions {
    metadata?.sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle');
    assert.equal(result.ok, false);
  });

  it('does not treat generic options.jvmToolchain(21) as a Kotlin toolchain declaration', () => {
    const gradle = `
apply plugin: 'kotlin-android'
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
options.jvmToolchain(21)
`;
    const result = validateGradleContent(gradle, 'android/build.gradle', { hasKotlinSources: true });
    assert.equal(result.ok, false);
  });

  it('fails when KotlinCompile configure closure uses delegate.kotlinOptions.jvmTarget = 17', () => {
    const gradle = `
apply plugin: 'kotlin-android'
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).all {
  delegate.kotlinOptions.jvmTarget = '17'
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle', { hasKotlinSources: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('fails when java.toolchain.languageVersion.convention sets 17 without an explicit value', () => {
    const gradle = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java.toolchain.languageVersion.convention(JavaLanguageVersion.of(17))
`;
    const result = validateGradleContent(gradle, 'android/build.gradle');
    assert.equal(result.ok, false);
  });

  it('passes when an explicit Java 21 toolchain value overrides a conflicting convention', () => {
    const gradle = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java.toolchain.languageVersion.convention(JavaLanguageVersion.of(17))
java.toolchain.languageVersion.set(JavaLanguageVersion.of(21))
`;
    const result = validateGradleContent(gradle, 'android/build.gradle');
    assert.equal(result.ok, true);
  });

  it('fails when compilerOptions jvmTarget.convention sets JVM_17 without an explicit value', () => {
    const gradle = `
plugins {
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
  compilerOptions {
    jvmTarget.convention(JvmTarget.JVM_17)
  }
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle.kts', { hasKotlinSources: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('passes when explicit jvmTarget.set(JVM_21) overrides jvmTarget.convention(JVM_17)', () => {
    const gradle = `
plugins {
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  compilerOptions {
    jvmTarget.convention(JvmTarget.JVM_17)
    jvmTarget.set(JvmTarget.JVM_21)
  }
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle.kts', { hasKotlinSources: true });
    assert.equal(result.ok, true);
  });

  it('fails when one Kotlin compile task sets JVM_21 explicitly while another task sets JVM_17 via convention', () => {
    const gradle = `
plugins {
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
tasks.named<KotlinJvmCompile>("compileDebugKotlin") {
  compilerOptions {
    jvmTarget.set(JvmTarget.JVM_21)
  }
}
tasks.named<KotlinJvmCompile>("compileReleaseKotlin") {
  compilerOptions {
    jvmTarget.convention(JvmTarget.JVM_17)
  }
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle.kts', { hasKotlinSources: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('passes when this.jvmTarget.set(JVM_21) overrides jvmTarget.convention(JVM_17) in the same compilerOptions block', () => {
    const gradle = `
plugins {
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  compilerOptions {
    jvmTarget.convention(JvmTarget.JVM_17)
    this.jvmTarget.set(JvmTarget.JVM_21)
  }
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle.kts', { hasKotlinSources: true });
    assert.equal(result.ok, true);
  });

  it('passes when a second kotlin compilerOptions block explicitly overrides an earlier jvmTarget.convention(JVM_17)', () => {
    const gradle = `
plugins {
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  compilerOptions {
    jvmTarget.convention(JvmTarget.JVM_17)
  }
}
kotlin {
  compilerOptions {
    jvmTarget.set(JvmTarget.JVM_21)
  }
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle.kts', { hasKotlinSources: true });
    assert.equal(result.ok, true);
  });

  it('fails when Groovy safe-navigation jvmTarget?.set(JvmTarget.JVM_17) sets JVM 17', () => {
    const gradle = `
plugins {
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
  compilerOptions {
    jvmTarget?.set(JvmTarget.JVM_17)
  }
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle', { hasKotlinSources: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('passes when java.toolchain.languageVersion.set(21) overrides java { toolchain { languageVersion.convention(17) } }', () => {
    const gradle = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(17))
  }
}
java.toolchain.languageVersion.set(JavaLanguageVersion.of(21))
`;
    const result = validateGradleContent(gradle, 'android/build.gradle');
    assert.equal(result.ok, true);
  });

  it('fails when java { toolchain { languageVersion.convention(17) } } has no explicit override', () => {
    const gradle = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(17))
  }
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle');
    assert.equal(result.ok, false);
  });

  it('fails when Groovy whitespace-form java.toolchain.languageVersion.set sets 17', () => {
    const gradle = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java.toolchain.languageVersion.set JavaLanguageVersion.of(17)
`;
    const result = validateGradleContent(gradle, 'android/build.gradle');
    assert.equal(result.ok, false);
  });

  it('fails when Groovy whitespace-form compilerOptions jvmTarget.set sets JVM_17', () => {
    const gradle = `
plugins {
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
  compilerOptions {
    jvmTarget.set JvmTarget.JVM_17
  }
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle', { hasKotlinSources: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /Every explicit jvmTarget assignment must target JVM 21/i);
  });

  it('rejects Groovy whitespace-form jvmToolchain 17 even with jvmTarget 21', () => {
    const gradle = `
plugins {
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain 17
  compilerOptions {
    jvmTarget.set(JvmTarget.JVM_21)
  }
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle', { hasKotlinSources: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /toolchain/i);
  });

  it('accepts Groovy whitespace-form jvmToolchain 21 as Kotlin target', () => {
    const gradle = `
plugins {
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain 21
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle', { hasKotlinSources: true });
    assert.equal(result.ok, true);
  });

  it('rejects inline single-line Groovy whitespace-form jvmToolchain 17 followed by semicolon', () => {
    const gradle = `
plugins {
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin { jvmToolchain 17; compilerOptions { jvmTarget.set(JvmTarget.JVM_21) } }
`;
    const result = validateGradleContent(gradle, 'android/build.gradle', { hasKotlinSources: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /toolchain/i);
  });

  it('keeps compact adjacent tasks.named blocks distinct for jvmTarget convention checks', () => {
    const gradle = `
plugins {
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
tasks.named<KotlinCompile>("compileDebugKotlin"){compilerOptions{jvmTarget.set(JvmTarget.JVM_21)}}
tasks.named<KotlinCompile>("compileReleaseKotlin"){compilerOptions{jvmTarget.convention(JvmTarget.JVM_17)}}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle.kts', { hasKotlinSources: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /jvmTarget/i);
  });

  it('passes when java toolchain languageVersion 21 and vendor are configured in separate blocks', () => {
    const gradle = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(21))
  }
}
java {
  toolchain {
    vendor.set(JvmVendorSpec.ADOPTIUM)
  }
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle.kts', { hasKotlinSources: false });
    assert.equal(result.ok, true);
  });

  it('still fails when a java toolchain block only configures vendor with no languageVersion anywhere', () => {
    const gradle = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    vendor.set(JvmVendorSpec.ADOPTIUM)
  }
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle.kts', { hasKotlinSources: false });
    assert.equal(result.ok, false);
    assert.match(result.message, /toolchain/i);
  });

  it('passes Java-only Kotlin DSL when kotlin plugin uses parenthesized apply(false)', () => {
    const gradle = `
plugins {
  id("org.jetbrains.kotlin.android").version("2.0.0").apply(false)
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle.kts', { hasKotlinSources: false });
    assert.equal(result.ok, true);
  });

  it('passes when java toolchain languageVersion.convention(21) and vendor are in separate blocks', () => {
    const gradle = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(21))
  }
}
java {
  toolchain {
    vendor.set(JvmVendorSpec.ADOPTIUM)
  }
}
`;
    const result = validateGradleContent(gradle, 'android/build.gradle.kts', { hasKotlinSources: false });
    assert.equal(result.ok, true);
  });

  it('rejects KotlinCompile configureEach() with empty parens or parenthesized closure lowering jvmTarget', () => {
    const gradleEmptyParens = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach() { task ->
  task.kotlinOptions.jvmTarget = '17'
}
`;
    const res1 = validateGradleContent(gradleEmptyParens, 'android/build.gradle', { hasKotlinSources: true });
    assert.equal(res1.ok, false);

    const gradleParenClosure = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach({ task ->
  task.kotlinOptions.jvmTarget = '17'
})
`;
    const res2 = validateGradleContent(gradleParenClosure, 'android/build.gradle', { hasKotlinSources: true });
    assert.equal(res2.ok, false);
  });

  it('resolves named closure parameters in compileOptions and kotlinOptions blocks', () => {
    const compliant = `
android {
  compileOptions { opts ->
    opts.sourceCompatibility = JavaVersion.VERSION_21
    opts.targetCompatibility = JavaVersion.VERSION_21
  }
}
`;
    assert.equal(validateGradleContent(compliant, 'android/build.gradle', { hasKotlinSources: false }).ok, true);

    const conflicting = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
  compileOptions { opts ->
    opts.sourceCompatibility = JavaVersion.VERSION_17
    opts.targetCompatibility = JavaVersion.VERSION_17
  }
}
`;
    assert.equal(validateGradleContent(conflicting, 'android/build.gradle', { hasKotlinSources: false }).ok, false);

    const conflictingKotlin = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
  kotlinOptions { opts ->
    opts.jvmTarget = '17'
  }
}
kotlin {
  jvmToolchain(21)
}
`;
    assert.equal(validateGradleContent(conflictingKotlin, 'android/build.gradle', { hasKotlinSources: true }).ok, false);
  });

  it('resolves named closure parameters in java toolchain and kotlin blocks', () => {
    const conflictingJavaToolchain = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain { spec ->
    languageVersion.set(JavaLanguageVersion.of(21))
    spec.languageVersion.set(JavaLanguageVersion.of(17))
  }
}
`;
    assert.equal(
      validateGradleContent(conflictingJavaToolchain, 'android/build.gradle', { hasKotlinSources: false }).ok,
      false,
    );

    const compliantJavaToolchain = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain { spec ->
    spec.languageVersion.set(JavaLanguageVersion.of(21))
  }
}
`;
    assert.equal(
      validateGradleContent(compliantJavaToolchain, 'android/build.gradle', { hasKotlinSources: false }).ok,
      true,
    );

    const conflictingKotlinBlock = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin { k ->
  k.jvmToolchain(17)
}
`;
    assert.equal(
      validateGradleContent(conflictingKotlinBlock, 'android/build.gradle', { hasKotlinSources: true }).ok,
      false,
    );
  });

  it('collects toolchain, compileOptions, kotlinOptions, and jvmToolchain blocks with empty parens or parenthesized closures', () => {
    const toolchainEmptyParens = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(21))
  }
  toolchain() {
    languageVersion.set(JavaLanguageVersion.of(17))
  }
}
`;
    assert.equal(
      validateGradleContent(toolchainEmptyParens, 'android/build.gradle', { hasKotlinSources: false }).ok,
      false,
    );

    const toolchainParenClosure = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain({
    languageVersion.set(JavaLanguageVersion.of(17))
  })
}
`;
    assert.equal(
      validateGradleContent(toolchainParenClosure, 'android/build.gradle', { hasKotlinSources: false }).ok,
      false,
    );

    const compileOptionsEmptyParens = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
  compileOptions() {
    sourceCompatibility JavaVersion.VERSION_17
    targetCompatibility JavaVersion.VERSION_17
  }
}
`;
    assert.equal(
      validateGradleContent(compileOptionsEmptyParens, 'android/build.gradle', { hasKotlinSources: false }).ok,
      false,
    );

    const jvmToolchainParenClosure = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain({
    languageVersion.set(JavaLanguageVersion.of(17))
  })
}
`;
    assert.equal(
      validateGradleContent(jvmToolchainParenClosure, 'android/build.gradle', { hasKotlinSources: true }).ok,
      false,
    );

    const jvmToolchainEmptyParensCompliant = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain() {
    languageVersion.set(JavaLanguageVersion.of(21))
  }
}
`;
    assert.equal(
      validateGradleContent(jvmToolchainEmptyParensCompliant, 'android/build.gradle', { hasKotlinSources: true }).ok,
      true,
    );
  });

  it('resolves enclosing java and android closure parameters for toolchain and compileOptions', () => {
    const javaExtToolchainBlock = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(21))
  }
}
java { javaExt ->
  javaExt.toolchain {
    languageVersion.set(JavaLanguageVersion.of(17))
  }
}
`;
    assert.equal(
      validateGradleContent(javaExtToolchainBlock, 'android/build.gradle', { hasKotlinSources: false }).ok,
      false,
    );

    const javaExtToolchainChain = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java { javaExt ->
  javaExt.toolchain.languageVersion.set(JavaLanguageVersion.of(17))
}
`;
    assert.equal(
      validateGradleContent(javaExtToolchainChain, 'android/build.gradle', { hasKotlinSources: false }).ok,
      false,
    );

    const androidExtCompileOptions = `
android { androidExt ->
  androidExt.compileOptions {
    sourceCompatibility JavaVersion.VERSION_17
    targetCompatibility JavaVersion.VERSION_17
  }
}
`;
    assert.equal(
      validateGradleContent(androidExtCompileOptions, 'android/build.gradle', { hasKotlinSources: false }).ok,
      false,
    );
  });

  it('catches conflicting direct compileOptions, kotlinOptions, and compilerOptions writes through enclosing closure parameters', () => {
    const androidExtDirectCompileOptions = `${JAVA_21_COMPILE}
android { androidExt ->
  androidExt.compileOptions.sourceCompatibility = JavaVersion.VERSION_17
  androidExt.compileOptions.targetCompatibility = JavaVersion.VERSION_17
}
`;
    assert.equal(
      validateGradleContent(androidExtDirectCompileOptions, 'android/build.gradle', { hasKotlinSources: false }).ok,
      false,
    );

    const androidExtDirectKotlinOptions = `${JAVA_21_COMPILE}
android { androidExt ->
  androidExt.kotlinOptions.jvmTarget = '17'
}
`;
    assert.equal(
      validateGradleContent(androidExtDirectKotlinOptions, 'android/build.gradle', { hasKotlinSources: true }).ok,
      false,
    );

    const androidExtBlockKotlinOptions = `${JAVA_21_COMPILE}
android { androidExt ->
  androidExt.kotlinOptions {
    jvmTarget = '17'
  }
}
`;
    assert.equal(
      validateGradleContent(androidExtBlockKotlinOptions, 'android/build.gradle', { hasKotlinSources: true }).ok,
      false,
    );

    const kotlinExtDirectCompilerOptions = `${JAVA_21_COMPILE}
kotlin { kotlinExt ->
  kotlinExt.compilerOptions.jvmTarget.set(JvmTarget.JVM_17)
}
`;
    assert.equal(
      validateGradleContent(kotlinExtDirectCompilerOptions, 'android/build.gradle', { hasKotlinSources: true }).ok,
      false,
    );
  });

  it('recognizes continuation whitespace before task-selection dot in Groovy and Kotlin DSL', () => {
    const groovyMultilineTasks = `${JAVA_21_COMPILE}
kotlin {
  jvmToolchain(21)
}
tasks
  .withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile)
  .configureEach { task ->
    task.kotlinOptions.jvmTarget = '17'
  }
`;
    assert.equal(
      validateGradleContent(groovyMultilineTasks, 'android/build.gradle', { hasKotlinSources: true }).ok,
      false,
    );

    const ktsMultilineTasks = `${JAVA_21_COMPILE}
kotlin {
  jvmToolchain(21)
}
tasks
  .withType<KotlinCompile>()
  .configureEach { task ->
    task.compilerOptions.jvmTarget.set(JvmTarget.JVM_17)
  }
`;
    assert.equal(
      validateGradleContent(ktsMultilineTasks, 'android/build.gradle.kts', { hasKotlinSources: true }).ok,
      false,
    );
  });

  it('shares convention scope across equivalent withType task configurations', () => {
    const ktsTwoWithTypeBlocks = `${JAVA_21_COMPILE}
tasks.withType<KotlinCompile>().configureEach {
  compilerOptions {
    jvmTarget.convention(JvmTarget.JVM_17)
  }
}
tasks.withType<KotlinCompile>().configureEach {
  compilerOptions {
    jvmTarget.set(JvmTarget.JVM_21)
  }
}
`;
    assert.equal(
      validateGradleContent(ktsTwoWithTypeBlocks, 'android/build.gradle.kts', { hasKotlinSources: true }).ok,
      true,
    );

    const ktsDifferentWithTypeStillFails = `${JAVA_21_COMPILE}
tasks.withType<KotlinCompile>().configureEach {
  compilerOptions {
    jvmTarget.convention(JvmTarget.JVM_17)
  }
}
tasks.withType<KotlinJvmCompile>().configureEach {
  compilerOptions {
    jvmTarget.set(JvmTarget.JVM_21)
  }
}
`;
    assert.equal(
      validateGradleContent(ktsDifferentWithTypeStillFails, 'android/build.gradle.kts', { hasKotlinSources: true }).ok,
      false,
    );
  });

  it('preserves Kotlin task scopes through matching filters before configureEach', () => {
    const groovyMatching = `${JAVA_21_COMPILE}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).matching { it.name.contains('Release') }.configureEach { task ->
  task.kotlinOptions.jvmTarget = '17'
}
`;
    assert.equal(
      validateGradleContent(groovyMatching, 'android/build.gradle', { hasKotlinSources: true }).ok,
      false,
    );

    const ktsMatching = `${JAVA_21_COMPILE}
kotlin {
  jvmToolchain(21)
}
tasks.withType<KotlinCompile>().matching({ it.name.contains("Release") }).configureEach { task ->
  task.compilerOptions.jvmTarget.set(JvmTarget.JVM_17)
}
`;
    assert.equal(
      validateGradleContent(ktsMatching, 'android/build.gradle.kts', { hasKotlinSources: true }).ok,
      false,
    );
  });

  it('keeps separate matching-filtered task collections isolated for convention suppression', () => {
    const ktsSeparateMatching = `${JAVA_21_COMPILE}
kotlin {
  jvmToolchain(21)
}
tasks.withType<KotlinCompile>().matching { it.name.contains("Debug") }.configureEach {
  compilerOptions {
    jvmTarget.set(JvmTarget.JVM_21)
  }
}
tasks.withType<KotlinCompile>().matching { it.name.contains("Release") }.configureEach {
  compilerOptions {
    jvmTarget.convention(JvmTarget.JVM_17)
  }
}
`;
    assert.equal(
      validateGradleContent(ktsSeparateMatching, 'android/build.gradle.kts', { hasKotlinSources: true }).ok,
      false,
    );
  });

  it('preserves task scopes inside TaskContainer tasks { ... } configuration blocks', () => {
    const ktsTasksBlock = `${JAVA_21_COMPILE}
tasks {
  named<KotlinCompile>("compileDebugKotlin") {
    compilerOptions {
      jvmTarget.set(JvmTarget.JVM_21)
    }
  }
  named<KotlinCompile>("compileReleaseKotlin") {
    compilerOptions {
      jvmTarget.convention(JvmTarget.JVM_17)
    }
  }
}
`;
    assert.equal(
      validateGradleContent(ktsTasksBlock, 'android/build.gradle.kts', { hasKotlinSources: true }).ok,
      false,
    );

    const groovyTasksBlockParam = `${JAVA_21_COMPILE}
kotlin {
  jvmToolchain(21)
}
tasks { t ->
  t.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach { task ->
    task.kotlinOptions.jvmTarget = '17'
  }
}
`;
    assert.equal(
      validateGradleContent(groovyTasksBlockParam, 'android/build.gradle', { hasKotlinSources: true }).ok,
      false,
    );
  });
});

describe('checkGradleFile', () => {
  it('fails when gradle file is missing', () => {
    const result = checkGradleFile(path.join(os.tmpdir(), `missing-${Date.now()}.gradle`));
    assert.equal(result.ok, false);
    assert.match(result.message, /not found/i);
  });

  it('reads file from disk', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    const file = path.join(dir, 'build.gradle');
    fs.writeFileSync(file, JAVA_21_COMPILE);
    assert.equal(checkGradleFile(file).ok, true);
    fs.rmSync(dir, { recursive: true });
  });

  it('fails build.gradle.kts when Java 21 config is inside nested block comment', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    const file = path.join(dir, 'build.gradle.kts');
    const content = `
android {
  compileOptions {
  }
}
/*
outer
/* Java version */
compileOptions {
  sourceCompatibility = JavaVersion.VERSION_21
  targetCompatibility = JavaVersion.VERSION_21
}
still outer
*/
`;
    fs.writeFileSync(file, content);
    assert.equal(checkGradleFile(file).ok, false);
    fs.rmSync(dir, { recursive: true });
  });

  it('rejects typed tasks.register Groovy KotlinCompile closure with lower jvmTarget', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'java21-'));
    const file = path.join(dir, 'build.gradle');
    const content = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.register('extraKotlin', org.jetbrains.kotlin.gradle.tasks.KotlinCompile) { task ->
  task.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}
`;
    fs.writeFileSync(file, content);
    assert.equal(checkGradleFile(file).ok, false);
    fs.rmSync(dir, { recursive: true });
  });

  it('rejects typed tasks.register Kotlin DSL KotlinCompile closure with lower jvmTarget', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'java21-'));
    const file = path.join(dir, 'build.gradle.kts');
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.register<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>("extraKotlin") {
  compilerOptions {
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
  }
}
`;
    fs.writeFileSync(file, content);
    assert.equal(checkGradleFile(file).ok, false);
    fs.rmSync(dir, { recursive: true });
  });

  it('allows named task convention superseded by collection-wide withType explicit target', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'java21-'));
    const file = path.join(dir, 'build.gradle.kts');
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
tasks.named<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>("compileDebugKotlin") {
  compilerOptions {
    jvmTarget.convention(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
  }
}
tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
  compilerOptions {
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
  }
}
`;
    fs.writeFileSync(file, content);
    assert.equal(checkGradleFile(file).ok, true);
    fs.rmSync(dir, { recursive: true });
  });

  it('rejects collection-wide withType convention when only one named task has explicit target', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'java21-'));
    const file = path.join(dir, 'build.gradle.kts');
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
  compilerOptions {
    jvmTarget.convention(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
  }
}
tasks.named<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>("compileDebugKotlin") {
  compilerOptions {
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
  }
}
`;
    fs.writeFileSync(file, content);
    assert.equal(checkGradleFile(file).ok, false);
    fs.rmSync(dir, { recursive: true });
  });

  it('resolves repeated java toolchain languageVersion conventions to the latest value', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'java21-'));
    const file = path.join(dir, 'build.gradle');
    const passing = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(17))
    languageVersion.convention(JavaLanguageVersion.of(21))
  }
}
`;
    fs.writeFileSync(file, passing);
    assert.equal(checkGradleFile(file).ok, true);

    const acrossBlocks = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(17))
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(21))
  }
}
`;
    fs.writeFileSync(file, acrossBlocks);
    assert.equal(checkGradleFile(file).ok, true);

    const downgraded = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(21))
    languageVersion.convention(JavaLanguageVersion.of(17))
  }
}
`;
    fs.writeFileSync(file, downgraded);
    assert.equal(checkGradleFile(file).ok, false);
    fs.rmSync(dir, { recursive: true });
  });

  it('resolves repeated kotlin compilerOptions jvmTarget conventions to the latest value', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'java21-'));
    const file = path.join(dir, 'build.gradle.kts');
    const content = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  compilerOptions {
    jvmTarget.convention(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    jvmTarget.convention(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
  }
}
`;
    fs.writeFileSync(file, content);
    assert.equal(checkGradleFile(file).ok, true);
    fs.rmSync(dir, { recursive: true });
  });

  it('handles fluent property chains combining convention and set writes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'java21-'));
    const file = path.join(dir, 'build.gradle');
    const downgradedToolchain = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(21)).set(JavaLanguageVersion.of(17))
  }
}
`;
    fs.writeFileSync(file, downgradedToolchain);
    assert.equal(checkGradleFile(file).ok, false);

    const upgradedToolchain = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(17)).set(JavaLanguageVersion.of(21))
  }
}
`;
    fs.writeFileSync(file, upgradedToolchain);
    assert.equal(checkGradleFile(file).ok, true);

    const chainedConventionsDowngrade = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(21)).convention(JavaLanguageVersion.of(17))
  }
}
`;
    fs.writeFileSync(file, chainedConventionsDowngrade);
    assert.equal(checkGradleFile(file).ok, false);

    const ktsFile = path.join(dir, 'build.gradle.kts');
    const downgradedJvmTarget = `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  compilerOptions {
    jvmTarget.convention(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21).set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
  }
}
`;
    fs.writeFileSync(ktsFile, downgradedJvmTarget);
    assert.equal(checkGradleFile(ktsFile).ok, false);

    const chainedWsSetDowngrade = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(21)).set JavaLanguageVersion.of(17)
  }
}
`;
    fs.writeFileSync(file, chainedWsSetDowngrade);
    assert.equal(checkGradleFile(file).ok, false);

    const chainedWsConventionDowngrade = `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(21)).convention JavaLanguageVersion.of(17)
  }
}
`;
    fs.writeFileSync(file, chainedWsConventionDowngrade);
    assert.equal(checkGradleFile(file).ok, false);
    fs.rmSync(dir, { recursive: true });
  });

  it('collects Groovy and Kotlin DSL configuration closures passed inside task-selector arguments', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'java21-arg-closure-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');
      const ktsFile = path.join(dir, 'build.gradle.kts');

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile, { task ->
  task.kotlinOptions.jvmTarget = '17'
})
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.named('compileReleaseKotlin', org.jetbrains.kotlin.gradle.tasks.KotlinCompile, { task ->
  task.kotlinOptions.jvmTarget = '17'
})
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>({
  compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
})
`,
      );
      assert.equal(checkGradleFile(ktsFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.named('compileReleaseKotlin', org.jetbrains.kotlin.gradle.tasks.KotlinCompile, { task ->
  task.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
},)
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>({
  compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
},)
`,
      );
      assert.equal(checkGradleFile(ktsFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile, { task ->
  task.kotlinOptions.jvmTarget = '21'
})
`,
      );
      const valid = checkGradleFile(groovyFile);
      assert.equal(valid.ok, true, valid.message);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves outer named task receivers inside nested compilerOptions and kotlinOptions blocks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'java21-outer-task-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');
      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach { task ->
  compilerOptions {
    task.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
  }
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType(org.jetbrains.kotlin.gradle.tasks.KotlinCompile).configureEach { task ->
  kotlinOptions { opts ->
    task.kotlinOptions.jvmTarget = '17'
  }
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('collects untyped tasks.named configurations writing Kotlin compilerOptions or kotlinOptions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'java21-untyped-named-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.named('compileReleaseKotlin') { task ->
  task.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.named('compileReleaseKotlin').configure { task ->
  task.kotlinOptions.jvmTarget = '17'
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.named('compileReleaseKotlin', { task ->
  task.kotlinOptions.jvmTarget = '17'
})
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
tasks.named('compileReleaseKotlin') { task ->
  task.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
}
`,
      );
      const valid = checkGradleFile(groovyFile);
      assert.equal(valid.ok, true, valid.message);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves enclosing Android closure receivers inside nested compileOptions blocks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'java21-android-outer-recv-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');
      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
android { androidExt ->
  compileOptions {
    androidExt.compileOptions.sourceCompatibility = JavaVersion.VERSION_17
  }
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
}
android { androidExt ->
  compileOptions {
    androidExt.compileOptions.sourceCompatibility = JavaVersion.VERSION_21
    androidExt.compileOptions.targetCompatibility = JavaVersion.VERSION_21
  }
}
`,
      );
      const valid = checkGradleFile(groovyFile);
      assert.equal(valid.ok, true, valid.message);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects Gradle Property unset and unsetConvention resets on languageVersion and jvmTarget', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'java21-property-unset-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(17))
    languageVersion.set(JavaLanguageVersion.of(21))
    languageVersion.unset()
  }
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(17))
    languageVersion.set(JavaLanguageVersion.of(21)).unset()
  }
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.convention(JavaLanguageVersion.of(21))
    languageVersion.unsetConvention()
  }
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  compilerOptions {
    jvmTarget.convention(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
    jvmTarget.unset()
  }
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('collects JavaBean getter accessor toolchain and compilerOptions writes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'java21-accessor-getters-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion = JavaLanguageVersion.of(21)
  }
}
java.getToolchain().getLanguageVersion().set(JavaLanguageVersion.of(17))
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
kotlin.getCompilerOptions().getJvmTarget().set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java.getToolchain().getLanguageVersion().set(JavaLanguageVersion.of(21))
`,
      );
      const valid = checkGradleFile(groovyFile);
      assert.equal(valid.ok, true, valid.message);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('collects Groovy whitespace-form task-selection calls without parentheses', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');
      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType org.jetbrains.kotlin.gradle.tasks.KotlinCompile, { task ->
  task.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.named 'compileReleaseKotlin', { task ->
  task.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.withType org.jetbrains.kotlin.gradle.tasks.KotlinCompile, { task ->
  task.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
}
`,
      );
      const valid = checkGradleFile(groovyFile);
      assert.equal(valid.ok, true, valid.message);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts getter-only getCompileOptions() configurations and multiline plugin apply(false) chains', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');
      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
}
android.getCompileOptions().setSourceCompatibility(JavaVersion.VERSION_21)
android.getCompileOptions().setTargetCompatibility(JavaVersion.VERSION_21)
`,
      );
      const getterValid = checkGradleFile(groovyFile);
      assert.equal(getterValid.ok, true, JSON.stringify(getterValid));

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
}
android.getCompileOptions().setSourceCompatibility(JavaVersion.VERSION_17)
android.getCompileOptions().setTargetCompatibility(JavaVersion.VERSION_21)
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      const ktsFile = path.join(dir, 'build.gradle.kts');
      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
  id("org.jetbrains.kotlin.android")
    .version("2.0.0")
    .apply(false)
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`,
      );
      const multilineApplyFalse = checkGradleFile(ktsFile);
      assert.equal(multilineApplyFalse.ok, true, JSON.stringify(multilineApplyFalse));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('collects Kotlin task configurations made through getByName and sibling name selectors', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');
      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.getByName('compileReleaseKotlin') { task ->
  task.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.getByName('compileReleaseKotlin') { task ->
  task.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
}
`,
      );
      const valid = checkGradleFile(groovyFile);
      assert.equal(valid.ok, true, JSON.stringify(valid));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('collects Java toolchains configured through typed extensions.configure<JavaPluginExtension> blocks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    try {
      const ktsFile = path.join(dir, 'build.gradle.kts');
      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(21))
  }
}
extensions.configure<JavaPluginExtension> {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(17))
  }
}
`,
      );
      assert.equal(checkGradleFile(ktsFile).ok, false);

      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
extensions.configure<JavaPluginExtension> {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(21))
  }
}
`,
      );
      const valid = checkGradleFile(ktsFile);
      assert.equal(valid.ok, true, JSON.stringify(valid));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('collects Java toolchains configured through name-based extensions.configure("java") blocks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');
      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion = JavaLanguageVersion.of(21)
  }
}
extensions.configure('java') { javaExt ->
  javaExt.toolchain.languageVersion.set(JavaLanguageVersion.of(17))
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
extensions.configure('java') { javaExt ->
  javaExt.toolchain.languageVersion.set(JavaLanguageVersion.of(21))
}
`,
      );
      const valid = checkGradleFile(groovyFile);
      assert.equal(valid.ok, true, JSON.stringify(valid));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('collects project-level typed extension configurations such as configure<JavaPluginExtension> and the<JavaPluginExtension>()', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    try {
      const ktsFile = path.join(dir, 'build.gradle.kts');
      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(21))
  }
}
configure<JavaPluginExtension> {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(17))
  }
}
`,
      );
      assert.equal(checkGradleFile(ktsFile).ok, false);

      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
project.configure<JavaPluginExtension> {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(17))
  }
}
`,
      );
      assert.equal(checkGradleFile(ktsFile).ok, false);

      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
the<JavaPluginExtension>().apply {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(17))
  }
}
`,
      );
      assert.equal(checkGradleFile(ktsFile).ok, false);

      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
configure<JavaPluginExtension> {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(21))
  }
}
other.configure<JavaPluginExtension> {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(17))
  }
}
`,
      );
      const valid = checkGradleFile(ktsFile);
      assert.equal(valid.ok, true, JSON.stringify(valid));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('collects Java toolchain property chains and blocks through typed extension lookups', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    try {
      const ktsFile = path.join(dir, 'build.gradle.kts');
      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(21))
  }
}
extensions.getByType<JavaPluginExtension>().toolchain.languageVersion.set(JavaLanguageVersion.of(17))
`,
      );
      assert.equal(checkGradleFile(ktsFile).ok, false);

      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
the<JavaPluginExtension>().toolchain.languageVersion.set(JavaLanguageVersion.of(17))
`,
      );
      assert.equal(checkGradleFile(ktsFile).ok, false);

      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
project.extensions.findByType(JavaPluginExtension::class.java)?.toolchain {
  languageVersion.set(JavaLanguageVersion.of(17))
}
`,
      );
      assert.equal(checkGradleFile(ktsFile).ok, false);

      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
extensions.getByType<JavaPluginExtension>().toolchain.languageVersion.set(JavaLanguageVersion.of(21))
other.the<JavaPluginExtension>().toolchain.languageVersion.set(JavaLanguageVersion.of(17))
`,
      );
      const valid = checkGradleFile(ktsFile);
      assert.equal(valid.ok, true, JSON.stringify(valid));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('collects JVM-target writes through direct task lookups', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');
      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.getByName('compileReleaseKotlin').compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.named('compileReleaseKotlin').get().compilerOptions {
  jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks['compileReleaseKotlin'].kotlinOptions.jvmTarget = '17'
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.getByName('compileReleaseKotlin').compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
other.tasks.getByName('compileReleaseKotlin').compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
`,
      );
      const valid = checkGradleFile(groovyFile);
      assert.equal(valid.ok, true, JSON.stringify(valid));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves task identity across direct task lookup conventions and explicit writes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');
      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.getByName('compileDebugKotlin').compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
tasks.getByName('compileReleaseKotlin').compilerOptions.jvmTarget.convention(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.getByName('compileReleaseKotlin').compilerOptions.jvmTarget.convention(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
tasks.getByName('compileReleaseKotlin').compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
`,
      );
      const valid = checkGradleFile(groovyFile);
      assert.equal(valid.ok, true, JSON.stringify(valid));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('collects jvmToolchain calls inside typed and named Kotlin extension configuration blocks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    try {
      const ktsFile = path.join(dir, 'build.gradle.kts');
      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
extensions.configure<org.jetbrains.kotlin.gradle.dsl.KotlinAndroidProjectExtension> {
  jvmToolchain(17)
}
`,
      );
      assert.equal(checkGradleFile(ktsFile).ok, false);

      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
configure<KotlinAndroidProjectExtension> {
  jvmToolchain(17)
}
`,
      );
      assert.equal(checkGradleFile(ktsFile).ok, false);

      const groovyFile = path.join(dir, 'build.gradle');
      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
extensions.configure('kotlin') { kotlinExt ->
  kotlinExt.jvmToolchain(17)
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
extensions.configure<org.jetbrains.kotlin.gradle.dsl.KotlinAndroidProjectExtension> {
  jvmToolchain(21)
}
`,
      );
      const valid = checkGradleFile(ktsFile);
      assert.equal(valid.ok, true, JSON.stringify(valid));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves closure-parameter compilerOptions writes inside typed and named Kotlin extension blocks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');
      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
extensions.configure('kotlin') { kotlinExt ->
  kotlinExt.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      const ktsFile = path.join(dir, 'build.gradle.kts');
      fs.writeFileSync(
        ktsFile,
        `
plugins {
  id("com.android.library")
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
extensions.configure<org.jetbrains.kotlin.gradle.dsl.KotlinAndroidProjectExtension> { kotlinExt ->
  kotlinExt.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}
`,
      );
      assert.equal(checkGradleFile(ktsFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
extensions.configure('kotlin') { kotlinExt ->
  kotlinExt.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
}
`,
      );
      const valid = checkGradleFile(groovyFile);
      assert.equal(valid.ok, true, JSON.stringify(valid));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recognizes getter-only accessors in untyped Kotlin task closures and canonicalizes extension closure receivers for conventions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');
      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.named('compileReleaseKotlin') { t ->
  t.getCompilerOptions().getJvmTarget().set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  compilerOptions {
    jvmTarget.convention(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
  }
}
extensions.configure('kotlin') { k ->
  k.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
}
`,
      );
      const valid = checkGradleFile(groovyFile);
      assert.equal(valid.ok, true, JSON.stringify(valid));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prioritizes explicit direct task-lookup receivers over enclosing task scopes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
    try {
      const groovyFile = path.join(dir, 'build.gradle');
      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.named('compileDebugKotlin') { task ->
  task.compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
  tasks.getByName('compileReleaseKotlin').compilerOptions.jvmTarget.convention(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
}
`,
      );
      assert.equal(checkGradleFile(groovyFile).ok, false);

      fs.writeFileSync(
        groovyFile,
        `
plugins {
  id 'com.android.library'
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain(21)
}
tasks.named('compileDebugKotlin') { task ->
  task.compilerOptions.jvmTarget.convention(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
  tasks.getByName('compileDebugKotlin').compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
}
`,
      );
      const valid = checkGradleFile(groovyFile);
      assert.equal(valid.ok, true, JSON.stringify(valid));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
