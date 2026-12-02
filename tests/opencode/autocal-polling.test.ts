import { describe, expect, it, vi } from "vitest";
import type { Bot } from "grammy";
import { pollAutoCalBot } from "../../src/autocal/polling.js";

function fixture() {
  const controller = new AbortController();
  const bot = {
    api: {
      getMe: vi.fn().mockResolvedValue({ id: 1, is_bot: true, first_name: "test" }),
      getWebhookInfo: vi.fn().mockResolvedValue({ url: "" }),
      getUpdates: vi.fn(),
    },
    handleUpdate: vi.fn().mockResolvedValue(undefined),
  };
  return { controller, bot, typed: bot as unknown as Bot, ready: vi.fn() };
}

describe("bounded M0 polling", () => {
  it("does not retry identity lookup failures", async () => {
    const f = fixture();
    f.bot.api.getMe.mockRejectedValue(new Error("network"));
    await expect(pollAutoCalBot(f.typed, f.controller.signal, f.ready)).rejects.toThrow("network");
    expect(f.bot.api.getMe).toHaveBeenCalledTimes(1);
    expect(f.bot.api.getWebhookInfo).not.toHaveBeenCalled();
  });

  it("refuses a webhook without deleting it or starting polling", async () => {
    const f = fixture();
    f.bot.api.getWebhookInfo.mockResolvedValue({ url: "https://example.test/hook" });
    await expect(pollAutoCalBot(f.typed, f.controller.signal, f.ready)).rejects.toThrow("webhook");
    expect(f.bot.api.getUpdates).not.toHaveBeenCalled();
    expect(f.ready).not.toHaveBeenCalled();
  });

  it("does not retry a polling conflict", async () => {
    const f = fixture();
    f.bot.api.getUpdates.mockRejectedValue(new Error("409"));
    await expect(pollAutoCalBot(f.typed, f.controller.signal, f.ready)).rejects.toThrow("409");
    expect(f.bot.api.getUpdates).toHaveBeenCalledTimes(1);
  });

  it("does not retry a conflict even after handling an earlier update", async () => {
    const f = fixture();
    f.bot.api.getUpdates
      .mockResolvedValueOnce([{ update_id: 12 }])
      .mockRejectedValue(new Error("409"));
    await expect(pollAutoCalBot(f.typed, f.controller.signal, f.ready)).rejects.toThrow("409");
    expect(f.bot.api.getUpdates).toHaveBeenCalledTimes(2);
    expect(f.bot.handleUpdate).toHaveBeenCalledTimes(1);
  });

  it("acknowledges handled updates without consuming the next pending update", async () => {
    const f = fixture();
    f.bot.api.getUpdates
      .mockResolvedValueOnce([{ update_id: 12 }])
      .mockResolvedValueOnce([{ update_id: 13 }]);
    f.bot.handleUpdate.mockImplementation(async () => f.controller.abort());
    await pollAutoCalBot(f.typed, f.controller.signal, f.ready);
    expect(f.bot.handleUpdate).toHaveBeenCalledTimes(1);
    expect(f.bot.api.getUpdates).toHaveBeenLastCalledWith(
      { offset: 13, limit: 1, timeout: 0, allowed_updates: ["message"] },
      expect.objectContaining({ aborted: false }),
    );
  });
});
