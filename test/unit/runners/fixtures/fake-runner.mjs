/**
 * Stand-in for a real test runner. It never runs project code: it records its argv and prints
 * canned output, so bin resolution, gating and output parsing can be tested without installs.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export function fakeMain(runner) {
  const args = process.argv.slice(2);
  const log = process.env.BR_FAKE_ARGV_LOG;
  if (log) appendFileSync(log, JSON.stringify({ runner, args, cwd: process.cwd() }) + "\n");

  if (process.env.BR_FAKE_FAIL === "1" && (args.includes("--list") || args.includes("related"))) {
    process.stderr.write("Error: fake runner could not load its config\n");
    process.exitCode = 1;
    return;
  }
  if (args.includes("--list")) {
    const total = process.env.BR_FAKE_LIST_TOTAL ?? "2";
    process.stdout.write(
      "Listing tests:\n" +
        "  [chromium] \u203a checkout.spec.ts:3:1 \u203a does a thing\n" +
        "  [chromium] \u203a checkout.spec.ts:9:1 \u203a does another\n" +
        `Total: ${total} tests in 1 file\n`,
    );
    return;
  }
  if (args.includes("--listTests")) {
    const files = (process.env.BR_FAKE_RELATED ?? "")
      .split(";")
      .filter(Boolean)
      .map((rel) => path.resolve(process.cwd(), rel));
    process.stdout.write(JSON.stringify(files) + "\n");
    return;
  }
  if (args.includes("related")) {
    const out = args.find((a) => a.startsWith("--outputFile="))?.slice("--outputFile=".length);
    const files = (process.env.BR_FAKE_RELATED ?? "")
      .split(";")
      .filter(Boolean)
      .map((rel) => path.resolve(process.cwd(), rel));
    if (out) {
      writeFileSync(out, JSON.stringify({ testResults: files.map((name) => ({ name, assertionResults: [] })) }));
    }
    return;
  }
  process.stdout.write(`${runner}: ok ${args.join(" ")}\n`);
}
