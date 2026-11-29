#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { runDoctor } from "./commands/doctor.js";

/** Exit codes (see README). Only TOOL_ERROR and OK are used in M0. */
const EXIT_OK = 0;
const EXIT_TOOL_ERROR = 3;

const COMMANDS = [
  ["changed", "[--since <ref>] [--lang ts|py|go|all] [--json] [--fail-on none|med|high] [--top N] [--runner-assist]", "what your uncommitted change affects"],
  ["uses", "<symbol|file:line> [--depth N] [--json]", "what depends on one symbol"],
  ["test", "[--dry-run] [--changed] [-- <runner args>]", "run only the affected tests"],
  ["report", "[--out blastradius-report.html]", "write the offline HTML chart"],
  ["map", "[--json]", "the whole dependency map"],
  ["doctor", "", "show the detected environment"],
] as const;

function readVersion(): string {
  const pkgUrl = new URL("../package.json", import.meta.url);
  const pkg = JSON.parse(readFileSync(pkgUrl, "utf8")) as { version?: unknown };
  return typeof pkg.version === "string" ? pkg.version : "0.0.0";
}

function helpText(): string {
  const width = Math.max(...COMMANDS.map(([name]) => name.length));
  const lines = COMMANDS.map(
    ([name, args, summary]) => `  br ${name.padEnd(width)}  ${summary}\n  ${" ".repeat(width + 5)}${args}`.trimEnd(),
  );
  return [
    "blastradius (alias: br) - tells you what your change affected",
    "",
    "Usage: br <command> [options]",
    "",
    "Commands:",
    ...lines,
    "",
    "Options:",
    "  -h, --help     show this help",
    "  -v, --version  print the version",
    "",
  ].join("\n");
}

async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
      allowPositionals: true,
      strict: false,
    });
  } catch (err) {
    process.stderr.write(`blastradius: ${(err as Error).message}\n`);
    return EXIT_TOOL_ERROR;
  }

  const { values, positionals } = parsed;
  const command = positionals[0];

  if (values.version === true && command === undefined) {
    process.stdout.write(`${readVersion()}\n`);
    return EXIT_OK;
  }
  if (command === undefined || values.help === true) {
    process.stdout.write(helpText());
    return EXIT_OK;
  }

  if (command === "doctor") {
    return runDoctor(positionals[1]);
  }

  if (COMMANDS.some(([name]) => name === command)) {
    process.stderr.write(`blastradius: '${command}' is not implemented yet (M0 skeleton).\n`);
    return EXIT_TOOL_ERROR;
  }

  process.stderr.write(`blastradius: unknown command '${command}'. Run 'br --help' for the list.\n`);
  return EXIT_TOOL_ERROR;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`blastradius: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = EXIT_TOOL_ERROR;
  },
);
