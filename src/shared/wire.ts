// Decoded input (JSON from the wire, another device or storage) before it is
// checked: its fields are read as unknown, so each one has to be looked at
// before it is used.

/** An object whose fields are not checked yet. */
export type Wire = { readonly [key: string]: unknown };

/** v as an object to read fields from (arrays included), or undefined when it is not one. */
export const asObj = (v: unknown): Wire | undefined => (v && typeof v === "object" ? (v as Wire) : undefined);
