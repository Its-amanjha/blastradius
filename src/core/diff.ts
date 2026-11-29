import type { FileDiff } from "./adapter.js";

/**
 * Parse `git diff -U0 --src-prefix=a/ --dst-prefix=b/` output into per-file hunks.
 * Pure: no I/O. Handles adds, deletes, renames, binary files, quoted (C-style) paths.
 */
export function parseUnifiedDiff(text: string): FileDiff[] {
  const out: FileDiff[] = [];
  let cur: (FileDiff & { _old?: string | null; _new?: string | null; _header?: string }) | null = null;

  const finish = (): void => {
    if (!cur) return;
    const oldPath = cur._old;
    const newPath = cur._new;
    let file = newPath ?? oldPath ?? headerPath(cur._header ?? "") ?? "";
    if (cur.status === "deleted") file = oldPath ?? file;
    const diff: FileDiff = { file, status: cur.status, hunks: cur.hunks };
    if (cur.status === "renamed" && cur.oldFile) diff.oldFile = cur.oldFile;
    if (file) out.push(diff);
    cur = null;
  };

  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      finish();
      cur = { file: "", status: "modified", hunks: [], _header: line.slice("diff --git ".length) };
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("new file mode")) cur.status = "added";
    else if (line.startsWith("deleted file mode")) cur.status = "deleted";
    else if (line.startsWith("rename from ")) {
      cur.status = "renamed";
      cur.oldFile = unquote(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      cur.status = "renamed";
      cur._new = unquote(line.slice("rename to ".length));
    } else if (line.startsWith("--- ")) {
      cur._old = stripPrefix(unquote(line.slice(4).replace(/\t$/, "")), "a/");
    } else if (line.startsWith("+++ ")) {
      cur._new = stripPrefix(unquote(line.slice(4).replace(/\t$/, "")), "b/");
    } else if (line.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (m) {
        cur.hunks.push({
          oldStart: Number(m[1]),
          oldLines: m[2] === undefined ? 1 : Number(m[2]),
          newStart: Number(m[3]),
          newLines: m[4] === undefined ? 1 : Number(m[4]),
        });
      }
    }
  }
  finish();
  return out;
}

function stripPrefix(p: string, prefix: string): string | null {
  if (p === "/dev/null") return null;
  return p.startsWith(prefix) ? p.slice(prefix.length) : p;
}

/** For header-only entries (binary, mode change): "a/P b/P" where both halves match. */
function headerPath(header: string): string | null {
  if (header.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*")/.exec(header);
    return m?.[1] ? stripPrefix(unquote(m[1]), "a/") : null;
  }
  const half = (header.length - 1) / 2;
  if (Number.isInteger(half) && header[half] === " ") {
    const a = header.slice(0, half);
    const b = header.slice(half + 1);
    if (a.startsWith("a/") && b.startsWith("b/") && a.slice(2) === b.slice(2)) return a.slice(2);
  }
  return null;
}

/** Undo git's C-style quoting ("path\twith\303\251"). Unquoted input is returned as is. */
export function unquote(s: string): string {
  if (!(s.length >= 2 && s.startsWith('"') && s.endsWith('"'))) return s;
  const body = s.slice(1, -1);
  const bytes: number[] = [];
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = body[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      const oct = body.slice(i + 1, i + 4);
      bytes.push(parseInt(oct, 8));
      i += 3;
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}
