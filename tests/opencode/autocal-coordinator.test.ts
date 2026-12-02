import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, expect, it, vi } from "vitest";
import { createAutoCalProjectClient } from "../../src/opencode/autocal-client.js";
import { AutoCalController } from "../../src/autocal/controller.js";

vi.mock("../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const binary = process.env.AUTOCAL_M0_BINARY;
const token = "synthetic-coordinator-token-32-characters";
const executorPassword = "synthetic-executor-password";

function launch(config: string) {
  assert.isDefined(binary);
  const child = spawn(binary, ["m0", "coordinator", config], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let diagnostics = "";
  child.stderr.on("data", (chunk: Buffer) => {
    diagnostics = (diagnostics + chunk.toString()).slice(-8192);
  });
  let deadline: NodeJS.Timeout | undefined;
  const ready = new Promise<string>((resolve, reject) => {
    deadline = setTimeout(() => reject(new Error("Coordinator readiness timed out")), 5000);
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (!output.includes("\n")) return;
      try {
        const info: { status: string; address: string } = JSON.parse(output.split("\n")[0] ?? "");
        assert.equal(info.status, "listening");
        assert.match(info.address, /^127\.0\.0\.1:\d+$/);
        resolve(`http://${info.address}`);
      } catch (error) {
        reject(error);
      }
    });
    child.once("error", reject);
    child.once("exit", () =>
      reject(new Error(`Coordinator exited before readiness: ${diagnostics}`)),
    );
  }).finally(() => clearTimeout(deadline));
  return {
    ready,
    async stop(signal: NodeJS.Signals = "SIGTERM") {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      try {
        child.kill(signal);
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

it.skipIf(!binary)(
  "gates real SDK and automatic HTTP submissions, preserving blocks after crashes and lost replies",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "autocal-gateway-test-")));
    const project = join(root, "project");
    const other = join(root, "other");
    const lost = join(root, "lost");
    const alias = join(root, "alias");
    const config = join(root, "coordinator.json");
    const children: ReturnType<typeof launch>[] = [];
    let prompts = 0;
    let interrupts = 0;
    let requests = 0;
    let redirect = false;
    let redirectedRequests = 0;
    let loseResponse = false;
    let executorVersion = "2.4.3";
    let invalidTimeline = false;
    const serverErrors: unknown[] = [];
    const session = (id: string) => ({
      id,
      projectID: "project_demo",
      location: { directory: id === "ses_other" ? other : id === "ses_lost" ? lost : project },
      time: { created: 1, updated: 2 },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    async function upstream(request: IncomingMessage, response: ServerResponse) {
      requests++;
      assert.equal(
        request.headers.authorization,
        `Basic ${Buffer.from(`opencode:${executorPassword}`).toString("base64")}`,
      );
      assert.isUndefined(request.headers["x-autocal-project"]);
      if (request.url === "/api/info") {
        if (redirect) {
          response.writeHead(302, { Location: "/redirect-target" }).end();
        } else {
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify({ version: executorVersion, pid: process.pid }));
        }
        return;
      }
      if (request.url === "/redirect-target") {
        redirectedRequests++;
        response.writeHead(500).end();
        return;
      }
      if (request.url?.endsWith("/message?order=desc&limit=10")) {
        response.setHeader("Content-Type", "application/json");
        response.end(
          JSON.stringify({
            data: invalidTimeline
              ? "invalid"
              : [{ type: "assistant", content: [{ type: "text", text: "synthetic history" }] }],
          }),
        );
        return;
      }
      const match = /^\/api\/session\/(ses_[a-z]+)(\/prompt|\/interrupt)?$/.exec(request.url ?? "");
      assert.isNotNull(match);
      const id = match[1];
      assert.isDefined(id);
      if (request.method === "GET") {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ data: session(id) }));
        return;
      }
      if (match[2] === "/interrupt") {
        interrupts++;
        response.writeHead(204).end();
        return;
      }
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const payload: { text: string; delivery: string } = JSON.parse(body);
      assert.match(payload.text, /synthetic/);
      assert.equal(payload.delivery, "queue");
      prompts++;
      if (loseResponse) {
        request.socket.destroy();
      } else {
        response.writeHead(202, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ data: { id: `inbox_${prompts}` } }));
      }
    }
    const server = createServer((request, response) => {
      void upstream(request, response).catch((error: unknown) => {
        serverErrors.push(error);
        response.writeHead(500).end();
      });
    });
    try {
      await mkdir(join(project, ".git"), { recursive: true });
      await mkdir(join(other, ".git"), { recursive: true });
      await mkdir(join(lost, ".git"), { recursive: true });
      await symlink(project, alias);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const executor = {
        executor_url: `http://127.0.0.1:${address.port}`,
        executor_password: executorPassword,
      };
      await writeFile(
        config,
        JSON.stringify({
          execution_mode: "trusted-account",
          listen: "127.0.0.1:0",
          token,
          state_directory: join(root, "state"),
          projects: {
            demo: { ...executor, directory: project },
            alias: { ...executor, directory: alias },
            other: { ...executor, directory: other },
            lost: { ...executor, directory: lost },
          },
        }),
        { mode: 0o600 },
      );
      async function start() {
        const child = launch(config);
        children.push(child);
        return { child, url: await child.ready };
      }
      let gateway = await start();
      const call = (path: string, method = "POST", projectAlias = "demo", body?: object) =>
        fetch(`${gateway.url}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            "X-AutoCal-Project": projectAlias,
            "Content-Type": "application/json",
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(5000),
          redirect: "error",
        });
      const prompt = (projectAlias = "demo", sessionID = "ses_original") =>
        call(`/api/session/${sessionID}/prompt`, "POST", projectAlias, {
          text: "synthetic automatic prompt",
          delivery: "queue",
        });
      const sdk = (projectAlias = "demo", key = token) =>
        createAutoCalProjectClient({
          coordinatorUrl: gateway.url,
          projectAlias,
          token: key,
        });
      expect(
        (await sdk("demo", "invalid").session.get({ sessionID: "ses_original" })).error,
      ).toBeDefined();
      expect((await sdk("unknown").session.get({ sessionID: "ses_original" })).error).toBeDefined();
      expect((await call("/api/shell", "POST", "demo", {})).status).toBe(501);
      expect(
        (
          await call("/api/session/ses_original/prompt", "POST", "demo", {
            text: "synthetic",
            directory: other,
          })
        ).status,
      ).toBe(400);
      expect(requests).toBe(0);
      redirect = true;
      expect((await sdk().session.get({ sessionID: "ses_original" })).error).toBeDefined();
      expect(redirectedRequests).toBe(0);
      redirect = false;
      expect((await sdk().session.get({ sessionID: "ses_original" })).data).toMatchObject({
        id: "ses_original",
        directory: project,
      });
      expect((await prompt("demo", "ses_other")).status).toBe(409);
      expect(prompts).toBe(0);
      expect(await (await call("/autocal/readiness", "GET")).json()).toMatchObject({
        ready: true,
        protocol: "autocal-m0-read-v1",
        unlock_supported: false,
        blocked: false,
      });
      executorVersion = "unverified";
      expect((await call("/autocal/readiness", "GET")).status).toBe(502);
      executorVersion = "2.4.3";
      expect((await call("/api/session/ses_other/message", "GET")).status).toBe(409);
      expect((await call("/api/session/ses_original/message?limit=999", "GET")).status).toBe(400);
      expect((await call("/api/session/ses_original/message", "POST")).status).toBe(501);
      invalidTimeline = true;
      expect((await call("/api/session/ses_original/message", "GET")).status).toBe(502);
      invalidTimeline = false;

      const botController = new AutoCalController(
        {
          coordinatorUrl: gateway.url,
          coordinatorToken: token,
          projects: ["alias"],
          locale: "en",
          readOnly: true,
        },
        { project: "alias" },
        async () => {},
      );
      await botController.preflight();
      expect(await botController.handle("/sessions ses_second")).toContain(
        "Attached original session",
      );
      await botController.preflight();
      expect(await botController.handle("/history")).toContain("synthetic history");
      expect(await (await call("/autocal/repository", "GET")).json()).toMatchObject({
        blocked: false,
      });
      const [automatic, manual] = await Promise.all([
        prompt(),
        sdk("alias").session.promptAsync({
          sessionID: "ses_second",
          parts: [{ type: "text", text: "synthetic manual prompt" }],
        }),
      ]);
      expect([202, 409]).toContain(automatic.status);
      expect(Number(automatic.status === 202) + Number(manual.error === undefined)).toBe(1);
      expect(prompts).toBe(1);
      const beforeStop = (await (await call("/autocal/repository", "GET")).json()) as {
        run: { run_id: string };
      };
      expect(beforeStop).toMatchObject({
        blocked: true,
        release_supported: false,
        run: { phase: "NEEDS_REVIEW", reason: "submission_acknowledged_stop_unverified" },
      });
      expect(JSON.stringify(beforeStop)).not.toContain(token);
      expect((await call("/api/session/ses_original/interrupt")).status).toBe(204);
      expect(interrupts).toBe(1);
      expect((await prompt()).status).toBe(409);
      await gateway.child.stop("SIGKILL");
      gateway = await start();
      expect((await sdk().session.get({ sessionID: "ses_original" })).data?.id).toBe(
        "ses_original",
      );
      expect((await prompt("alias")).status).toBe(409);
      expect(prompts).toBe(1);
      expect(await (await call("/autocal/repository", "GET")).json()).toMatchObject({
        run: { run_id: beforeStop.run.run_id },
      });

      const manualFirst = await sdk("other").session.promptAsync({
        sessionID: "ses_other",
        parts: [{ type: "text", text: "synthetic manual first" }],
      });
      expect(manualFirst.error).toBeUndefined();
      expect(prompts).toBe(2);
      expect((await prompt("other", "ses_other")).status).toBe(409);

      loseResponse = true;
      expect((await prompt("lost", "ses_lost")).status).toBe(502);
      expect(prompts).toBe(3);
      expect(await (await call("/autocal/repository", "GET", "lost")).json()).toMatchObject({
        blocked: true,
        run: { phase: "NEEDS_REVIEW", reason: "submission_delivery_unknown" },
      });
      expect((await prompt("lost", "ses_lost")).status).toBe(409);
      await gateway.child.stop("SIGKILL");
      gateway = await start();
      expect((await prompt("lost", "ses_lost")).status).toBe(409);
      expect(prompts).toBe(3);
      expect(serverErrors).toEqual([]);
    } finally {
      try {
        for (const child of children) await child.stop();
      } finally {
        server.closeAllConnections();
        if (server.listening)
          await new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          );
        await rm(root, { recursive: true });
      }
    }
  },
  30000,
);
