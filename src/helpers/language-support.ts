/**
 * Language support — maps a test framework (and/or target file extension) to the
 * target programming language, so ma-loop's agents generate, parse, and name files
 * in the RIGHT language instead of defaulting to TypeScript.
 *
 * Origin 2026-05-27 (gentle-eye Rust dogfood): the artisan/critic agents were
 * hardcoded to TypeScript — prompt fences, code-block extraction regex, and
 * default filenames were all `.ts`. On a Rust project the artisan emitted TS,
 * cargo rejected it, and the loop burned every iteration failing. This module
 * makes language a first-class, framework-derived property.
 */

export interface LanguageProfile {
  /** Canonical language id (used for context.metadata.language, memory queries). */
  language: string;
  /** Markdown code-fence tag the agent should emit and we should parse (e.g. "rust"). */
  fence: string;
  /** All fence aliases we will accept when extracting a code block. */
  fenceAliases: string[];
  /** Default source file extension (no dot). */
  ext: string;
  /** One-line "best practices" anchor injected into prompts. */
  practices: string;
  /** Human label for prompts. */
  label: string;
}

const PROFILES: Record<string, LanguageProfile> = {
  rust: {
    language: 'rust',
    fence: 'rust',
    fenceAliases: ['rust', 'rs'],
    ext: 'rs',
    practices:
      'idiomatic Rust (edition 2021): use Result/Option + ? for errors, no unwrap() outside tests, derive traits where sensible, and put unit tests in a `#[cfg(test)] mod tests` block',
    label: 'Rust',
  },
  python: {
    language: 'python',
    fence: 'python',
    fenceAliases: ['python', 'py'],
    ext: 'py',
    practices:
      'idiomatic Python 3: type hints, docstrings, raise exceptions (not error codes), and pytest-style tests',
    label: 'Python',
  },
  go: {
    language: 'go',
    fence: 'go',
    fenceAliases: ['go', 'golang'],
    ext: 'go',
    practices:
      'idiomatic Go: explicit error returns, no panics in library code, table-driven tests',
    label: 'Go',
  },
  typescript: {
    language: 'typescript',
    fence: 'typescript',
    fenceAliases: ['typescript', 'ts', 'javascript', 'js'],
    ext: 'ts',
    practices: 'TypeScript/JavaScript best practices with proper types and JSDoc',
    label: 'TypeScript',
  },
};

/** Framework name → language id. */
const FRAMEWORK_TO_LANG: Record<string, string> = {
  cargo: 'rust',
  rust: 'rust',
  pytest: 'python',
  unittest: 'python',
  python: 'python',
  go: 'go',
  gotest: 'go',
  vitest: 'typescript',
  jest: 'typescript',
  mocha: 'typescript',
  npm: 'typescript',
};

/** File extension (no dot) → language id. */
const EXT_TO_LANG: Record<string, string> = {
  rs: 'rust',
  py: 'python',
  go: 'go',
  ts: 'typescript',
  tsx: 'typescript',
  js: 'typescript',
  jsx: 'typescript',
};

/**
 * Resolve a LanguageProfile from a framework name and/or a target file path.
 * Precedence: explicit target-file extension > framework > default(typescript).
 */
export function resolveLanguage(
  framework?: string,
  targetFile?: string,
): LanguageProfile {
  // 1. target file extension wins (most specific)
  if (targetFile) {
    const m = targetFile.toLowerCase().match(/\.([a-z0-9]+)$/);
    if (m && EXT_TO_LANG[m[1]]) return PROFILES[EXT_TO_LANG[m[1]]];
  }
  // 2. framework
  if (framework) {
    const lang = FRAMEWORK_TO_LANG[framework.toLowerCase()];
    if (lang && PROFILES[lang]) return PROFILES[lang];
  }
  // 3. default
  return PROFILES.typescript;
}

/**
 * Build a code-block extraction regex that PREFERS the target language fence
 * but falls back to ANY fenced block (so a model that omits/mismatches the tag
 * still gets parsed instead of throwing "No code block found").
 */
export function codeBlockRegexFor(profile: LanguageProfile): RegExp {
  const alts = profile.fenceAliases.join('|');
  // Try language-tagged first; the trailing alternative matches any/no tag.
  return new RegExp('```(?:' + alts + ')?\\n([\\s\\S]*?)```');
}
