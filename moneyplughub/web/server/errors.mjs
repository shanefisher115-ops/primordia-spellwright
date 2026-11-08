// Errors shared by every store implementation (SQLite in store.mjs, D1 in store-d1.mjs).
export class ConflictError extends Error {}
