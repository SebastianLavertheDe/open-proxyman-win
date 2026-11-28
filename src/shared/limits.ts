// Shared body-size caps, imported by both the engine (node side) and the
// renderer. Values are cross-cutting invariants: every consumer must reference
// these constants instead of re-declaring its own copy.

/** Stored (decoded) body bytes kept per direction; larger bodies are still forwarded in full. */
export const MAX_STORED_BODY = 8 * 1024 * 1024 // 8 MiB

/** Total stored body bytes accumulated per transaction in the capture store. */
export const MAX_BODY_BYTES = 24 * 1024 * 1024 // 24 MiB
