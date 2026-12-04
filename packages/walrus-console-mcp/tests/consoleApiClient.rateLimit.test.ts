import { HttpClient, HttpClientResponse } from "@effect/platform";
import { Effect, Layer, Redacted } from "effect";
import { describe, expect, it } from "vitest";
import { ConsoleConfigTag } from "../src/config";
import { ConsoleApiClient } from "../src/console/ConsoleApiClient";
import type { BucketId } from "../src/console/types";

/**
 * Console rate-limits every request an API key makes (100 a minute on the free
 * plan, `api-keys.middleware.ts`) and says when to come back in Retry-After.
 * The bulk upload waits that long, so the generic error mapping has to carry it.
 */

function layerAnswering(response: () => Response) {
  const stub = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, response())),
  );
  return ConsoleApiClient.Default.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(ConsoleConfigTag, {
          apiKey: Redacted.make("hbr_test_key"),
          servicePrivateKey: Redacted.make(""),
          adminKey: Redacted.make(""),
          adminServicePrivateKey: Redacted.make(""),
          baseUrl: "https://api.example.test",
          webAccountAddress: "",
          keyAdminAddress: "",
        }),
        Layer.succeed(HttpClient.HttpClient, stub),
      ),
    ),
  );
}

const readBucket = (layer: Layer.Layer<ConsoleApiClient>) =>
  Effect.runPromise(
    ConsoleApiClient.pipe(
      Effect.flatMap((api) =>
        api.getBucketById("11111111-1111-4111-8111-111111111111" as BucketId),
      ),
      Effect.flip,
      Effect.provide(layer),
    ),
  ) as Promise<{ _tag: string; status?: number; code?: string; retryAfterSeconds?: number }>;

const tooMany = (headers: Record<string, string>) => () =>
  new Response(JSON.stringify({ error: "Rate limit exceeded.", code: "TooManyRequestsError" }), {
    status: 429,
    headers: { "content-type": "application/json", ...headers },
  });

describe("a rate-limited request", () => {
  it("carries Retry-After as retryAfterSeconds", async () => {
    const err = await readBucket(layerAnswering(tooMany({ "retry-after": "2" })));
    expect(err).toMatchObject({
      _tag: "ConsoleApiError",
      status: 429,
      code: "TooManyRequestsError",
      retryAfterSeconds: 2,
    });
  });

  it("leaves it unset without the header, rather than reading it as 0", async () => {
    const err = await readBucket(layerAnswering(tooMany({})));
    expect(err.retryAfterSeconds).toBeUndefined();
  });

  it("leaves it unset when the header is too large to be an exact number of seconds", async () => {
    const err = await readBucket(
      layerAnswering(tooMany({ "retry-after": "99999999999999999999" })),
    );
    expect(err.retryAfterSeconds).toBeUndefined();
  });
});
