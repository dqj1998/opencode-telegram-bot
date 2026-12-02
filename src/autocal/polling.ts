import type { Bot } from "grammy";
import { AbortController as TelegramAbortController } from "abort-controller";

/** Deliberately avoids grammY start(): it deletes webhooks and retries polling. */
export async function pollAutoCalBot(
  bot: Bot,
  signal: AbortSignal,
  ready: () => void,
): Promise<void> {
  const polling = new TelegramAbortController();
  const abort = () => polling.abort();
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) polling.abort();
  let offset = 0;
  try {
    bot.botInfo = await bot.api.getMe(polling.signal);
    const webhook = await bot.api.getWebhookInfo(polling.signal);
    if (webhook.url) throw new Error("AutoCal cannot replace an existing webhook");
    if (signal.aborted) return;
    ready();
    while (!signal.aborted) {
      const updates = await bot.api.getUpdates(
        { offset, limit: 1, timeout: 10, allowed_updates: ["message"] },
        polling.signal,
      );
      for (const update of updates) {
        await bot.handleUpdate(update);
        offset = update.update_id + 1;
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    // Acknowledge only processed updates; any returned next update stays pending.
    if (signal.aborted && offset > 0) {
      const acknowledgement = new TelegramAbortController();
      const timeout = setTimeout(() => acknowledgement.abort(), 10_000);
      try {
        await bot.api.getUpdates(
          { offset, limit: 1, timeout: 0, allowed_updates: ["message"] },
          acknowledgement.signal,
        );
      } finally {
        clearTimeout(timeout);
      }
    }
  }
}
