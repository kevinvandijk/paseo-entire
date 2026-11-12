import { describe, expect, it } from "vitest";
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
    expect(argvOf("/opt/tools/bin/gate --base=main a~b key:value @scope/pkg 100%")).toEqual([
      "/opt/tools/bin/gate",
      "--base=main",
      "a~b",
      "key:value",
      "@scope/pkg",
      "100%",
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

  it("round-trips through parseCommandLine", () => {
    const samples: string[][] = [
      ["gate"],
      ["gate", "run", "--note", "two words"],
      ["gate", "", "it's", "say \"hi\"", "back\\slash"],
      ["gate", "$HOME", "`x`", "a|b", "a;b", "*.ts", "{a,b}", "#hash", "~", "--d=~/x"],
      ["/tmp/example-repo/scripts/review-gate", "run", "--base", "0123abc"],
      ["gate", "tab\there", "ünïcödé", "emoji 🙂"],
    ];
    for (const argv of samples) {
      expect(argvOf(formatCommandLine(argv))).toEqual(argv);
    }
  });

  it("round-trips random argv", () => {
    const alphabet = "ab -_'\"\\$`|&;<>()*?[]{}~#=:/.%@\t";
    let seed = 42;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    for (let sample = 0; sample < 500; sample += 1) {
      const argv: string[] = [];
      const count = 1 + (next() % 5);
      for (let index = 0; index < count; index += 1) {
        let word = "";
        const length = next() % 8;
        for (let char = 0; char < length; char += 1) word += alphabet[next() % alphabet.length];
        argv.push(word);
      }
      if (argv[0] === "") argv[0] = "gate";
      expect(argvOf(formatCommandLine(argv))).toEqual(argv);
    }
  });
});
