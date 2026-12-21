import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkGradleFile, resolveGradlePath, stripComments } from './check.mjs';

function withTempGradle(filename, content, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-java-21-'));
  try {
    const file = path.join(dir, filename);
    fs.writeFileSync(file, content);
    return fn(file, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('stripComments', () => {
  it('strips line and block comments while preserving URLs inside strings', () => {
    const input = [
      'def url = "https://capgo.app/docs" // trailing comment',
      '/* block comment with JavaVersion.VERSION_21 */',
      "sourceCompatibility JavaVersion.VERSION_21",
    ].join('\n');
    const out = stripComments(input);
    assert.match(out, /https:\/\/capgo\.app\/docs/);
    assert.doesNotMatch(out, /trailing comment/);
    assert.doesNotMatch(out, /block comment/);
  });
});

describe('checkGradleFile', () => {
  it('passes a standard Groovy Java 21 Android plugin build.gradle', () => {
    withTempGradle(
      'build.gradle',
      `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, true, JSON.stringify(res));
      },
    );
  });

  it('fails when sourceCompatibility or targetCompatibility is Java 17', () => {
    withTempGradle(
      'build.gradle',
      `
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_17
    targetCompatibility JavaVersion.VERSION_21
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /sourceCompatibility/);
      },
    );
  });

  it('fails when Java 21 compileOptions are commented out', () => {
    withTempGradle(
      'build.gradle',
      `
android {
  compileOptions {
    // sourceCompatibility JavaVersion.VERSION_21
    /* targetCompatibility JavaVersion.VERSION_21 */
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
      },
    );
  });

  it('passes Kotlin Android build.gradle with jvmTarget = "21"', () => {
    withTempGradle(
      'build.gradle',
      `
apply plugin: 'com.android.library'
apply plugin: 'kotlin-android'
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
  kotlinOptions {
    jvmTarget = '21'
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, true, JSON.stringify(res));
      },
    );
  });

  it('passes Kotlin DSL build.gradle.kts with JvmTarget.JVM_21', () => {
    withTempGradle(
      'build.gradle.kts',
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
  compilerOptions {
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, true, JSON.stringify(res));
      },
    );
  });

  it('passes Kotlin Android module with jvmToolchain(21)', () => {
    withTempGradle(
      'build.gradle.kts',
      `
plugins {
  id("com.android.library")
  kotlin("android")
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
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, true, JSON.stringify(res));
      },
    );
  });

  it('fails Kotlin Android module missing jvmTarget and jvmToolchain', () => {
    withTempGradle(
      'build.gradle',
      `
apply plugin: 'org.jetbrains.kotlin.android'
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /Kotlin Android module/);
      },
    );
  });

  it('fails when Kotlin jvmTarget is 17 even if jvmToolchain(21) is present', () => {
    withTempGradle(
      'build.gradle.kts',
      `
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
    jvmTarget.set(JvmTarget.JVM_17)
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /jvmTarget/);
      },
    );
  });

  it('fails when Java toolchain languageVersion is 17', () => {
    withTempGradle(
      'build.gradle',
      `
java {
  toolchain {
    languageVersion = JavaLanguageVersion.of(17)
  }
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /toolchain/);
      },
    );
  });

  it('resolves android/build.gradle.kts when android/build.gradle is absent', () => {
    withTempGradle('build.gradle.kts', '', (file, dir) => {
      const requested = path.join(dir, 'build.gradle');
      assert.equal(resolveGradlePath(requested), file);
    });
  });

  it('returns an error when the Gradle file does not exist', () => {
    const res = checkGradleFile('/nonexistent/android/build.gradle');
    assert.equal(res.ok, false);
    assert.match(res.errors[0], /not found/);
  });

  it('handles languageVersion.set(JavaLanguageVersion.of(...)) nested parentheses', () => {
    withTempGradle(
      'build.gradle.kts',
      `
java {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(21))
  }
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`,
      (file) => {
        assert.equal(checkGradleFile(file).ok, true);
      },
    );
    withTempGradle(
      'build.gradle.kts',
      `
java {
  toolchain {
    languageVersion.set(JavaLanguageVersion.of(17))
  }
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`,
      (file) => {
        assert.equal(checkGradleFile(file).ok, false);
      },
    );
  });

  it('accepts multiline provider member calls like jvmTarget\n.set(...)', () => {
    withTempGradle(
      'build.gradle.kts',
      `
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
    jvmTarget
      .set(JvmTarget.JVM_21)
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, true, res.errors.join('\n'));
      },
    );
  });

  it('accepts parenthesized sourceCompatibility(...) and targetCompatibility(...) calls', () => {
    withTempGradle(
      'build.gradle',
      `
android {
  compileOptions {
    sourceCompatibility(JavaVersion.VERSION_21)
    targetCompatibility(JavaVersion.VERSION_21)
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, true, res.errors.join('\n'));
      },
    );
  });

  it('ignores Kotlin compilerOptions.languageVersion while still validating JDK toolchains', () => {
    withTempGradle(
      'build.gradle.kts',
      `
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
    jvmTarget.set(JvmTarget.JVM_21)
    languageVersion.set(KotlinVersion.KOTLIN_2_0)
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, true, res.errors.join('\n'));
      },
    );
  });

  it('does not count declarations inside triple-quoted or single-line string literals', () => {
    withTempGradle(
      'build.gradle',
      `
def example = '''
sourceCompatibility JavaVersion.VERSION_21
targetCompatibility JavaVersion.VERSION_21
'''
def note = "sourceCompatibility = JavaVersion.VERSION_21"
android {
  compileOptions {}
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /Missing sourceCompatibility/);
        assert.match(res.errors.join('\n'), /Missing targetCompatibility/);
      },
    );
  });

  it('rejects variable-held Java toolchain languageVersion inside toolchain block', () => {
    withTempGradle(
      'build.gradle.kts',
      `
val myJdk = JavaLanguageVersion.of(17)
java {
  toolchain {
    languageVersion.set(myJdk)
  }
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /toolchain/);
      },
    );
  });

  it('rejects 1.21 as a Kotlin jvmTarget', () => {
    withTempGradle(
      'build.gradle',
      `
plugins {
  id 'org.jetbrains.kotlin.android'
}
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
  kotlinOptions {
    jvmTarget = '1.21'
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /jvmTarget/);
      },
    );
  });

  it('rejects continued Kotlin assignment expressions ending in a non-21 value', () => {
    withTempGradle(
      'build.gradle.kts',
      `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
      .let { JavaVersion.VERSION_17 }
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /Invalid sourceCompatibility/);
      },
    );
  });

  it('ignores local declarations and foreign receivers in compileOptions', () => {
    withTempGradle(
      'build.gradle',
      `
android {
  compileOptions {
    def sourceCompatibility = JavaVersion.VERSION_21
    other.targetCompatibility = JavaVersion.VERSION_21
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /Missing sourceCompatibility/);
        assert.match(res.errors.join('\n'), /Missing targetCompatibility/);
      },
    );
  });

  it('handles multiple spaces before = and .set(', () => {
    withTempGradle(
      'build.gradle.kts',
      `
plugins {
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility   =   JavaVersion.VERSION_21
    targetCompatibility   =   JavaVersion.VERSION_21
  }
}
kotlin {
  compilerOptions {
    jvmTarget   .set(JvmTarget.JVM_21)
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, true, res.errors.join('\n'));
      },
    );
  });

  it('rejects variable-held languageVersion in jvmToolchain block and qualified toolchain.languageVersion', () => {
    withTempGradle(
      'build.gradle.kts',
      `
val myJdk = JavaLanguageVersion.of(17)
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
kotlin {
  jvmToolchain {
    languageVersion.set(myJdk)
  }
  compilerOptions {
    jvmTarget.set(JvmTarget.JVM_21)
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /toolchain/);
      },
    );
    withTempGradle(
      'build.gradle.kts',
      `
val myJdk = JavaLanguageVersion.of(17)
java.toolchain.languageVersion.set(myJdk)
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /toolchain/);
      },
    );
  });

  it('ignores string-contained kotlinOptions block markers in Java-only modules', () => {
    withTempGradle(
      'build.gradle',
      `
def note = "kotlinOptions {}"
android {
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, true, res.errors.join('\n'));
      },
    );
  });

  it('requires compileOptions inside android and jvmTarget inside kotlinOptions/compilerOptions', () => {
    withTempGradle(
      'build.gradle',
      `
plugins {
  id 'org.jetbrains.kotlin.android'
}
java {
  sourceCompatibility = JavaVersion.VERSION_21
  targetCompatibility = JavaVersion.VERSION_21
}
ext {
  jvmTarget = "21"
}
android {
  compileOptions {}
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /Missing sourceCompatibility/);
        assert.match(res.errors.join('\n'), /Missing targetCompatibility/);
        assert.match(res.errors.join('\n'), /Kotlin Android module missing jvmTarget/);
      },
    );
  });

  it('rejects chained foreign receivers such as other.compilerOptions.jvmTarget and other.toolchain.languageVersion', () => {
    withTempGradle(
      'build.gradle.kts',
      `
plugins {
  id("org.jetbrains.kotlin.android")
}
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
other.compilerOptions.jvmTarget.set(JvmTarget.JVM_21)
other.toolchain.languageVersion.set(JavaLanguageVersion.of(21))
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /Kotlin Android module missing jvmTarget/);
      },
    );
  });

  it('rejects multiline Kotlin DSL toolchain assignment starting RHS on next line', () => {
    withTempGradle(
      'build.gradle.kts',
      `
android {
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
}
java {
  toolchain {
    languageVersion =
      JavaLanguageVersion.of(17)
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /Invalid toolchain/);
      },
    );
  });

  it('ignores braces inside string literals when balancing block bodies', () => {
    withTempGradle(
      'build.gradle',
      `
android {
  defaultConfig {
    resValue "string", "tpl", "{unbalanced}"
    resValue "string", "close", "}"
  }
  compileOptions {
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, true, res.errors.join('\n'));
      },
    );
  });

  it('ignores dollar-prefixed Groovy identifiers and non-plugin kotlin-android strings', () => {
    withTempGradle(
      'build.gradle',
      `
def doc = 'kotlin-android'
android {
  compileOptions {
    $sourceCompatibility = JavaVersion.VERSION_17
    sourceCompatibility JavaVersion.VERSION_21
    targetCompatibility JavaVersion.VERSION_21
  }
}
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, true, res.errors.join('\n'));
      },
    );
  });

  it('rejects dot-continued qualified compileOptions assignment', () => {
    withTempGradle(
      'build.gradle.kts',
      `
android.compileOptions.sourceCompatibility = JavaVersion.VERSION_21
  .let { JavaVersion.VERSION_17 }
android.compileOptions.targetCompatibility = JavaVersion.VERSION_21
`,
      (file) => {
        const res = checkGradleFile(file);
        assert.equal(res.ok, false);
        assert.match(res.errors.join('\n'), /Invalid sourceCompatibility/);
      },
    );
  });
});
