import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutoCalController } from "../../src/autocal/controller.js";
import { createAutoCalBot } from "../../src/autocal/bot.js";
import {
  acquirePollingLease,
  readAutoCalConfig,
  selectionStore,
  submissionGuard,
  acceptanceGuard,
} from "../../src/autocal/runtime.js";

vi.mock("../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

afterEach(() => vi.unstubAllGlobals());

const options = {
  coordinatorUrl: "http://127.0.0.1:41234",
  coordinatorToken: "synthetic-coordinator-token-32-characters",
  projects: ["demo", "other"],
  locale: "en" as const,
  readOnly: false,
};

describe("independent AutoCal M0 Bot", () => {
  it.each([200, 202])(
    "authenticates updates, attaches the original session, and handles HTTP %i without retries",
    async (status) => {
      let loseResponse = false;
      const requests: Request[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const request = new Request(input, init);
          requests.push(request);
          expect(request.headers.get("authorization")).toBe(`Bearer ${options.coordinatorToken}`);
          expect(request.headers.get("x-autocal-project")).toBe("demo");
          expect(request.redirect).toBe("error");
          if (request.url.endsWith("/autocal/readiness")) {
            return Response.json({
              protocol: "autocal-m0-supervised-v1",
              ready: true,
              unlock_supported: false,
              supervised_continuation: true,
            });
          }
          if (request.url.endsWith("/autocal/repository")) {
            return Response.json({ blocked: true, clock_faulted: false });
          }
          if (request.url.endsWith("/prompt")) {
            expect(await request.json()).toEqual({ text: "synthetic continue", delivery: "queue" });
            if (loseResponse) throw new Error("synthetic response lost");
            return Response.json({ data: { id: "inbox_original" } }, { status });
          }
          if (request.url.endsWith("/interrupt")) return new Response(null, { status: 204 });
          expect(request.url).toBe(`${options.coordinatorUrl}/api/session/ses_original`);
          return Response.json({
            data: {
              id: "ses_original",
              projectID: "project_demo",
              location: { directory: "/synthetic/project" },
              time: { created: 1, updated: 2 },
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            },
          });
        }),
      );
      const save = vi.fn(async () => {});
      const mutable = { ...options, projects: [...options.projects] };
      const controller = new AutoCalController(mutable, { project: "demo" }, save);
      mutable.coordinatorUrl = "http://example.test";
      mutable.coordinatorToken = "changed";
      const bot = createAutoCalBot("123:synthetic", 42, controller, "en", {
        botInfo: {
          id: 123,
          is_bot: true,
          first_name: "Synthetic",
          username: "synthetic_bot",
          can_join_groups: false,
          can_read_all_group_messages: false,
          supports_inline_queries: false,
          can_connect_to_business: false,
          has_main_web_app: false,
          has_topics_enabled: false,
          allows_users_to_create_topics: false,
          can_manage_bots: false,
          supports_join_request_queries: false,
        },
      });
      const replies: string[] = [];
      bot.api.config.use(async (_previous, method, payload) => {
        expect(method).toBe("sendMessage");
        const message = payload as { text: string; chat_id: number };
        expect(message.chat_id).toBe(42);
        replies.push(message.text);
        return { ok: true, result: { message_id: replies.length } } as never;
      });
      let updateId = 0;
      const update = (text: string, user = 42, group = false) =>
        bot.handleUpdate({
          update_id: ++updateId,
          message: {
            message_id: updateId,
            date: 1,
            from: { id: user, is_bot: false, first_name: "Test" },
            chat: group
              ? { id: -100, type: "group", title: "Synthetic" }
              : { id: user, type: "private", first_name: "Test" },
            text,
          },
        });
      await update("synthetic continue", 99);
      await update("synthetic continue", 42, true);
      expect(requests).toHaveLength(0);
      expect(replies).toHaveLength(0);
      await update("synthetic continue");
      expect(requests).toHaveLength(0);
      await update("/sessions@synthetic_bot ses_original");
      expect(save).toHaveBeenLastCalledWith({ project: "demo", session: "ses_original" });
      await update("synthetic continue");
      expect(replies.at(-1)).toContain("Completion is NOT verified");
      loseResponse = true;
      await update("synthetic continue");
      expect(replies.at(-1)).toContain("Do not resend");
      expect(requests.filter((request) => request.url.endsWith("/prompt"))).toHaveLength(2);
      await update("/abort");
      expect(replies.at(-1)).toContain("Stop is NOT verified");
      await update("/status");
      expect(replies.at(-1)).toContain("blocked");
      await update("/projects other");
      await update("synthetic continue");
      expect(replies.at(-1)).toContain("Attach an existing session");
    },
  );

  it("reports a foreign or sandbox session separately from missing or unreachable state", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/api/session/ses_sandbox")) {
          return Response.json(
            { error: "session does not belong to the selected project" },
            { status: 409 },
          );
        }
        if (request.url.endsWith("/api/session/ses_missing")) {
          return Response.json({ error: "session not found" }, { status: 404 });
        }
        return new Response(null, { status: 502 });
      }),
    );
    const controller = new AutoCalController(options, { project: "demo" }, vi.fn());
    expect(await controller.handle("/sessions ses_sandbox")).toContain(
      "another project or a per-run sandbox",
    );
    expect(await controller.handle("/sessions ses_missing")).toContain("No such session");
    expect(await controller.handle("/sessions ses_unreachable")).toContain(
      "Could not verify coordinator/session state",
    );
  });

  it.skipIf(process.platform === "win32")(
    "persists selection privately and refuses corrupt recovery/configuration",
    async () => {
      const root = await mkdtemp(join(process.cwd(), ".autocal-state-test-"));
      try {
        const state = join(root, "state");
        const store = await selectionStore(state, "demo");
        await store.save({ project: "other", session: "ses_original" });
        expect((await selectionStore(state, "demo")).selection).toEqual({
          project: "other",
          session: "ses_original",
        });
        expect((await stat(join(state, "selection.json"))).mode & 0o077).toBe(0);
        expect(await readFile(join(state, "selection.json"), "utf8")).not.toContain("token");
        await writeFile(join(state, "selection.json"), "{corrupt");
        await expect(selectionStore(state, "demo")).rejects.toThrow("refusing startup");
        const config = join(root, "config.json");
        await writeFile(
          config,
          JSON.stringify({
            ...options,
            readOnly: true,
            botToken: "123:synthetic",
            allowedUserId: 42,
            stateDirectory: state,
          }),
          { mode: 0o600 },
        );
        expect((await readAutoCalConfig(config)).allowedUserId).toBe(42);
        const supervised = JSON.parse(await readFile(config, "utf8")) as Record<string, unknown>;
        supervised.readOnly = false;
        await writeFile(config, JSON.stringify(supervised));
        await expect(readAutoCalConfig(config)).rejects.toThrow("one-shot");
        supervised.submissionPermit = {
          project: "demo",
          session: "ses_original",
          text: "approved synthetic continuation",
          approvalDirectory: root,
        };
        await writeFile(config, JSON.stringify(supervised));
        expect((await readAutoCalConfig(config)).readOnly).toBe(false);
        supervised.deploymentMode = "service";
        await writeFile(config, JSON.stringify(supervised));
        await expect(readAutoCalConfig(config)).rejects.toThrow("one-shot");
        delete supervised.submissionPermit;
        await writeFile(config, JSON.stringify(supervised));
        expect((await readAutoCalConfig(config)).deploymentMode).toBe("service");
        const release = await acquirePollingLease(state);
        await expect(acquirePollingLease(state)).rejects.toMatchObject({ code: "EEXIST" });
        await release();
        await (
          await acquirePollingLease(state)
        )();
        await writeFile(
          config,
          JSON.stringify({ ...options, botToken: "secret", unexpected: true }),
        );
        await expect(readAutoCalConfig(config)).rejects.toThrow(
          "Invalid AutoCal M0 configuration fields",
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("fails closed on readiness, disables live prompts, and limits history to assistant text", async () => {
    const fetch = vi.fn(async () => Response.json({ ready: true }));
    vi.stubGlobal("fetch", fetch);
    const controller = new AutoCalController(
      { ...options, readOnly: true },
      { project: "demo", session: "ses_original" },
      vi.fn(),
    );
    await expect(controller.preflight()).rejects.toThrow("Unverified");
    fetch.mockClear();
    expect(await controller.handle("do not execute")).toContain("No task was submitted");
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockImplementation(async () =>
      Response.json({
        data: [
          { type: "user", content: [{ type: "text", text: "not assistant text" }] },
          {
            type: "assistant",
            content: [
              { type: "tool", text: "tool output must not leak" },
              { type: "text", text: "x".repeat(4000) },
            ],
          },
        ],
      }),
    );
    const history = await controller.handle("/history");
    expect(history).toContain("not completion or stop proof");
    expect(history).not.toContain("tool output");
    expect(history).not.toContain("not assistant text");
    expect(history.split("\n").at(-1)).toHaveLength(3000);
  });

  it("does not adopt a session if durable selection fails or the project is unregistered", async () => {
    const save = vi.fn(async () => {
      throw new Error("synthetic storage failure");
    });
    const controller = new AutoCalController(options, { project: "demo" }, save);
    await expect(controller.handle("/projects other")).rejects.toThrow("storage failure");
    expect(await controller.handle("synthetic continue")).toContain("Attach an existing session");
    expect(await controller.handle("/projects unknown")).toBe("Unknown registered project.");
    expect(save).toHaveBeenCalledTimes(1);
    expect(() => new AutoCalController(options, { project: "unknown" }, save)).toThrow();
  });

  it("refuses text on an inspection-only gateway even when local configuration enables continuation", async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        protocol: "autocal-m0-read-v1",
        ready: true,
        unlock_supported: false,
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const controller = new AutoCalController(
      options,
      { project: "demo", session: "ses_original" },
      vi.fn(),
    );
    await expect(controller.preflight()).rejects.toThrow(
      "Supervised continuation contract required",
    );
    await expect(controller.handle("continue")).rejects.toThrow(
      "Supervised continuation contract required",
    );
    expect(fetch.mock.calls).toHaveLength(2);
  });

  it.skipIf(process.platform === "win32")(
    "rejects queued text and other sessions, and consumes at most one permit across concurrency and restart",
    async () => {
      const root = await mkdtemp(join(process.cwd(), ".autocal-permit-test-"));
      try {
        await writeFile(
          join(root, "approval.json"),
          JSON.stringify({
            model: "openrouter/deepseek/deepseek-v4.1-flash-1017",
            additional_tasks: 3,
            reserved_for_telegram: 1,
          }),
          { mode: 0o600 },
        );
        for (const slot of [1, 2]) {
          await writeFile(join(root, `submission-${slot}.json`), "{}", { mode: 0o600 });
        }
        const permit = {
          project: "demo",
          session: "ses_original",
          text: "approved synthetic nonce",
          approvalDirectory: root,
        };
        const guard = await submissionGuard(permit);
        const selection = { project: "demo", session: "ses_original" };
        expect(await guard(selection, "old queued text")).toBe(false);
        expect(await guard({ ...selection, session: "ses_other" }, permit.text)).toBe(false);
        expect(await guard({ ...selection, project: "other" }, permit.text)).toBe(false);
        await expect(stat(join(root, "submission-3.json"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        const competing = await Promise.all(
          Array.from({ length: 3 }, () => guard(selection, permit.text)),
        );
        expect(competing.filter(Boolean)).toHaveLength(1);
        const restored = await submissionGuard(permit);
        expect(await restored(selection, permit.text)).toBe(false);
        const intent = await readFile(join(root, "submission-3.json"), "utf8");
        expect(JSON.parse(intent)).toMatchObject({
          slot: 3,
          session_id: "ses_original",
          delivery: "unknown-until-receipt",
        });
        expect(intent).not.toContain(permit.text);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("does not forward a prompt when the durable submission permit refuses it", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        protocol: "autocal-m0-supervised-v1",
        ready: true,
        unlock_supported: false,
        supervised_continuation: true,
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const guard = vi.fn(async () => false);
    const controller = new AutoCalController(
      options,
      { project: "demo", session: "ses_original" },
      vi.fn(),
      guard,
    );
    expect(await controller.handle("unapproved queued text")).toContain("one-shot");
    expect(guard).toHaveBeenCalledWith(
      { project: "demo", session: "ses_original" },
      "unapproved queued text",
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(String(fetch.mock.calls[0]?.[0])).toContain("/autocal/readiness");
  });

  it.skipIf(process.platform === "win32")(
    "A9 has a separate exact expiring role allowance, including concurrent and restarted pollers",
    async () => {
      const root = await mkdtemp(join(process.cwd(), ".autocal-a9-test-"));
      const permit = {
        project: "demo",
        session: "ses_original",
        text: "A9 exact nonce",
        approvalDirectory: root,
      };
      const model = "openrouter/deepseek/deepseek-v4.1-flash-1017";
      const nonce = "a".repeat(32);
      const approval = {
        protocol: "autocal-a9-bounded-v1",
        additional_tasks: 2,
        maximum_new_events: 2,
        roles: ["automatic", "human-continuation"],
        model,
        nonce,
        project: "demo",
        execution_event: "first",
        human_prompt_sha256: createHash("sha256").update(permit.text).digest("hex"),
        expires_at_ms: Date.now() + 60_000,
      };
      try {
        await writeFile(join(root, "approval.json"), JSON.stringify(approval), { mode: 0o600 });
        await writeFile(
          join(root, "automatic.json"),
          JSON.stringify({
            role: "automatic",
            model,
            nonce,
            project: "demo",
            session_id: "ses_original",
            event_id: "first",
            run_id: "r",
          }),
          { mode: 0o600 },
        );
        const guard = await acceptanceGuard(permit);
        const selection = { project: "demo", session: "ses_original" };
        expect(await guard(selection, "unapproved")).toBe(false);
        expect(await guard({ ...selection, session: "wrong" }, permit.text)).toBe(false);
        expect(
          (
            await Promise.all([guard(selection, permit.text), guard(selection, permit.text)])
          ).filter(Boolean),
        ).toHaveLength(1);
        expect(await (await acceptanceGuard(permit))(selection, permit.text)).toBe(false);
        expect(JSON.parse(await readFile(join(root, "human.json"), "utf8"))).toMatchObject({
          role: "human-continuation",
          session_id: "ses_original",
        });
        await writeFile(
          join(root, "approval.json"),
          JSON.stringify({ ...approval, additional_tasks: 3 }),
        );
        await expect(acceptanceGuard(permit)).rejects.toThrow("allowance");
        await writeFile(
          join(root, "approval.json"),
          JSON.stringify({ ...approval, expires_at_ms: 0 }),
        );
        expect(await (await acceptanceGuard(permit))(selection, permit.text)).toBe(false);
        await expect(stat(join(root, "submission-3.json"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        const directory = join(root, "regression");
        await mkdir(directory, { mode: 0o700 });
        await writeFile(join(root, "human-dispatched.json"), "{}", { mode: 0o600 });
        const hash = (text: string) => createHash("sha256").update(text).digest("hex");
        const hashes: Record<string, string> = {};
        for (const file of [
          "approval.json",
          "automatic.json",
          "human.json",
          "human-dispatched.json",
        ])
          hashes[file] = hash(await readFile(join(root, file), "utf8"));
        await writeFile(
          join(directory, "original-automatic.json"),
          await readFile(join(root, "automatic.json")),
          { mode: 0o600 },
        );
        const extra = { ...permit, text: "new exact regression", approvalDirectory: directory };
        await writeFile(
          join(directory, "approval.json"),
          JSON.stringify({
            protocol: "autocal-a9-regression-v1",
            additional_tasks: 1,
            maximum_new_events: 0,
            roles: ["human-context-regression"],
            model,
            nonce: "b".repeat(32),
            original_nonce: nonce,
            project: "demo",
            session_id: "ses_original",
            run_id: "r",
            execution_event: "first",
            original_allowance_directory: root,
            original_sha256: hashes,
            prompt_sha256: hash(extra.text),
            expires_at_ms: Date.now() + 60_000,
          }),
          { mode: 0o600 },
        );
        const regression = await acceptanceGuard(extra);
        expect(await regression(selection, permit.text)).toBe(false);
        expect(
          (
            await Promise.all([
              regression(selection, extra.text),
              regression(selection, extra.text),
            ])
          ).filter(Boolean),
        ).toHaveLength(1);
        expect(await (await acceptanceGuard(extra))(selection, extra.text)).toBe(false);
        expect(hash(await readFile(join(root, "human.json"), "utf8"))).toBe(hashes["human.json"]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
