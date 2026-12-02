import { AutoCalController } from "./controller.js";
import { createAutoCalBot } from "./bot.js";
import { pollAutoCalBot } from "./polling.js";
import {
  acquirePollingLease,
  readAutoCalConfig,
  selectionStore,
  submissionGuard,
  acceptanceGuard,
} from "./runtime.js";
import { logger } from "../utils/logger.js";
import { getUnsupportedNodeVersionMessage } from "../runtime/node-version.js";

async function main(): Promise<void> {
  const [approval, path, ...extra] = process.argv.slice(2);
  if (
    !["--live-test-approved", "--service-approved", "--preflight-only"].includes(approval ?? "") ||
    !path ||
    extra.length > 0
  ) {
    throw new Error(
      "Use --preflight-only, or an explicitly approved --live-test-approved/--service-approved startup with a private config",
    );
  }
  const unsupported = getUnsupportedNodeVersionMessage();
  if (unsupported) throw new Error(unsupported);
  const config = await readAutoCalConfig(path);
  if (
    approval !== "--preflight-only" &&
    (approval === "--service-approved") !== (config.deploymentMode === "service")
  ) {
    throw new Error(
      "AutoCal service startup requires both deploymentMode: service and separate service approval",
    );
  }
  const store = await selectionStore(config.stateDirectory, config.projects[0]!);
  const permit =
    !config.readOnly && config.acceptancePermit
      ? await acceptanceGuard(config.acceptancePermit)
      : !config.readOnly && config.submissionPermit
        ? await submissionGuard(config.submissionPermit)
        : undefined;
  const controller = new AutoCalController(config, store.selection, store.save, permit);
  if (approval === "--preflight-only") {
    await controller.preflight();
    logger.info("[AutoCal M0] Gateway preflight passed; no Telegram API or polling was started");
    return;
  }
  const bot = createAutoCalBot(config.botToken, config.allowedUserId, controller, config.locale);
  const releasePollingLease = await acquirePollingLease(config.stateDirectory);
  const polling = new AbortController();
  const stop = () => {
    polling.abort();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await controller.preflight();
    if (polling.signal.aborted) return;
    await pollAutoCalBot(bot, polling.signal, () => {
      logger.info(
        config.readOnly
          ? "[AutoCal M0] Inspection/stop bot ready; prompts disabled, no executor fallback"
          : "[AutoCal M0] Supervised continuation ready; no executor fallback or manual unlock",
      );
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await releasePollingLease();
  }
}

void main().catch(() => {
  logger.error("[AutoCal M0] Startup/runtime failed; configuration and credentials are not logged");
  process.exitCode = 1;
});
