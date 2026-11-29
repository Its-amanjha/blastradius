/**
 * Minimal JSX typings so this fixture type-checks with no @types/react installed
 * (the fixture must never need an install). Only the element names it uses are declared.
 */
declare namespace JSX {
  interface Element {
    readonly kind?: string;
  }
  interface IntrinsicElements {
    button: { onClick?: () => void; children?: unknown };
    div: { className?: string; children?: unknown };
  }
}
