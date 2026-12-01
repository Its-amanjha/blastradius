#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const commands = [
  ["changed", "[--since <ref>] [--lang ts|py|go|all] [--json] [--out <file>] [--fail-on none|med|high] [--top N] [--runner-assist]", "what your uncommitted change affects"],
  ["uses", "<symbol|file:line> [--depth N] [--json]", "what depends on one symbol"],
  ["test", "[--dry-run] [--changed] [-- <runner args>]", "run only the affected tests"],
  ["coverage", "collect [--lang ts|py|go]", "run tests and record coverage for future reports"],
  ["report", "[--out blastradius-report.html]", "write the offline HTML chart"],
  ["map", "[--json]", "the whole dependency map"],
  ["doctor", "[path]", "show the detected environment"],
] as const;

const bool = { type: "boolean" } as const;
const string = { type: "string" } as const;
const help = { type: "boolean", short: "h" } as const;

function helpText(): string {
  return [
    "blastradius (alias: br) - tells you what your change affected",
    "",
    "Usage: br <command> [options]",
    "",
    ...commands.map(([name, options, summary]) => `  br ${name} ${options}\n    ${summary}`),
    "",
    "  -h, --help     show this help",
    "  -v, --version  print the version",
    "",
    "Exit codes for changed:",
    "  --fail-on none (default) exits 0 after a successful analysis.",
    "  --fail-on high exits 2 for high risk, otherwise 0.",
    "  --fail-on med exits 2 for high risk, 1 for medium risk, otherwise 0.",
    "  Tool and argument errors exit 3.",
    "",
  ].join("\n");
}

function integer(flag: string, value?: string): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number)) {
    throw new Error(`--${flag} must be a non-negative integer.`);
  }
  return number;
}

function positionalCount(positionals: string[], min: number, max: number, command: string): void {
  if (positionals.length < min || positionals.length > max) {
    const usage = commands.find(([name]) => name === command)?.[1] ?? "";
    throw new Error(`Usage: br ${command} ${usage}`.trimEnd());
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  if ((command === "--version" || command === "-v") && !args.length) {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    process.stdout.write(pkg.version + "\n");
    return 0;
  }
  if (!command || (command === "--help" || command === "-h") && !args.length) {
    process.stdout.write(helpText());
    return 0;
  }
  const parse = <T extends Record<string, typeof bool | typeof string>>(options: T, input = args) =>
    parseArgs({ args: input, options: { ...options, help }, allowPositionals: true });
  const showHelp = (requested?: boolean): boolean => {
    if (requested) process.stdout.write(helpText());
    return requested === true;
  };

  switch (command) {
    case "changed": {
      const { values, positionals } = parse({ since: string, lang: string, json: bool, out: string,
        "fail-on": string, top: string, "runner-assist": bool });
      if (showHelp(values.help)) return 0;
      positionalCount(positionals, 0, 0, command);
      const { runChanged } = await import("./commands/changed.js");
      return runChanged({ since: values.since, language: values.lang, json: values.json, out: values.out,
        failOn: values["fail-on"], top: integer("top", values.top), runnerAssist: values["runner-assist"] });
    }
    case "uses": {
      const { values, positionals } = parse({ depth: string, json: bool });
      if (showHelp(values.help)) return 0;
      positionalCount(positionals, 1, 1, command);
      const { runUses } = await import("./commands/uses.js");
      return runUses(positionals[0]!, integer("depth", values.depth), values.json);
    }
    case "test": {
      const delimiter = args.indexOf("--");
      const { values, positionals } = parse({ "dry-run": bool, changed: bool },
        delimiter < 0 ? args : args.slice(0, delimiter));
      if (showHelp(values.help)) return 0;
      positionalCount(positionals, 0, 0, command);
      const { runTest } = await import("./commands/test.js");
      return runTest(values["dry-run"] === true, delimiter < 0 ? [] : args.slice(delimiter + 1));
    }
    case "coverage": {
      const { values, positionals } = parse({ lang: string });
      if (showHelp(values.help)) return 0;
      positionalCount(positionals, 1, 1, command);
      if (positionals[0] !== "collect") throw new Error("Usage: br coverage collect [--lang ts|py|go]");
      const { runCoverage } = await import("./commands/coverage.js");
      return runCoverage(values.lang);
    }
    case "report": {
      const { values, positionals } = parse({ out: string });
      if (showHelp(values.help)) return 0;
      positionalCount(positionals, 0, 0, command);
      const { runReport } = await import("./commands/report.js");
      return runReport(values.out);
    }
    case "map": {
      const { values, positionals } = parse({ json: bool });
      if (showHelp(values.help)) return 0;
      positionalCount(positionals, 0, 0, command);
      const { runMap } = await import("./commands/map.js");
      return runMap(values.json === true);
    }
    case "doctor": {
      const { values, positionals } = parse({});
      if (showHelp(values.help)) return 0;
      positionalCount(positionals, 0, 1, command);
      const { runDoctor } = await import("./commands/doctor.js");
      return runDoctor(positionals[0]);
    }
    default:
      throw new Error(`Unknown command or option '${command}'. Run 'br --help' for usage.`);
  }
}

main(process.argv.slice(2)).then(code => {
  process.exitCode = code;
}, (error: unknown) => {
  process.stderr.write(`blastradius: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 3;
});
