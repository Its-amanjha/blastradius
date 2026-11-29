import type { AffectedEntry, Report, Risk } from "../../core/model.js";
import { escapeHtml } from "./escape.js";
import { compareAffected, symbolLabel } from "./format.js";

/**
 * Deterministic, server-side SVG chart.
 *
 * Changed symbols sit in the centre. Affected nodes sit on concentric rings by
 * hop distance; each node is joined to its `parent`. Nothing here uses the
 * clock, randomness or the host locale, so the same report always produces the
 * same string.
 */

const MAX_NODES = 60;
const NODE_W = 156;
const NODE_H = 44;
const CHANGED_W = 184;
const CHANGED_H = 50;
const RING_GAP = 120;
const CENTRE_SPACING = 210;
const PADDING = 26;

type NodeRisk = Risk | "changed";

interface Point {
  x: number;
  y: number;
}

interface LayoutNode {
  id: string;
  label: string;
  sub: string;
  x: number;
  y: number;
  w: number;
  h: number;
  risk: NodeRisk;
  guess: boolean;
}

export interface ChartResult {
  svg: string;
  shown: number;
  total: number;
  hidden: number;
  /** True when the chart is rendered at natural size inside a scroll panel. */
  dense: boolean;
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}\u2026` : value;
}

/**
 * Picks the nodes to draw: affected entries in risk order, together with the
 * ancestor chain each one needs, so every drawn node can be connected to its
 * parent. Stops at MAX_NODES; the rest are reported as hidden.
 */
function selectAffected(report: Report): AffectedEntry[] {
  const changedIds = new Set(report.changed.map((entry) => entry.id));
  const byId = new Map<string, AffectedEntry>();
  const sorted = [...report.affected].sort(compareAffected);
  for (const entry of sorted) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry);
  }

  const chosen: AffectedEntry[] = [];
  const chosenIds = new Set<string>();

  for (const entry of sorted) {
    if (chosenIds.has(entry.id) || changedIds.has(entry.id)) continue;

    const chain: AffectedEntry[] = [];
    const seen = new Set<string>();
    let cursor: AffectedEntry | undefined = entry;
    while (
      cursor !== undefined &&
      !changedIds.has(cursor.id) &&
      !chosenIds.has(cursor.id) &&
      !seen.has(cursor.id)
    ) {
      seen.add(cursor.id);
      chain.push(cursor);
      if (cursor.parent === cursor.id) break;
      cursor = byId.get(cursor.parent);
    }

    if (chosen.length + chain.length > MAX_NODES) continue;
    for (const node of chain) {
      if (chosenIds.has(node.id)) continue;
      chosenIds.add(node.id);
      chosen.push(node);
    }
  }

  return chosen;
}

function boundaryPoint(node: LayoutNode, dx: number, dy: number): Point {
  const halfW = node.w / 2;
  const halfH = node.h / 2;
  if (dx === 0 && dy === 0) return { x: node.x, y: node.y };
  const scale = 1 / Math.max(Math.abs(dx) / halfW, Math.abs(dy) / halfH);
  return { x: node.x + dx * scale, y: node.y + dy * scale };
}

function nodeMarkup(node: LayoutNode): string {
  const classes = ["node", `risk-${node.risk}`];
  if (node.risk === "changed") classes.push("changed");
  if (node.guess) classes.push("guess");
  const maxLabel = node.risk === "changed" ? 24 : 20;
  const label = truncate(node.label, maxLabel);
  const sub = truncate(node.sub, 27);
  return [
    `<g class="${classes.join(" ")}" transform="translate(${round(node.x)} ${round(node.y)})">`,
    `<rect class="box" x="${round(-node.w / 2)}" y="${round(-node.h / 2)}" width="${node.w}" height="${node.h}" rx="9" />`,
    `<text class="label" x="0" y="-2">${escapeHtml(label)}</text>`,
    `<text class="sub" x="0" y="14">${escapeHtml(sub)}</text>`,
    `</g>`,
  ].join("");
}

export function renderChart(report: Report): ChartResult {
  const selected = selectAffected(report);

  const centres: LayoutNode[] = report.changed.map((entry, index) => ({
    id: entry.id,
    label: symbolLabel(entry.symbol, entry.kind),
    sub: `${entry.file}:${entry.line} · changed`,
    x:
      report.changed.length === 1
        ? 0
        : (index - (report.changed.length - 1) / 2) * CENTRE_SPACING,
    y: 0,
    w: CHANGED_W,
    h: CHANGED_H,
    risk: "changed",
    guess: false,
  }));

  if (centres.length === 0) {
    centres.push({
      id: "__change__",
      label: "your change",
      sub: "no changed symbol",
      x: 0,
      y: 0,
      w: CHANGED_W,
      h: CHANGED_H,
      risk: "changed",
      guess: false,
    });
  }

  const groups = new Map<number, AffectedEntry[]>();
  for (const entry of selected) {
    const distance = Math.max(1, Math.floor(entry.distance));
    const list = groups.get(distance);
    if (list === undefined) groups.set(distance, [entry]);
    else list.push(entry);
  }

  const distances = [...groups.keys()].sort((a, b) => a - b);
  const ringLabels: Array<{ text: string; y: number }> = [];
  const nodes: LayoutNode[] = [];
  let previousRadius =
    centres.length === 1
      ? 120
      : ((centres.length - 1) / 2) * CENTRE_SPACING + 130;

  for (const distance of distances) {
    const list = groups.get(distance);
    if (list === undefined || list.length === 0) continue;
    const count = list.length;
    const needed = (count * (NODE_W + 24)) / (2 * Math.PI);
    const radius = Math.max(
      previousRadius + RING_GAP,
      160 + (distance - 1) * RING_GAP,
      needed,
    );
    // Small rings start horizontally so the chart stays wide rather than tall.
    // Rings of four or more straddle the top, leaving room for the ring label.
    const start = count >= 4 ? -Math.PI / 2 + Math.PI / count : 0;

    list.forEach((entry, index) => {
      const angle = start + (2 * Math.PI * index) / count;
      nodes.push({
        id: entry.id,
        label: symbolLabel(entry.symbol, entry.kind),
        sub: `${entry.file}:${entry.line} · ${entry.risk}`,
        x: Math.cos(angle) * radius,
        y: Math.sin(angle) * radius,
        w: NODE_W,
        h: NODE_H,
        risk: entry.risk,
        guess: !(
          entry.confidence === "resolved" || entry.confidence === "inferred"
        ),
      });
    });

    ringLabels.push({
      text: `${distance} HOP${distance === 1 ? "" : "S"} AWAY`,
      y: -(radius + 12),
    });
    previousRadius = radius;
  }

  const byId = new Map<string, LayoutNode>();
  for (const node of centres) {
    if (!byId.has(node.id)) byId.set(node.id, node);
  }
  for (const node of nodes) {
    if (!byId.has(node.id)) byId.set(node.id, node);
  }
  const fallback = centres[0] as LayoutNode;

  const edges: string[] = [];
  for (const entry of selected) {
    const from = byId.get(entry.id);
    if (from === undefined) continue;
    const to = byId.get(entry.parent) ?? fallback;
    if (to === from) continue;

    const dx = to.x - from.x;
    const dy = to.y - from.y;
    if (dx === 0 && dy === 0) continue;

    const start = boundaryPoint(from, dx, dy);
    const end = boundaryPoint(to, -dx, -dy);
    const length = Math.hypot(end.x - start.x, end.y - start.y);
    if (length === 0) continue;

    const ux = (end.x - start.x) / length;
    const uy = (end.y - start.y) / length;
    const baseX = end.x - ux * 10;
    const baseY = end.y - uy * 10;
    const sideX = -uy * 4.5;
    const sideY = ux * 4.5;
    const solid =
      entry.confidence === "resolved" || entry.confidence === "inferred";
    const classes = ["edge", `risk-${entry.risk}`];
    if (!solid) classes.push("guess");

    edges.push(
      `<line class="${classes.join(" ")}" x1="${round(start.x)}" y1="${round(start.y)}" x2="${round(end.x)}" y2="${round(end.y)}" />`,
      `<polygon class="arrow risk-${entry.risk}" points="${round(end.x)},${round(end.y)} ${round(baseX + sideX)},${round(baseY + sideY)} ${round(baseX - sideX)},${round(baseY - sideY)}" />`,
    );
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of [...centres, ...nodes]) {
    minX = Math.min(minX, node.x - node.w / 2);
    minY = Math.min(minY, node.y - node.h / 2);
    maxX = Math.max(maxX, node.x + node.w / 2);
    maxY = Math.max(maxY, node.y + node.h / 2);
  }
  for (const label of ringLabels) {
    minY = Math.min(minY, label.y - 18);
  }

  const naturalWidth = maxX - minX + PADDING * 2;
  const viewBox = [
    round(minX - PADDING),
    round(minY - PADDING),
    round(naturalWidth),
    round(maxY - minY + PADDING * 2),
  ].join(" ");

  // A crowded ring cannot shrink to a card width and stay readable. Above a
  // small threshold the SVG keeps its natural width and the caller scrolls it.
  const dense = centres.length + nodes.length > 18;
  const sizeStyle = dense
    ? ` style="min-width:${Math.round(naturalWidth)}px"`
    : "";

  const svg = [
    `<svg class="chart" viewBox="${viewBox}"${sizeStyle} role="img" aria-label="Dependency chart of the changed symbols">`,
    `<g class="edges">${edges.join("")}</g>`,
    `<g class="rings">${ringLabels
      .map(
        (label) =>
          `<text class="ring-label" x="0" y="${round(label.y)}">${escapeHtml(label.text)}</text>`,
      )
      .join("")}</g>`,
    `<g class="nodes">${nodes.map(nodeMarkup).join("")}${centres
      .map(nodeMarkup)
      .join("")}</g>`,
    `</svg>`,
  ].join("");

  return {
    svg,
    shown: selected.length,
    total: report.affected.length,
    hidden: Math.max(0, report.affected.length - selected.length),
    dense,
  };
}
