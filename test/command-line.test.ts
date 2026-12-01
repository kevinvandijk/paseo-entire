import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { formatCommandLine, parseCommandLine } from "../shared/command-line";

function argvOf(line: string): string[] {
  const result = parseCommandLine(line);
  if (!result.ok) throw new Error(`Expected "${line}" to parse: ${result.error}`);
  return result.argv;
}

function errorOf(line: string): string {
  const result = parseCommandLine(line);
  if (result.ok) throw new Error(`Expected "${line}" to be rejected, got ${JSON.stringify(result.argv)}`);
  return result.error;
}

/** A small deterministic random generator, so failures reproduce. */
function randomSource(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state % limit;
  };
}

function randomText(next: (limit: number) => number, alphabet: string, maxLength: number): string {
  let text = "";
  const length = next(maxLength + 1);
  for (let index = 0; index < length; index += 1) text += alphabet[next(alphabet.length)];
  return text;
}

describe("parseCommandLine", () => {
  it("splits words on spaces and tabs", () => {
    expect(argvOf("scripts/review-gate run")).toEqual(["scripts/review-gate", "run"]);
    expect(argvOf("  entire\treview   --profile  quick ")).toEqual([
      "entire",
      "review",
      "--profile",
      "quick",
    ]);
  });

  it("keeps quoted text together and literal", () => {
    expect(argvOf("gate run --note 'two words'")).toEqual(["gate", "run", "--note", "two words"]);
    expect(argvOf('gate "say \\"hi\\"" end')).toEqual(["gate", 'say "hi"', "end"]);
    expect(argvOf("gate '$HOME | *.ts'")).toEqual(["gate", "$HOME | *.ts"]);
    expect(argvOf("gate --x=''")).toEqual(["gate", "--x="]);
    expect(argvOf("gate ''")).toEqual(["gate", ""]);
    expect(argvOf("gate a'b'\"c\"d")).toEqual(["gate", "abcd"]);
  });

  it("treats backslashes like a shell", () => {
    expect(argvOf("gate two\\ words")).toEqual(["gate", "two words"]);
    expect(argvOf("gate \\$HOME")).toEqual(["gate", "$HOME"]);
    expect(argvOf('gate "a\\nb"')).toEqual(["gate", "a\\nb"]);
  });

  it("allows characters that a shell leaves alone", () => {
    expect(argvOf("/opt/tools/bin/gate --base=main a~b key:value @scope/pkg 100% !x")).toEqual([
      "/opt/tools/bin/gate",
      "--base=main",
      "a~b",
      "key:value",
      "@scope/pkg",
      "100%",
      "!x",
    ]);
  });

  it.each([
    ["gate run | tee out"],
    ["gate run && echo done"],
    ["gate run; echo done"],
    ["gate run > out.txt"],
    ["gate run < in.txt"],
    ["gate run &"],
    ["gate $(whoami)"],
    ["gate $HOME"],
    ["gate `whoami`"],
    ['gate "$HOME"'],
    ['gate "`whoami`"'],
    ["gate *.ts"],
    ["gate file?.ts"],
    ["gate [ab]"],
    ["gate {a,b}"],
    ["gate (sub)"],
    ["~/bin/gate run"],
    ["gate --dir=~/x"],
    ["gate a:~/x"],
    ["gate # comment"],
  ])("rejects shell syntax: %s", (line) => {
    expect(errorOf(line)).toMatch(/shell|expanded/);
  });

  it.each([
    ["FOO=bar entire review"],
    ["FOO= entire review"],
    ["_x1=a entire review"],
    ["FOO='a b' entire review"],
    ['FOO="a b" entire review'],
    ["FOO=bar"],
  ])("rejects a leading variable assignment: %s", (line) => {
    expect(errorOf(line)).toMatch(/sets a variable.*env /);
  });

  it.each([["! entire review"], ["if entire"], ["time entire review"], ["while true"], ["! "]])(
    "rejects a reserved word as the program: %s",
    (line) => {
      expect(errorOf(line)).toMatch(/shell syntax/);
    },
  );

  it("accepts quoted program names that only look like syntax", () => {
    expect(argvOf("'FOO=bar' run")).toEqual(["FOO=bar", "run"]);
    expect(argvOf("\\FOO=bar run")).toEqual(["FOO=bar", "run"]);
    expect(argvOf("F\\OO=bar run")).toEqual(["FOO=bar", "run"]);
    expect(argvOf("'!' run")).toEqual(["!", "run"]);
    expect(argvOf('"if" run')).toEqual(["if", "run"]);
    expect(argvOf("env FOO=bar entire review")).toEqual(["env", "FOO=bar", "entire", "review"]);
    expect(argvOf("gate ! if FOO=bar")).toEqual(["gate", "!", "if", "FOO=bar"]);
    expect(argvOf("1FOO=bar run")).toEqual(["1FOO=bar", "run"]);
  });

  it("rejects malformed and empty input", () => {
    expect(errorOf("")).toBe("Enter a command.");
    expect(errorOf("   ")).toBe("Enter a command.");
    expect(errorOf("gate 'open")).toMatch(/single quote/);
    expect(errorOf('gate "open')).toMatch(/double quote/);
    expect(errorOf("gate \\")).toMatch(/backslash/);
    expect(errorOf("gate\nrun")).toMatch(/single line/);
    expect(errorOf("gate \0")).toMatch(/NUL/);
    expect(errorOf("'' run")).toMatch(/program name/);
  });
});

describe("formatCommandLine", () => {
  it("leaves plain words unquoted", () => {
    expect(formatCommandLine(["entire", "review", "--profile", "quick"])).toBe(
      "entire review --profile quick",
    );
  });

  it("quotes words that need it", () => {
    expect(formatCommandLine(["gate", "two words", "", "it's", "$HOME", "~/x"])).toBe(
      "gate 'two words' '' 'it'\\''s' '$HOME' '~/x'",
    );
  });

  it("quotes a program name that a shell would read as syntax", () => {
    expect(formatCommandLine(["FOO=bar", "FOO=bar"])).toBe("'FOO=bar' FOO=bar");
    expect(formatCommandLine(["if", "if"])).toBe("'if' if");
    expect(formatCommandLine(["!", "!"])).toBe("'!' '!'");
  });

  it("round-trips through parseCommandLine", () => {
    const samples: string[][] = [
      ["gate"],
      ["gate", "run", "--note", "two words"],
      ["gate", "", "it's", "say \"hi\"", "back\\slash"],
      ["gate", "$HOME", "`x`", "a|b", "a;b", "*.ts", "{a,b}", "#hash", "~", "--d=~/x"],
      ["/tmp/example-repo/scripts/review-gate", "run", "--base", "0123abc"],
      ["gate", "tab\there", "ünïcödé", "emoji 🙂"],
      ["FOO=bar", "run"],
      ["!", "if", "time"],
    ];
    for (const argv of samples) {
      expect(argvOf(formatCommandLine(argv))).toEqual(argv);
    }
  });

  it("round-trips random argv", () => {
    const next = randomSource(42);
    const alphabet = "ab -_'\"\\$`|&;<>()*?[]{}~#!=:/.%@\t";
    for (let sample = 0; sample < 500; sample += 1) {
      const argv = Array.from({ length: 1 + next(5) }, () => randomText(next, alphabet, 8));
      if (argv[0] === "") argv[0] = "gate";
      expect(argvOf(formatCommandLine(argv))).toEqual(argv);
    }
  });
});

// The parser claims to read every accepted line exactly as a POSIX shell would. Check that claim
// against /bin/sh itself. Only lines the parser accepted reach the shell, and those contain no
// expansions or operators, so the shell only splits words and removes quotes.
describe.runIf(process.platform !== "win32")("agreement with /bin/sh", () => {
  let stubs: string;
  const shellEnv = () => ({ PATH: `${stubs}:/usr/bin:/bin`, LC_ALL: "C" });

  beforeAll(() => {
    stubs = mkdtempSync(path.join(tmpdir(), "paseo-entire-sh-"));
    // Programs that print the name they were run as and their arguments, NUL-separated.
    for (const name of ["gate", "FOO=bar", "if", "!", "time"]) {
      const stub = path.join(stubs, name);
      writeFileSync(stub, '#!/bin/sh\nprintf \'%s\\0\' "${0##*/}" "$@"\n');
      chmodSync(stub, 0o755);
    }
  });

  afterAll(() => {
    rmSync(stubs, { recursive: true, force: true });
  });

  /** The words a shell makes of `line` when it follows a command (`printf`). */
  function shellWords(line: string): string[] {
    const output = execFileSync("/bin/sh", ["-c", `printf '%s\\0' ${line}`], {
      encoding: "utf8",
      env: shellEnv(),
    });
    return output.split("\0").slice(0, -1);
  }

  /** The program a shell runs for `line`, and its arguments. */
  function shellRun(line: string): string[] {
    // The trailing `true` keeps a negated status (`! gate`) from failing the call.
    const output = execFileSync("/bin/sh", ["-c", `${line}\ntrue`], {
      encoding: "utf8",
      env: shellEnv(),
    });
    return output.split("\0").slice(0, -1);
  }

  it("splits accepted random lines like the shell", () => {
    const next = randomSource(7);
    const alphabet = "ab -_'\"\\=:.%@!~#\t";
    let compared = 0;
    for (let sample = 0; sample < 2000; sample += 1) {
      const line = `gate ${randomText(next, alphabet, 16)}`;
      const parsed = parseCommandLine(line);
      if (!parsed.ok) continue;
      compared += 1;
      expect(parsed.argv, line).toEqual(shellWords(line));
    }
    expect(compared).toBeGreaterThan(500);
  }, 60_000);

  it("splits formatted random argv like the shell", () => {
    const next = randomSource(11);
    const alphabet = "ab -_'\"\\$`|&;<>()*?[]{}~#!=:/.%@\t";
    for (let sample = 0; sample < 300; sample += 1) {
      const argv = ["gate", ...Array.from({ length: next(5) }, () => randomText(next, alphabet, 8))];
      const line = formatCommandLine(argv);
      expect(shellWords(line), line).toEqual(argv);
    }
  }, 60_000);

  it.each([
    ["gate run --note 'two words'", ["gate", "run", "--note", "two words"]],
    ["'FOO=bar' run", ["FOO=bar", "run"]],
    ["\\FOO=bar run", ["FOO=bar", "run"]],
    ["'if' run", ["if", "run"]],
    ["'!' run", ["!", "run"]],
    ["\\time run", ["time", "run"]],
  ])("runs the same program as the shell: %s", (line, expected) => {
    expect(argvOf(line)).toEqual(expected);
    expect(shellRun(line)).toEqual(expected);
  });

  it("rejects lines where the shell would not run the first word", () => {
    // A shell sets FOO for `gate` here instead of running a program called FOO=bar.
    expect(shellRun("FOO=bar gate run")).toEqual(["gate", "run"]);
    expect(parseCommandLine("FOO=bar gate run").ok).toBe(false);
    // `!` negates the pipeline's status; the shell runs `gate`.
    expect(shellRun("! gate run")).toEqual(["gate", "run"]);
    expect(parseCommandLine("! gate run").ok).toBe(false);
  });
});
