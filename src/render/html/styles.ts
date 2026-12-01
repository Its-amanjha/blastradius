/**
 * Inline stylesheet. Kept in TypeScript so the report is one self-contained
 * file: no `<link>`, no web font, no url() reference of any kind.
 *
 * Dark is the default; `prefers-color-scheme: light` swaps the palette. The
 * layout collapses to one column at 900px and is still usable at 375px.
 */
export const STYLES = `
:root{
  color-scheme: dark light;
  --bg:#0b0e14; --panel:#121721; --panel-2:#161c28; --line:#222a38; --row:#1a2130;
  --ink:#e7ecf3; --dim:#8794a8;
  --changed:#ff9f45; --high:#ff5f6d; --med:#ffc857; --low:#8b96a8; --test:#4ade80;
  --changed-bg:#3a2410; --high-bg:#1a1015; --med-bg:#231c0d; --low-bg:#151a24; --test-bg:#0d2318;
  --note-bg:#2a1f0d; --note-border:#4a3512; --note-ink:#ffd79b;
  --edge:#4a5568; --guess-edge:#5a6478; --cmd-bg:#0a0d13; --cmd-ink:#a9e6c3;
}
@media (prefers-color-scheme: light){
  :root{
    color-scheme: light;
    --bg:#f5f7fa; --panel:#ffffff; --panel-2:#f0f3f8; --line:#dde3ec; --row:#eef1f6;
    --ink:#18202c; --dim:#5b6779;
    --changed:#b85c00; --high:#c62839; --med:#9a6b00; --low:#667085; --test:#15803d;
    --changed-bg:#fff1df; --high-bg:#fdecee; --med-bg:#fff7dd; --low-bg:#eef1f6; --test-bg:#e7f8ee;
    --note-bg:#fff7e6; --note-border:#e8c98a; --note-ink:#6b4a00;
    --edge:#94a1b5; --guess-edge:#a9b4c4; --cmd-bg:#f3f5f9; --cmd-ink:#166534;
  }
}
*{box-sizing:border-box}
body{
  margin:0;background:var(--bg);color:var(--ink);
  font:14px/1.5 ui-sans-serif,-apple-system,"Segoe UI",Roboto,sans-serif;
  -webkit-font-smoothing:antialiased;
}
.wrap{max-width:1180px;margin:0 auto;padding:28px 22px 60px}
.note{
  background:var(--note-bg);border:1px solid var(--note-border);color:var(--note-ink);
  border-radius:8px;padding:9px 13px;font-size:12.5px;margin-bottom:22px;
}
.note code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.bar{
  display:flex;align-items:center;gap:10px 14px;flex-wrap:wrap;
  border-bottom:1px solid var(--line);padding-bottom:14px;margin-bottom:18px;
}
.repo{font-weight:600;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;overflow-wrap:anywhere}
.sha{color:var(--dim);font-family:ui-monospace,monospace;font-size:12px;overflow-wrap:anywhere}
.pill{
  border:1px solid var(--line);background:var(--panel-2);color:var(--dim);
  border-radius:999px;padding:3px 10px;font-size:11.5px;white-space:nowrap;
}
h1{
  font-size:19px;margin:0 0 4px;font-weight:600;letter-spacing:-.01em;
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;line-height:1.45;overflow-wrap:anywhere;
}
.sub{color:var(--dim);font-size:13px;margin:0 0 22px;overflow-wrap:anywhere}
.cols{display:grid;grid-template-columns:1.35fr 1fr;gap:18px;align-items:start}
.cols>*{min-width:0}
.right{display:grid;gap:18px;min-width:0}
.right>*{min-width:0}
@media (max-width:900px){.cols{grid-template-columns:1fr}}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow:hidden;min-width:0}
.card h2{
  margin:0;padding:11px 15px;font-size:12px;font-weight:600;letter-spacing:.06em;
  text-transform:uppercase;color:var(--dim);border-bottom:1px solid var(--line);
}
.card.cantprove{border-color:var(--note-border)}
.chart-scroll{overflow-x:auto;overflow-y:hidden}
.chart-scroll.dense{max-height:640px;overflow:auto;border-bottom:1px solid var(--line)}
.chart-scroll.dense .chart{max-width:none}
.chart{display:block;width:100%;max-width:100%;height:auto}
.legend{display:flex;gap:12px 16px;flex-wrap:wrap;padding:0 15px 14px;font-size:11.5px;color:var(--dim)}
.legend span{display:inline-flex;align-items:center}
.legend i{display:inline-block;width:20px;height:0;border-top:2px solid;vertical-align:middle;margin-right:6px}
.legend i.guess{border-top-style:dashed;border-color:var(--guess-edge)}
.legend i.proven{border-color:var(--edge)}
.legend i.high{border-color:var(--high)}
.legend i.med{border-color:var(--med)}
.legend i.low{border-color:var(--low)}
.legend i.changed{border-color:var(--changed)}
.item{display:flex;gap:10px;padding:9px 15px;border-bottom:1px solid var(--row);font-size:13px}
.item:last-child{border-bottom:none}
.tag{
  flex:0 0 auto;font-size:10px;font-weight:700;letter-spacing:.05em;border-radius:4px;
  padding:2px 6px;height:19px;line-height:15px;margin-top:1px;
}
.t-high{background:var(--high-bg);color:var(--high);border:1px solid var(--high)}
.t-med{background:var(--med-bg);color:var(--med);border:1px solid var(--med)}
.t-low{background:var(--low-bg);color:var(--low);border:1px solid var(--low)}
.t-test{background:var(--test-bg);color:var(--test);border:1px solid var(--test)}
.t-coverage{background:var(--note-bg);color:var(--note-ink);border:1px solid var(--note-border)}
.runall{display:flex;align-items:flex-start;gap:8px;padding:12px 15px;border-bottom:1px solid var(--line)}
.runall .cmd{flex:1 1 auto;min-width:0;background:var(--cmd-bg);border:1px solid var(--line);border-radius:6px;padding:8px 10px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--cmd-ink);overflow-x:auto;white-space:pre}
.more-tests summary{cursor:pointer;padding:11px 15px;color:var(--dim);font-size:12px;border-bottom:1px solid var(--line)}
.more-tests[open] summary{border-bottom:1px solid var(--line)}
.nm{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--ink);overflow-wrap:anywhere}
.meta{color:var(--dim);font-size:12px;margin-top:1px;overflow-wrap:anywhere}
.why{color:var(--dim);font-size:11.5px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;margin-top:2px;overflow-wrap:anywhere}
.empty{padding:14px 15px;color:var(--dim);font-size:12.5px}
.cmd-row{display:flex;align-items:flex-start;gap:8px;padding:2px 15px 10px}
code.cmd{
  flex:1 1 auto;min-width:0;display:block;background:var(--cmd-bg);border:1px solid var(--line);
  border-radius:6px;padding:8px 10px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
  font-size:12px;color:var(--cmd-ink);overflow-x:auto;white-space:pre;
}
button.copy{
  flex:0 0 auto;background:var(--panel-2);color:var(--dim);border:1px solid var(--line);
  border-radius:6px;padding:7px 9px;font:inherit;font-size:11.5px;cursor:pointer;
}
button.copy:hover{color:var(--ink);border-color:var(--dim)}
.foot{padding:11px 15px;border-top:1px solid var(--line);color:var(--dim);font-size:11.5px}
.foot code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.chart .edge{fill:none;stroke:var(--edge);stroke-width:1.6}
.chart .edge.guess{stroke:var(--guess-edge);stroke-dasharray:5 4}
.chart .edge.risk-high{stroke:var(--high)}
.chart .edge.risk-med{stroke:var(--med)}
.chart .edge.risk-low{stroke:var(--low)}
.chart .arrow{stroke:none}
.chart .arrow.risk-high{fill:var(--high)}
.chart .arrow.risk-med{fill:var(--med)}
.chart .arrow.risk-low{fill:var(--low)}
.chart .ring-label{fill:var(--dim);font-size:10.5px;letter-spacing:1px;text-anchor:middle;opacity:.8}
.chart .node .box{fill:var(--panel-2);stroke:var(--low);stroke-width:1.3}
.chart .node.risk-high .box{fill:var(--high-bg);stroke:var(--high)}
.chart .node.risk-med .box{fill:var(--med-bg);stroke:var(--med)}
.chart .node.risk-low .box{fill:var(--low-bg);stroke:var(--low)}
.chart .node.changed .box{fill:var(--changed-bg);stroke:var(--changed);stroke-width:1.6}
.chart .node.guess .box{stroke-dasharray:5 4}
.chart .node .label{
  fill:var(--ink);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
  font-size:12px;text-anchor:middle;
}
.chart .node .sub{
  fill:var(--dim);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
  font-size:10px;text-anchor:middle;
}
.chart .node.risk-high .label{fill:var(--high)}
.chart .node.risk-med .label{fill:var(--med)}
.chart .node.risk-low .label{fill:var(--low)}
.chart .node.changed .label{fill:var(--changed)}
@media (max-width:520px){
  .wrap{padding:18px 12px 40px}
  h1{font-size:16px}
  .legend{gap:8px 10px}
  .tag{font-size:9px}
  .item{padding:8px 12px}
  .cmd-row{padding:2px 12px 10px}
}
`;
