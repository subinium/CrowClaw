/**
 * Node-only helpers. Kept out of the package barrel so runtime-agnostic
 * consumers (gateway, Cloudflare Worker paths) never load node: built-ins.
 */
export { writeSecretAtomic, type WriteSecretAtomicOptions } from './atomic-secret-write.js';
