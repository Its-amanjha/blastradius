/**
 * Entry points (brief §5) beyond the two fixture projects: traced and name-only routes, Django
 * `.as_view()`, Celery/Dramatiq tasks, Click/Typer, management commands, `[project.scripts]`,
 * `if __name__ == "__main__"` and the library-only `__all__` rule.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { pythonAdapter } from "../../../dist/adapters/python/index.js";
import {
  entryRows,
  makeContext,
  pythonFiles,
  pythonSkip,
  removeDir,
  tempDir,
  writeTree,
} from "./harness.mjs";

const skip = await pythonSkip();
const cleanups = [];
after(() => {
  for (const dir of cleanups) removeDir(dir);
});

async function entriesOf(files, pyproject) {
  const root = tempDir("br-py-entries-");
  const cacheDir = tempDir("br-py-entries-cache-");
  cleanups.push(root, cacheDir);
  const tree = { ...files };
  if (pyproject !== undefined) tree["pyproject.toml"] = pyproject;
  writeTree(root, tree);
  const refs = pythonFiles(root);
  const ctx = makeContext(root, cacheDir);
  await pythonAdapter.moduleGraph(refs, ctx);
  const graph = await pythonAdapter.resolveUses([], refs, ctx);
  return entryRows(graph);
}

test("routes: traced factory, name-only fallback, .route, @api_view", { skip }, async () => {
  const rows = await entriesOf({
    "app.py": [
      "from fastapi import FastAPI",
      "",
      "app = FastAPI()",
      "",
      "",
      "@app.get('/health')",
      "def health():",
      "    return 'ok'",
      "",
      "",
      "@app.route('/plain')",
      "def plain():",
      "    return 'x'",
      "",
      "",
      "@router.delete('/untraced')",
      "def untraced():",
      "    return 'y'",
      "",
    ].join("\n"),
    "views.py": [
      "from rest_framework.decorators import api_view",
      "",
      "",
      "@api_view(['GET'])",
      "def list_items(request):",
      "    return []",
      "",
    ].join("\n"),
    "urls.py": [
      "from django.urls import path",
      "from views2 import View",
      "",
      "urlpatterns = [path('view/', View.as_view())]",
      "",
    ].join("\n"),
    "views2.py": "class View:\n    def as_view(self):\n        return self\n",
  });

  assert.deepEqual(
    rows.map((e) => [e.id, e.kind, e.label, e.line]),
    [
      ["app.py#health", "route", "GET /health", 6],
      ["app.py#plain", "route", "ROUTE /plain", 11],
      ["app.py#untraced", "route", "DELETE /untraced", 16],
      ["views2.py#View", "route", "HTTP view /view/", 4],
      ["views.py#list_items", "route", "HTTP view list_items", 4],
    ].sort(),
  );
});

test("tasks: celery and dramatiq", { skip }, async () => {
  const rows = await entriesOf({
    "tasks.py": [
      "from celery import shared_task, app",
      "import dramatiq",
      "",
      "",
      "@shared_task",
      "def send():",
      "    return 1",
      "",
      "",
      "@app.task(bind=True)",
      "def bound(self):",
      "    return 2",
      "",
      "",
      "@dramatiq.actor",
      "def act():",
      "    return 3",
      "",
    ].join("\n"),
  });
  assert.deepEqual(
    rows.map((e) => [e.id, e.kind, e.label]),
    [
      ["tasks.py#send", "task", "celery task send"],
      ["tasks.py#bound", "task", "celery task bound"],
      ["tasks.py#act", "task", "dramatiq actor act"],
    ].sort(),
  );
});

test("cli: click, typer, management command, console script, main block", { skip }, async () => {
  const rows = await entriesOf(
    {
      "cli.py": [
        "import click",
        "import typer",
        "",
        "app = typer.Typer()",
        "",
        "",
        "@click.command()",
        "def click_cmd():",
        "    return 1",
        "",
        "",
        "@app.command()",
        "def typer_cmd():",
        "    return 2",
        "",
      ].join("\n"),
      "shop/__init__.py": "",
      "shop/console.py": "def main():\n    return 0\n",
      "shop/management/commands/cleanup.py": [
        "from django.core.management.base import BaseCommand",
        "",
        "",
        "class Command(BaseCommand):",
        "    def handle(self, *args, **options):",
        "        return None",
        "",
      ].join("\n"),
      "script.py": "def main():\n    return 0\n\n\nif __name__ == '__main__':\n    main()\n",
      "pkg/entry.py": "def main():\n    return 0\n\n\nif __name__ == '__main__':\n    main()\n",
      "pkg/__init__.py": "",
    },
    [
      "[project]",
      'name = "demo"',
      "",
      "[project.scripts]",
      'demo = "shop.console:main"',
      "",
    ].join("\n"),
  );

  assert.deepEqual(
    rows.map((e) => [e.id, e.kind, e.label]),
    [
      ["cli.py#click_cmd", "cli", "cli click_cmd"],
      ["cli.py#typer_cmd", "cli", "cli typer_cmd"],
      ["shop/console.py#main", "cli", "console script demo"],
      ["shop/management/commands/cleanup.py#Command", "cli", "management command cleanup"],
      ["script.py#main", "cli", "python -m script"],
      ["pkg/entry.py#main", "cli", "python -m pkg.entry"],
    ].sort(),
  );
  // `if __name__ == "__main__":` entries carry the line of the `if`, not of the function.
  const script = rows.find((e) => e.id === "script.py#main");
  assert.equal(script.line, 5);
});

test("public-api needs a library pyproject and an __all__ re-export", { skip }, async () => {
  const files = {
    "pkg/__init__.py": "from .core import run\n\n__all__ = ['run']\n",
    "pkg/core.py": "def run():\n    return 1\n",
  };
  const library = await entriesOf(files, '[project]\nname = "demo"\n');
  assert.deepEqual(
    library.map((e) => [e.id, e.kind, e.label]),
    [["pkg/core.py#run", "public-api", "pkg.run"]],
  );

  const app = await entriesOf(files);
  assert.deepEqual(app, []);
});
