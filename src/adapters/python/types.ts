/**
 * Reading a Python annotation as a type fact: only what is literally written, never a guess.
 *
 * The adapter needs two things from an annotation: the class a name holds (`handlers: Registry`),
 * and the element class of a container (`handlers: dict[str, Handler]`, `items: list[Item]`).
 * Anything ambiguous (`Optional[...]`, a union, `Callable`, a type parameter that is not a dotted
 * name) returns null, and the caller falls back to "Can't prove".
 */

export type ContainerKind = "mapping" | "sequence";

export interface ContainerType {
  kind: ContainerKind;
  /** Key class text for a mapping (`str` for `dict[str, Handler]`), else null. */
  key: string | null;
  /** Element/value class text (`Handler` for `dict[str, Handler]`, `Item` for `list[Item]`). */
  element: string | null;
}

/**
 * `X | None` -> `X`; any other union -> null. Dropping `None` is not a guess: iterating or
 * subscripting a value that turned out to be `None` would raise, so `X` is the only live type.
 */
function withoutNone(text: string): string | null {
  if (!text.includes("|")) return text;
  const parts = text.split("|").map((part) => part.trim()).filter((part) => part.length > 0);
  const live = parts.filter((part) => part !== "None" && part !== "NoneType");
  return live.length === 1 ? live[0]! : null;
}

const MAPPINGS = new Set([
  "dict", "Dict", "defaultdict", "DefaultDict", "OrderedDict", "Counter",
  "Mapping", "MutableMapping", "MappingProxyType", "ChainMap", "WeakKeyDictionary",
  "WeakValueDictionary",
]);

const SEQUENCES = new Set([
  "list", "List", "set", "Set", "frozenset", "FrozenSet", "tuple", "Tuple", "deque", "Deque",
  "Sequence", "MutableSequence", "Iterable", "Iterator", "Collection", "Generator", "AsyncIterator",
  "AsyncIterable", "queue", "Queue", "LifoQueue",
]);

const UNWRAPPABLE = new Set([
  "Optional", "Final", "ClassVar", "Annotated", "Type", "Awaitable", "Coroutine",
]);

/** Last dotted component, so `typing.Dict` and `collections.abc.Mapping` both read as `Dict`. */
function bareName(text: string): string {
  const trimmed = text.trim();
  const idx = trimmed.lastIndexOf(".");
  return idx < 0 ? trimmed : trimmed.slice(idx + 1);
}

/** Split on top-level commas (`dict[str, tuple[int, Item]]` has two arguments). */
function splitArguments(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "[" || ch === "(") depth += 1;
    else if (ch === "]" || ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out.map((item) => item.trim()).filter((item) => item.length > 0);
}

/** `name[args]` split into its parts, or null when the text is not a subscripted type. */
function subscription(text: string): { name: string; args: string[] } | null {
  const trimmed = text.trim();
  const open = trimmed.indexOf("[");
  if (open < 0 || !trimmed.endsWith("]")) return null;
  const name = trimmed.slice(0, open).trim();
  if (name === "") return null;
  const inner = trimmed.slice(open + 1, -1);
  // Guard against `f(x)[0]`-shaped nonsense: the head must look like a type name.
  if (!/^[A-Za-z_][\w.]*$/.test(name)) return null;
  return { name: bareName(name), args: splitArguments(inner) };
}

/**
 * A dotted name that can be resolved (`Handler`, `handlers.Base`), or null.
 *
 * A generic instantiation keeps its class: `MultiDict[K, V]` is `MultiDict`, and `_Middlewares` is
 * `_Middlewares`. Type *aliases* are not followed (a name that turns out to be an alias simply
 * does not resolve to a class), so nothing is invented.
 */
function typeName(text: string): string | null {
  const trimmed = text.trim();
  const generic = subscription(trimmed);
  const head = generic === null ? trimmed : trimmed.slice(0, trimmed.indexOf("[")).trim();
  return /^[A-Za-z_][\w.]*$/.test(head) ? head : null;
}

/**
 * The container an annotation describes, or null.
 *
 * `dict[str, Handler]` -> mapping with key `str` and element `Handler`;
 * `list[Item]` -> sequence with element `Item`; `Optional[list[Item]]` -> the inner sequence;
 * `list[Item] | None` -> null (a union is not unwrapped: that would be a guess).
 */
export function containerType(text: string): ContainerType | null {
  const trimmed = withoutNone(text.trim());
  if (trimmed === null || trimmed === "") return null;
  const parsed = subscription(trimmed);
  if (parsed === null) return null;
  if (UNWRAPPABLE.has(parsed.name) && parsed.args.length === 1) return containerType(parsed.args[0]!);
  if (MAPPINGS.has(parsed.name)) {
    if (parsed.args.length === 1) return { kind: "mapping", key: null, element: typeName(parsed.args[0]!) };
    if (parsed.args.length === 2) {
      return { kind: "mapping", key: typeName(parsed.args[0]!), element: typeName(parsed.args[1]!) };
    }
    return null;
  }
  if (SEQUENCES.has(parsed.name)) {
    // `tuple[int, Item]` is a fixed-size tuple: the element is not one class, so it stays unknown.
    if (parsed.args.length !== 1) return null;
    return { kind: "sequence", key: null, element: typeName(parsed.args[0]!) };
  }
  return null;
}

/** A plain (non-container) annotation that names one type, or null. */
export function plainType(text: string, depth = 0): string | null {
  let raw = text.trim();
  // A string annotation (`"Info | None"`, unparsed with its quotes) reads like the bare one.
  if (/^(['"]).*\1$/.test(raw)) raw = raw.slice(1, -1).trim();
  const trimmed = withoutNone(raw);
  if (trimmed === null || trimmed === "") return null;
  const parsed = subscription(trimmed);
  if (parsed !== null) {
    // `Optional[Info]`, `Final[Info]`, `ClassVar[Info]` hold an `Info`.
    if (depth < 3 && INSTANCE_WRAPPERS.has(parsed.name) && parsed.args.length === 1) {
      return plainType(parsed.args[0]!, depth + 1);
    }
    return null;
  }
  return typeName(trimmed);
}

const INSTANCE_WRAPPERS = new Set(["Optional", "Final", "ClassVar"]);
