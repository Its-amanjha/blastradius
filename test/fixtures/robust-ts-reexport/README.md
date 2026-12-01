# robust-ts-reexport — `changed` drops dependents that only re-export

**Reproduces:** `br changed` reports fewer dependents than the graph it just built, when the
only path to a component is a re-export (`export … from`) barrel. Observed on a 41,678-file
TypeScript monorepo (MUI), where `br changed` and `br uses` both returned **0 affected** for the
`Button` component even though the package entry point re-exports it.

## Layout

```
src/Button/Button.js   export default function Button(props) { … }
src/Button/index.js    export { default } from "./Button";
src/index.js           export { default as Button } from "./Button";
src/App.js             import { Button } from "./index"; … Button({ children: "hi" })
```

## How to reproduce

```sh
cp -r test/fixtures/robust-ts-reexport /tmp/ts-reexport && cd /tmp/ts-reexport
git init -q && git add -A && git -c user.name=x -c user.email=x@y commit -qm fixture

br map --json          # the graph: Button/index.js and index.js import Button.js
br uses src/Button/Button.js --json
sed -i 's/return props.children;/return props.children ?? null;/' src/Button/Button.js
br changed --json
```

## Expected

`src/Button/Button.js` is imported by `src/Button/index.js`, which is imported by `src/index.js`.
A change to `Button` therefore reaches `Button/index.js`, `index.js` and `App.js` — which is
exactly what `br map` and `br uses` report. `br changed` should report at least the same
dependents as `br uses`, or say why it cannot.

## Actual

`br map --json` (edges only):

```
src/Button/index.js imports src/Button/Button.js resolved
src/App.js#App calls src/Button/Button.js#Button resolved
src/index.js imports src/Button/index.js resolved
src/App.js imports src/index.js resolved
```

`br uses src/Button/Button.js --json`:

```json
{
  "affected": [
    "src/Button/index.js (imports Button.js)",
    "src/index.js (imports index.js)",
    "src/App.js (imports index.js)"
  ],
  "unverified": [],
  "warnings": []
}
```

`br changed --json` after the one-line edit:

```json
{
  "changed": ["src/Button/Button.js#Button"],
  "affected": ["src/App.js#App (calls Button)"],
  "unverified": [],
  "warnings": []
}
```

```
1 file changed since HEAD
  src/Button/Button.js

Blast radius: 1 symbol across 1 file   [typescript]

  MED  App()  src/App.js:3  calls Button

Tests to run: 0 of 0

Can't prove (0)
```

The two re-export files are in the graph, are reported by `uses`, and are missing from
`changed` — with no entry under "Can't prove".

## Why it matters

A change to a component that consumers reach only through a barrel reports an empty blast
radius, so the tests to run and the risk ranking are empty too.
