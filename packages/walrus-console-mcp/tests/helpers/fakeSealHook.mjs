// `node --import tsx --import <this file>`: resolve the server's SealCryptoService
// module to fakeSealCryptoService.ts.
import { register } from "node:module";

register("./fakeSealResolve.mjs", import.meta.url);
