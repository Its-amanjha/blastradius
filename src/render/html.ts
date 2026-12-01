import type { AffectedEntry, Report, TestEntry } from "../core/model.js";
import { renderChart } from "./html/chart.js";
import { escapeHtml } from "./html/escape.js";
import {
  compareAffected,
  compareStrings,
  confidenceLabel,
  formatDuration,
  formatNumber,
  repoName,
  symbolLabel,
  validatedLabel,
} from "./html/format.js";
import { STYLES } from "./html/styles.js";

/**
 * Renders a `Report` as one self-contained HTML document.
 *
 * Pure function: no I/O, no clock, no randomness, no network. Every string
 * originating in the report is escaped before interpolation; the only script
 * is the inline copy-button helper and the chart is SVG generated here.
 */

function plural(count: number, singular: string, pluralForm: string): string {
  return count === 1 ? singular : pluralForm;
}

function buildHeadline(report: Report): string {
  const depend = report.affected.length;
  const tests = report.tests.length;
  const unproven = report.unverified.length;
  const tail = `${depend} depend on it, ${tests} tests cover it, ${unproven} unproven`;

  const first = report.changed[0];
  if (first === undefined) return `You changed nothing — ${tail}`;

  const label = symbolLabel(first.symbol, first.kind);
  const more =
    report.changed.length > 1
      ? ` and ${report.changed.length - 1} more`
      : "";
  return `You changed ${label} in ${first.file}${more} — ${tail}`;
}

function renderLegend(): string {
  return [
    `<div class="legend">`,
    `<span><i class="proven"></i>proven link</span>`,
    `<span><i class="guess"></i>guess (name match / unknown)</span>`,
    `<span><i class="high"></i>high risk</span>`,
    `<span><i class="med"></i>medium</span>`,
    `<span><i class="low"></i>low</span>`,
    `<span><i class="changed"></i>changed</span>`,
    `</div>`,
  ].join("");
}

/** Tests rendered in full before the rest are collapsed. */
const VISIBLE_TESTS = 20;

function coverageTag(entry: TestEntry): string {
  return entry.sources.includes("coverage")
    ? `<span class="tag t-coverage">coverage</span>`
    : "";
}

function renderTest(entry: TestEntry, withCopy = true): string {
  const proven =
    entry.confidence === "resolved" || entry.confidence === "inferred";
  const tag = proven ? "TEST" : "GUESS";
  const tagClass = proven ? "t-test" : "t-low";
  const coverage = coverageTag(entry);

  const meta: string[] = [
    `${entry.reason} — ${confidenceLabel(entry.confidence)}`,
  ];
  const validated = validatedLabel(entry.validated);
  if (validated.length > 0) meta.push(validated);
  if (entry.validatedReason !== undefined) meta.push(entry.validatedReason);
  if (entry.note !== undefined) meta.push(entry.note);

  return [
    `<div class="item">`,
    `<span class="tag ${tagClass}">${tag}</span>`,
    coverage,
    `<div>`,
    `<div class="nm">${escapeHtml(entry.file)}</div>`,
    `<div class="meta">${escapeHtml(meta.join(" · "))}</div>`,
    `</div>`,
    `</div>`,
    withCopy
      ? `<div class="cmd-row">` +
        `<code class="cmd">${escapeHtml(entry.command)}</code>` +
        `<button class="copy" type="button" data-copy="${escapeHtml(entry.command)}" aria-label="${escapeHtml(`Copy command for ${entry.file}`)}">Copy</button>` +
        `</div>`
      : "",
  ].join("");
}

function renderRunAll(): string {
  return [
    `<div class="runall">`,
    `<code class="cmd">br test</code>`,
    `<button class="copy" type="button" data-copy="br test" aria-label="Copy command to run all selected tests">Copy</button>`,
    `</div>`,
  ].join("");
}

function renderTests(report: Report): string {
  const tests = [...report.tests].sort(
    (a, b) =>
      compareStrings(a.file, b.file) || compareStrings(a.command, b.command),
  );
  const total = formatNumber(report.stats.testsTotal);
  const heading = `Tests to run — ${tests.length} of ${total}`;
  const shown = tests.slice(0, VISIBLE_TESTS);
  const rest = tests.slice(VISIBLE_TESTS);
  const body =
    tests.length > 0
      ? [
          ...shown.map((test) => renderTest(test)),
          rest.length > 0
            ? `<details class="more-tests"><summary>${rest.length} more tests — show all</summary>` +
              rest.map((test) => renderTest(test, false)).join("") +
              `</details>`
            : "",
        ].join("")
      : `<div class="empty">No test files matched these changes.</div>`;

  return [
    `<section class="card">`,
    `<h2>${escapeHtml(heading)}</h2>`,
    tests.length > 0 ? renderRunAll() : "",
    body,
    `<div class="foot">Detected your runner automatically. One command runs the whole selected set.</div>`,
    `</section>`,
  ].join("");
}

function renderAffectedItem(entry: AffectedEntry): string {
  const tag =
    entry.risk === "high" ? "HIGH" : entry.risk === "med" ? "MED" : "LOW";
  const why: string[] = [entry.why];
  if (entry.via.length > 0) {
    const at =
      entry.viaAt === undefined
        ? ""
        : ` (${entry.viaAt.file}:${entry.viaAt.line})`;
    why.push(`reached by ${entry.via.join(", ")}${at}`);
  }
  why.push(`${entry.file}:${entry.line}`);
  why.push(`${entry.distance} ${plural(entry.distance, "hop", "hops")}`);
  why.push(confidenceLabel(entry.confidence));

  return [
    `<div class="item">`,
    `<span class="tag t-${entry.risk}">${tag}</span>`,
    `<div>`,
    `<div class="nm">${escapeHtml(symbolLabel(entry.symbol, entry.kind))}</div>`,
    `<div class="why">${escapeHtml(why.join(" · "))}</div>`,
    `</div>`,
    `</div>`,
  ].join("");
}

function renderAffected(report: Report): string {
  const affected = [...report.affected].sort(compareAffected);
  const body =
    affected.length > 0
      ? affected.map(renderAffectedItem).join("")
      : `<div class="empty">Nothing else depends on these symbols through the analysed graph.</div>`;

  return [
    `<section class="card">`,
    `<h2>Affected, by risk</h2>`,
    body,
    `</section>`,
  ].join("");
}

function renderUnverified(report: Report): string {
  const items = [...report.unverified].sort(
    (a, b) =>
      compareStrings(a.file, b.file) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      compareStrings(a.reason, b.reason),
  );
  const body =
    items.length > 0
      ? items
          .map((item) => {
            const where =
              item.line === undefined
                ? item.file
                : `${item.file}:${item.line}`;
            return [
              `<div class="item">`,
              `<span class="tag t-med">?</span>`,
              `<div>`,
              `<div class="nm">${escapeHtml(where)}</div>`,
              `<div class="why">${escapeHtml(item.reason)}</div>`,
              `</div>`,
              `</div>`,
            ].join("");
          })
          .join("")
      : `<div class="empty">Nothing was left unproven. That is a claim, not a guarantee.</div>`;

  return [
    `<section class="card cantprove">`,
    `<h2>Can't prove — check these by hand (${items.length})</h2>`,
    body,
    `<div class="foot">We list these instead of hiding them. A missed break is worse than a false alarm.</div>`,
    `</section>`,
  ].join("");
}

function renderWarnings(report: Report): string {
  if (report.warnings.length === 0) return "";
  const lines = report.warnings
    .map((warning) => escapeHtml(warning))
    .join("<br />");
  return `<div class="note"><strong>Warning:</strong> ${lines}</div>`;
}

/** Copy buttons are progressive enhancement; the commands stay visible as text. */
const COPY_SCRIPT = `<script>
(function () {
  function flash(button) {
    var previous = button.getAttribute("data-label") || button.textContent || "Copy";
    button.setAttribute("data-label", previous);
    button.textContent = "Copied";
    window.setTimeout(function () { button.textContent = previous; }, 1200);
  }
  function fallback(text, button) {
    var area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.select();
    try { document.execCommand("copy"); } catch (error) { /* clipboard unavailable */ }
    document.body.removeChild(area);
    flash(button);
  }
  function centreCharts() {
    var panels = document.querySelectorAll(".chart-scroll.dense");
    for (var i = 0; i < panels.length; i++) {
      var panel = panels[i];
      panel.scrollLeft = (panel.scrollWidth - panel.clientWidth) / 2;
      panel.scrollTop = (panel.scrollHeight - panel.clientHeight) / 2;
    }
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", centreCharts);
  } else {
    centreCharts();
  }
  document.addEventListener("click", function (event) {
    var target = event.target;
    if (!target || typeof target.closest !== "function") return;
    var button = target.closest("button.copy");
    if (!button) return;
    var text = button.getAttribute("data-copy") || "";
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(text).then(function () { flash(button); }, function () { fallback(text, button); });
    } else {
      fallback(text, button);
    }
  });
})();
</script>`;

export function renderHtml(report: Report): string {
  const chart = renderChart(report);
  const repo = repoName(report.source.root);
  const sha = report.source.sha ?? "no commit";
  const dirty = report.source.dirty ? "working tree dirty" : "clean";
  const languages =
    report.source.languages.length > 0
      ? report.source.languages.join(", ")
      : "none detected";
  const changedCount = report.changedFiles.length;
  const ref = report.source.ref.length > 0 ? report.source.ref : "HEAD";

  const hidden =
    chart.hidden > 0
      ? ` Showing ${chart.shown} of ${chart.total} affected nodes — ${chart.hidden} hidden to keep the chart readable.`
      : "";
  const denseHint = chart.dense
    ? " The chart is larger than this panel — scroll to pan."
    : "";

  const subline = [
    `${changedCount} changed ${plural(changedCount, "file", "files")} since ${ref}`,
    `${formatNumber(report.stats.symbols)} symbols`,
    `${languages}`,
  ].join(" · ");

  return [
    `<!DOCTYPE html>`,
    `<html lang="en">`,
    `<head>`,
    `<meta charset="utf-8" />`,
    `<meta name="viewport" content="width=device-width, initial-scale=1" />`,
    `<title>${escapeHtml(`blastradius report — ${repo}`)}</title>`,
    `<style>${STYLES}</style>`,
    `</head>`,
    `<body>`,
    `<div class="wrap">`,
    renderWarnings(report),
    `<div class="bar">`,
    `<span class="repo">${escapeHtml(repo)}</span>`,
    `<span class="sha">${escapeHtml(`${sha} · ${dirty}`)}</span>`,
    `<span class="pill">${formatNumber(report.stats.files)} files scanned</span>`,
    `<span class="pill">${formatNumber(report.stats.links)} links</span>`,
    `<span class="pill">${formatDuration(report.stats.ms)}</span>`,
    `<span class="pill">${escapeHtml(languages)}</span>`,
    `</div>`,
    `<h1>${escapeHtml(buildHeadline(report))}</h1>`,
    `<p class="sub">${escapeHtml(subline)}</p>`,
    `<div class="cols">`,
    `<section class="card chart-card">`,
    `<h2>Dependency chart</h2>`,
    `<div class="chart-scroll${chart.dense ? " dense" : ""}">${chart.svg}</div>`,
    renderLegend(),
    `<div class="foot">Arrow points at the thing being used. Closest ring = fewest steps from your edit.${escapeHtml(hidden + denseHint)}</div>`,
    `</section>`,
    `<div class="right">`,
    renderTests(report),
    renderAffected(report),
    renderUnverified(report),
    `</div>`,
    `</div>`,
    `</div>`,
    COPY_SCRIPT,
    `</body>`,
    `</html>`,
  ].join("\n");
}
