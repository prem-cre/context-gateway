/** The caller's request is malformed or does not follow the ontology. Maps to HTTP 400. */
export class InvalidRequest extends Error {}
/** A source system failed or timed out. The gateway fails closed and says "unavailable". */
export class ModuleError extends Error {}
