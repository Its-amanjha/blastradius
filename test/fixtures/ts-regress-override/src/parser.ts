/** Base class: subclasses override both methods. */
export abstract class Parser {
  abstract parse(text: string): number;

  abstract set(value: number): void;
}
