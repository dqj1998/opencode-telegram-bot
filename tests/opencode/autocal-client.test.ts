import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { createAutoCalProjectClient } from "../../src/opencode/autocal-client.js";

vi.mock("../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const connection = {
  coordinatorUrl: "http://127.0.0.1:49375",
  projectAlias: "demo",
  token: "synthetic-m0-token",
};
const session = {
  id: "ses_original",
  projectID: "project_demo",
  location: { directory: "/synthetic/project" },
  time: { created: 1, updated: 2 },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AutoCal project connection", () => {
  it("uses the existing session and pins its project route for every request", async () => {
    const requests: Request[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (request: Request) => {
        requests.push(request);
        return Response.json({ data: session });
      }),
    );
    const options = { ...connection };
    const client = createAutoCalProjectClient(options);
    options.projectAlias = "different";
    options.coordinatorUrl = "http://127.0.0.1:9999";

    const result = await client.session.get({ sessionID: session.id });
    expect(result.error).toBeUndefined();
    expect(result.data).toMatchObject({ id: session.id, directory: session.location.directory });
    expect(requests).toHaveLength(1);
    const request = requests[0];
    assert.isDefined(request);
    expect(request.url).toBe(`${connection.coordinatorUrl}/api/session/${session.id}`);
    expect(request.headers.get("X-AutoCal-Project")).toBe("demo");
    expect(request.headers.get("Authorization")).toBe("Bearer synthetic-m0-token");
    expect(request.redirect).toBe("error");
  });

  it.each([401, 409, 503])("does not bypass or retry coordinator HTTP %i", async (status) => {
    const requests: Request[] = [];
    const transport = vi.fn(async (request: Request) => {
      requests.push(request);
      return Response.json({ error: "synthetic rejection" }, { status });
    });
    vi.stubGlobal("fetch", transport);
    const client = createAutoCalProjectClient(connection);
    const result = await client.session.promptAsync({
      sessionID: session.id,
      parts: [{ type: "text", text: "synthetic prompt" }],
    });
    expect(result.data).toBeUndefined();
    expect(result.error).toBeDefined();
    expect(transport).toHaveBeenCalledTimes(1);
    const request = requests[0];
    assert.isDefined(request);
    expect(request.url).toBe(`${connection.coordinatorUrl}/api/session/${session.id}/prompt`);
  });

  it("does not resubmit a prompt after a lost response", async () => {
    const transport = vi.fn(async () => {
      throw new Error("synthetic connection loss");
    });
    vi.stubGlobal("fetch", transport);
    const result = await createAutoCalProjectClient(connection).session.promptAsync({
      sessionID: session.id,
      parts: [{ type: "text", text: "synthetic prompt" }],
    });
    expect(result.error).toBeDefined();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("rejects remote origins and ambiguous route configuration before making requests", () => {
    for (const coordinatorUrl of [
      "http://example.test",
      "http://user:password@127.0.0.1:49375",
      "http://127.0.0.1:49375/other",
    ]) {
      expect(() => createAutoCalProjectClient({ ...connection, coordinatorUrl })).toThrow();
    }
    expect(() => createAutoCalProjectClient({ ...connection, projectAlias: "../demo" })).toThrow();
    expect(() => createAutoCalProjectClient({ ...connection, token: "" })).toThrow();
  });
});
