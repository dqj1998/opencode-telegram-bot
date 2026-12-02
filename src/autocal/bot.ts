import { Bot, type BotConfig, type Context } from "grammy";
import { AutoCalController } from "./controller.js";
import { autoCalText, type AutoCalLocale } from "../i18n/autocal.js";
import { logger } from "../utils/logger.js";

export function createAutoCalBot(
  token: string,
  allowedUserId: number,
  controller: AutoCalController,
  locale: AutoCalLocale,
  options?: BotConfig<Context>,
): Bot {
  const bot = new Bot(token, options);
  bot.on("message:text", async (ctx) => {
    if (
      ctx.chat.type !== "private" ||
      ctx.from.id !== allowedUserId ||
      ctx.chat.id !== allowedUserId
    ) {
      return;
    }
    try {
      // Private-chat commands may still carry the Bot username.
      const text = ctx.message.text.replace(/^\/([a-z_]+)@[a-zA-Z0-9_]+(?=\s|$)/, "/$1");
      await ctx.reply(await controller.handle(text));
    } catch {
      logger.warn("[AutoCal M0] Operation failed; no retry or executor fallback");
      await ctx.reply(autoCalText(locale, "failure"));
    }
  });
  bot.catch(() => {
    logger.warn("[AutoCal M0] Update failed; execution is not retried");
  });
  return bot;
}
