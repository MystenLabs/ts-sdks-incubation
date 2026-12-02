import { Effect } from "effect";

/**
 * Stands in for `src/console/SealCryptoService.ts` in a server a test spawns with
 * `fakeSealHook.mjs`: decrypt hands the downloaded bytes back as the plaintext. A
 * real decrypt needs Seal's key servers, which a test cannot reach.
 */
export class SealCryptoService extends Effect.Service<SealCryptoService>()("SealCryptoService", {
  succeed: {
    decrypt: (ciphertext: Uint8Array) =>
      Effect.succeed({ plaintext: ciphertext, authenticatedName: null, bound: false }),
  },
}) {}
