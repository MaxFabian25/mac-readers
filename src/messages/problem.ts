import { Schema } from "effect";

/** Why the reader stops before it reads anything. */
export class WillNotStart extends Schema.TaggedError<
  WillNotStart,
  { readonly brand: unique symbol }
>()("WillNotStart", { message: Schema.String }) {}
