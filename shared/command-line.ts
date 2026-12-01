/**
 * Review commands are stored as argv arrays and started without a shell.
 *
 * The settings screen lets people type a command on one line. `parseCommandLine` splits that
 * line the way a POSIX shell splits words (spaces, single quotes, double quotes, backslash
 * escapes) but never expands anything. Input whose meaning would depend on a shell is rejected
 * instead of being passed on literally: pipes, redirects, `;`, `&`, variables, command
 * substitution, globs, braces, `~`, comments, a leading `NAME=value` assignment and reserved
 * words such as `!` or `if` in the program position. So every accepted line produces exactly the
 * argv a shell would have produced for it, and its first word is the program a shell would run.
 */

export type CommandLineParseResult =
  | { ok: true; argv: string[] }
  | { ok: false; error: string };

const OPERATOR_CHARACTERS = new Set(["|", "&", ";", "<", ">", "(", ")"]);
const EXPANSION_CHARACTERS = new Set(["$", "`"]);
const GLOB_CHARACTERS = new Set(["*", "?", "[", "{", "}"]);
const WORD_SEPARATORS = new Set([" ", "\t"]);

/** Words a POSIX shell (or bash) treats as syntax when they stand unquoted in the program position. */
const RESERVED_WORDS = new Set([
  "!",
  "case",
  "coproc",
  "do",
  "done",
  "elif",
  "else",
  "esac",
  "fi",
  "for",
  "function",
  "if",
  "in",
  "select",
  "then",
  "time",
  "until",
  "while",
  "{",
  "}",
  "[[",
  "]]",
]);

/** `NAME=` at the start of the program position: a shell would set a variable, not run a program. */
const ASSIGNMENT_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=/;

function shellSyntaxError(character: string): string {
  return `"${character}" is shell syntax. The command runs without a shell; put it in single quotes to pass it literally.`;
}

export function parseCommandLine(line: string): CommandLineParseResult {
  if (/[\r\n]/.test(line)) return { ok: false, error: "Enter the command on a single line." };
  if (line.includes("\0")) return { ok: false, error: "The command contains a NUL character." };

  const argv: string[] = [];
  let word = "";
  let inWord = false;
  // How much of the current word was read before its first quote or escape.
  let unquotedLength: number | null = null;
  // The unquoted part at the start of the first word, for the program-position rules.
  let programUnquotedPrefix = "";
  let programFullyUnquoted = false;
  // The previous character when it was read outside quotes, for tilde rules.
  let previousUnquoted = "";
  let index = 0;

  function markQuoted() {
    if (unquotedLength === null) unquotedLength = word.length;
  }

  function endWord() {
    if (argv.length === 0) {
      programUnquotedPrefix = word.slice(0, unquotedLength ?? word.length);
      programFullyUnquoted = unquotedLength === null;
    }
    argv.push(word);
    word = "";
    inWord = false;
    unquotedLength = null;
  }

  while (index < line.length) {
    const character = line[index] as string;

    if (WORD_SEPARATORS.has(character)) {
      if (inWord) endWord();
      previousUnquoted = "";
      index += 1;
      continue;
    }

    if (!inWord && character === "#") {
      return { ok: false, error: shellSyntaxError("#") };
    }
    if (character === "~" && (!inWord || previousUnquoted === "=" || previousUnquoted === ":")) {
      return { ok: false, error: "\"~\" is not expanded. Use an absolute path instead." };
    }

    if (character === "'") {
      const end = line.indexOf("'", index + 1);
      if (end === -1) return { ok: false, error: "A single quote is not closed." };
      markQuoted();
      word += line.slice(index + 1, end);
      inWord = true;
      previousUnquoted = "";
      index = end + 1;
      continue;
    }

    if (character === '"') {
      markQuoted();
      index += 1;
      let closed = false;
      while (index < line.length) {
        const inner = line[index] as string;
        if (inner === '"') {
          closed = true;
          index += 1;
          break;
        }
        if (EXPANSION_CHARACTERS.has(inner)) {
          return { ok: false, error: shellSyntaxError(inner) };
        }
        if (inner === "\\") {
          const next = line[index + 1];
          if (next === undefined) break;
          // Inside double quotes a shell only treats these characters as escaped.
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            word += next;
          } else {
            word += `\\${next}`;
          }
          index += 2;
          continue;
        }
        word += inner;
        index += 1;
      }
      if (!closed) return { ok: false, error: "A double quote is not closed." };
      inWord = true;
      previousUnquoted = "";
      continue;
    }

    if (character === "\\") {
      const next = line[index + 1];
      if (next === undefined) return { ok: false, error: "The command ends with a backslash." };
      markQuoted();
      word += next;
      inWord = true;
      previousUnquoted = "";
      index += 2;
      continue;
    }

    if (
      OPERATOR_CHARACTERS.has(character) ||
      EXPANSION_CHARACTERS.has(character) ||
      GLOB_CHARACTERS.has(character)
    ) {
      return { ok: false, error: shellSyntaxError(character) };
    }

    word += character;
    inWord = true;
    previousUnquoted = character;
    index += 1;
  }

  if (inWord) endWord();
  if (argv.length === 0) return { ok: false, error: "Enter a command." };

  const program = argv[0] as string;
  if (ASSIGNMENT_PREFIX.test(programUnquotedPrefix)) {
    const name = programUnquotedPrefix.slice(0, programUnquotedPrefix.indexOf("="));
    return {
      ok: false,
      error: `"${name}=…" at the start sets a variable in a shell. To run the command with a variable, start it with env, for example: env ${name}=value entire review`,
    };
  }
  if (programFullyUnquoted && RESERVED_WORDS.has(program)) {
    return {
      ok: false,
      error: `"${program}" is shell syntax. The command runs without a shell; start it with the program to run.`,
    };
  }
  if (program.length === 0) return { ok: false, error: "The program name is empty." };
  return { ok: true, argv };
}

const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

function quote(argument: string): string {
  return `'${argument.split("'").join("'\\''")}'`;
}

/** Formats argv as one line that `parseCommandLine` (and a POSIX shell) reads back unchanged. */
export function formatCommandLine(argv: readonly string[]): string {
  return argv
    .map((argument, position) => {
      const needsQuotes =
        !SAFE_WORD.test(argument) ||
        (position === 0 && (ASSIGNMENT_PREFIX.test(argument) || RESERVED_WORDS.has(argument)));
      return needsQuotes ? quote(argument) : argument;
    })
    .join(" ");
}
