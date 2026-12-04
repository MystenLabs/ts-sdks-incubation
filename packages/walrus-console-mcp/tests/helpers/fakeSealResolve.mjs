const FAKE = new URL("./fakeSealCryptoService.ts", import.meta.url).href;

export async function resolve(specifier, context, next) {
  const resolved = await next(specifier, context);
  return resolved.url.endsWith("/src/console/SealCryptoService.ts")
    ? { ...resolved, url: FAKE, shortCircuit: true }
    : resolved;
}
