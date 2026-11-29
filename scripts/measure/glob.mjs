// Dependency-free recursive glob matching (forward-slash patterns).
import fs from "node:fs";
import path from "node:path";

export function toPosix(p) {
  return p.split(path.sep).join("/");
}

export function globToRegExp(pattern) {
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(out + "$");
}

const compiled = new Map();
function matches(rel, pattern) {
  let re = compiled.get(pattern);
  if (!re) {
    re = globToRegExp(pattern);
    compiled.set(pattern, re);
  }
  return re.test(rel);
}

export function listFiles(root, include, exclude = []) {
  const found = [];
  function walk(dir) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".venv") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = toPosix(path.relative(root, full));
        if (include.some((p) => matches(rel, p)) && !exclude.some((p) => matches(rel, p))) {
          found.push(rel);
        }
      }
    }
  }
  walk(root);
  return found.sort();
}
