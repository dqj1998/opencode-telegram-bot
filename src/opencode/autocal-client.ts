import { logger } from "../utils/logger.js";
import { createV2OpencodeClient } from "./v2/client.js";

export interface AutoCalProjectConnection {
  coordinatorUrl: string;
  projectAlias: string;
  token: string;
}

/**
 * An opt-in M0 connection through the coordinator, never directly to an executor.
 * The coordinator owns repository admission and lease recovery, not this client.
 */
export function createAutoCalProjectClient(connection: AutoCalProjectConnection) {
  const { projectAlias, token } = connection;
  const url = new URL(connection.coordinatorUrl);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error(
      "AutoCal requires a loopback HTTP coordinator origin without credentials or paths",
    );
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(projectAlias)) {
    throw new Error("Invalid AutoCal project alias");
  }
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new Error("AutoCal coordinator token must be a non-empty header-safe value");
  }
  const origin = url.origin;
  const transport = globalThis.fetch;
  const guardedFetch: typeof globalThis.fetch = async (input, init) => {
    try {
      const request = new Request(input, init);
      if (new URL(request.url).origin !== origin) {
        throw new Error("AutoCal request attempted to leave the coordinator origin");
      }
      request.headers.set("Authorization", `Bearer ${token}`);
      request.headers.set("X-AutoCal-Project", projectAlias);
      const response = await transport(
        new Request(request, {
          redirect: "error",
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]),
        }),
      );
      if (!response.ok) {
        logger.warn(`[AutoCal] Coordinator returned HTTP ${response.status} for ${projectAlias}`);
      }
      // The pinned SDK expects 200 for inbox admission; the gateway may forward 202.
      // Both acknowledge delivery only, never completion or permission to release.
      if (
        response.status === 202 &&
        request.method === "POST" &&
        /^\/api\/session\/[a-zA-Z0-9_-]+\/prompt$/.test(new URL(request.url).pathname)
      ) {
        return new Response(response.body, { status: 200, headers: response.headers });
      }
      if (
        response.status === 204 &&
        request.method === "POST" &&
        /^\/api\/session\/[a-zA-Z0-9_-]+\/interrupt$/.test(new URL(request.url).pathname)
      ) {
        // The adapter ignores the payload. Do not invent an "interrupted" result.
        return Response.json({});
      }
      return response;
    } catch (error) {
      logger.error(
        `[AutoCal] Coordinator request failed for ${projectAlias}; no executor fallback`,
      );
      throw error;
    }
  };
  return createV2OpencodeClient({ baseUrl: origin, fetch: guardedFetch });
}
