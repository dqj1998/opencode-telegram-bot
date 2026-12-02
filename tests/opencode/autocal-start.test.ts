import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  preflight: vi.fn(),
  release: vi.fn(),
  acquire: vi.fn(),
  createBot: vi.fn(),
  start: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  readConfig: vi.fn(),
}));

vi.mock("../../src/autocal/runtime.js", () => ({
  readAutoCalConfig: mocks.readConfig,
  selectionStore: vi.fn(async () => ({ selection: { project: "demo" }, save: vi.fn() })),
  acquirePollingLease: mocks.acquire,
}));
vi.mock("../../src/autocal/controller.js", () => ({
  AutoCalController: class {
    preflight = mocks.preflight;
  },
}));
vi.mock("../../src/autocal/bot.js", () => ({ createAutoCalBot: mocks.createBot }));
vi.mock("../../src/utils/logger.js", () => ({
  logger: { info: mocks.info, error: mocks.error, warn: vi.fn() },
}));
vi.mock("../../src/runtime/node-version.js", () => ({
  getUnsupportedNodeVersionMessage: () => undefined,
}));

const argv = process.argv;
const exitCode = process.exitCode;

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.preflight.mockResolvedValue(undefined);
  mocks.readConfig.mockResolvedValue({
    projects: ["demo"],
    stateDirectory: "/synthetic/state",
    readOnly: true,
  });
  mocks.release.mockResolvedValue(undefined);
  mocks.acquire.mockResolvedValue(mocks.release);
  mocks.createBot.mockReturnValue({ start: mocks.start, isRunning: () => false });
});

afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
});

it("preflight-only verifies the gateway without creating a Telegram client or polling lease", async () => {
  process.argv = [process.execPath, "autocal", "--preflight-only", "/synthetic/config.json"];
  await import("../../src/autocal/start.js");
  await vi.waitFor(() => expect(mocks.info).toHaveBeenCalled());
  expect(mocks.preflight).toHaveBeenCalledOnce();
  expect(mocks.createBot).not.toHaveBeenCalled();
  expect(mocks.acquire).not.toHaveBeenCalled();
});

it("a failed live preflight never starts polling and releases only its own startup lease", async () => {
  mocks.preflight.mockRejectedValue(new Error("synthetic unavailable gateway"));
  process.argv = [process.execPath, "autocal", "--live-test-approved", "/synthetic/config.json"];
  await import("../../src/autocal/start.js");
  await vi.waitFor(() => expect(mocks.error).toHaveBeenCalled());
  expect(mocks.start).not.toHaveBeenCalled();
  expect(mocks.release).toHaveBeenCalledOnce();
});

it.each([
  ["--service-approved", undefined],
  ["--live-test-approved", "service"],
])(
  "refuses a mismatched %s launch before constructing a Telegram client",
  async (flag, deploymentMode) => {
    mocks.readConfig.mockResolvedValue({
      projects: ["demo"],
      stateDirectory: "/synthetic/state",
      readOnly: false,
      deploymentMode,
    });
    process.argv = [process.execPath, "autocal", flag, "/synthetic/config.json"];
    await import("../../src/autocal/start.js");
    await vi.waitFor(() => expect(mocks.error).toHaveBeenCalled());
    expect(mocks.createBot).not.toHaveBeenCalled();
    expect(mocks.acquire).not.toHaveBeenCalled();
  },
);
