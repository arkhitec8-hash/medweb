/** Thrown when input is malformed or nonsensical. Never caught inside the engine. */
export class DoseInputError extends Error {
  readonly code = "invalid_input" as const;
  constructor(message: string) {
    super(message);
    this.name = "DoseInputError";
  }
}

/** Thrown when a proposed dose is more than 5 minutes ahead of `now` (rule 6). */
export class FutureDatedError extends Error {
  readonly code = "future_dated" as const;
  constructor(message: string) {
    super(message);
    this.name = "FutureDatedError";
  }
}
