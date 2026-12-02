import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import type { AutoCalOptions, AutoCalSelection } from "./controller.js";

export interface AutoCalRuntimeConfig extends AutoCalOptions {
  deploymentMode?: "service";
  readOnly: boolean;
  botToken: string;
  allowedUserId: number;
  stateDirectory: string;
  submissionPermit?: {
    project: string;
    session: string;
    text: string;
    approvalDirectory: string;
  };
  acceptancePermit?: NonNullable<AutoCalRuntimeConfig["submissionPermit"]>;
}

async function privatePath(path: string, directory = false): Promise<void> {
  const stat = await lstat(path);
  if (
    (directory ? !stat.isDirectory() : !stat.isFile()) ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    (!directory && stat.size > 65536)
  ) {
    throw new Error("AutoCal M0 requires owned private files/directories, without symlinks");
  }
}

export async function readAutoCalConfig(path: string): Promise<AutoCalRuntimeConfig> {
  if (
    process.platform === "win32" ||
    !process.getuid ||
    process.getuid() === 0 ||
    process.getuid() !== process.geteuid?.()
  ) {
    throw new Error("AutoCal M0 startup requires an unprivileged POSIX account");
  }
  await privatePath(path);
  let value: AutoCalRuntimeConfig;
  try {
    value = JSON.parse(await readFile(path, "utf8")) as AutoCalRuntimeConfig;
  } catch {
    throw new Error("Invalid AutoCal M0 configuration JSON");
  }
  if (
    !value ||
    Object.keys(value).some(
      (key) =>
        ![
          "coordinatorUrl",
          "coordinatorToken",
          "projects",
          "locale",
          "botToken",
          "allowedUserId",
          "stateDirectory",
          "readOnly",
          "submissionPermit",
          "deploymentMode",
          "acceptancePermit",
        ].includes(key),
    ) ||
    typeof value.coordinatorUrl !== "string" ||
    typeof value.readOnly !== "boolean" ||
    (value.deploymentMode !== undefined && value.deploymentMode !== "service") ||
    typeof value.coordinatorToken !== "string" ||
    !/^[\x21-\x7e]{32,}$/.test(value.coordinatorToken) ||
    !Array.isArray(value.projects) ||
    value.projects.length === 0 ||
    !value.projects.every(
      (alias) => typeof alias === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(alias),
    ) ||
    !["en", "zh"].includes(value.locale) ||
    typeof value.botToken !== "string" ||
    !/^\d+:[a-zA-Z0-9_-]+$/.test(value.botToken) ||
    !Number.isSafeInteger(value.allowedUserId) ||
    value.allowedUserId <= 0 ||
    typeof value.stateDirectory !== "string" ||
    !isAbsolute(value.stateDirectory)
  ) {
    throw new Error("Invalid AutoCal M0 configuration fields");
  }
  const permit = value.submissionPermit ?? value.acceptancePermit;
  if (
    (value.acceptancePermit !== undefined &&
      (value.deploymentMode !== "service" || value.submissionPermit !== undefined)) ||
    (!value.readOnly && !permit && value.deploymentMode !== "service") ||
    (value.deploymentMode === "service" && value.submissionPermit !== undefined) ||
    (permit !== undefined &&
      (!permit ||
        typeof permit !== "object" ||
        Object.keys(permit).some(
          (key) => !["project", "session", "text", "approvalDirectory"].includes(key),
        ) ||
        !value.projects.includes(permit.project) ||
        typeof permit.session !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(permit.session) ||
        typeof permit.text !== "string" ||
        !permit.text.trim() ||
        permit.text.length > 8192 ||
        typeof permit.approvalDirectory !== "string" ||
        !isAbsolute(permit.approvalDirectory)))
  ) {
    throw new Error("Writable AutoCal M0 requires an exact one-shot submission permit");
  }
  return value;
}

export async function submissionGuard(
  permit: NonNullable<AutoCalRuntimeConfig["submissionPermit"]>,
): Promise<(selection: AutoCalSelection, text: string) => Promise<boolean>> {
  const approved = { ...permit };
  await privatePath(approved.approvalDirectory, true);
  const approvalPath = join(approved.approvalDirectory, "approval.json");
  await privatePath(approvalPath);
  const approval: unknown = JSON.parse(await readFile(approvalPath, "utf8"));
  const model = "openrouter/deepseek/deepseek-v4.1-flash-1017";
  if (
    typeof approval !== "object" ||
    approval === null ||
    !("model" in approval) ||
    approval.model !== model ||
    !("additional_tasks" in approval) ||
    approval.additional_tasks !== 3 ||
    !("reserved_for_telegram" in approval) ||
    approval.reserved_for_telegram !== 1
  ) {
    throw new Error("Unverified Telegram model-task allowance");
  }
  for (const slot of [1, 2]) {
    await privatePath(join(approved.approvalDirectory, `submission-${slot}.json`));
  }
  return async (selection, text) => {
    if (
      selection.project !== approved.project ||
      selection.session !== approved.session ||
      text !== approved.text
    ) {
      return false;
    }
    let file;
    try {
      file = await open(join(approved.approvalDirectory, "submission-3.json"), "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    try {
      await file.writeFile(
        JSON.stringify({
          slot: 3,
          purpose: "telegram-continuation",
          record_file: join(approved.approvalDirectory, "telegram-result.json"),
          model,
          project: selection.project,
          session_id: selection.session,
          prompt_sha256: createHash("sha256").update(text).digest("hex"),
          intent_at: new Date().toISOString(),
          delivery: "unknown-until-receipt",
        }) + "\n",
      );
      await file.sync();
    } finally {
      await file.close();
    }
    const parent = await open(approved.approvalDirectory, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
    return true;
  };
}

export async function acceptanceGuard(
  permit: NonNullable<AutoCalRuntimeConfig["acceptancePermit"]>,
): Promise<(selection: AutoCalSelection, text: string) => Promise<boolean>> {
  const approved = { ...permit };
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  await privatePath(approved.approvalDirectory, true);
  const read = async (name: string): Promise<Record<string, unknown>> => {
    const path = join(approved.approvalDirectory, name);
    await privatePath(path);
    return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  };
  const approval = await read("approval.json");
  const regression = approval.protocol === "autocal-a9-regression-v1";
  const automatic = await read(regression ? "original-automatic.json" : "automatic.json");
  const model = "openrouter/deepseek/deepseek-v4.1-flash-1017";
  if (regression) {
    if (
      typeof approval.original_allowance_directory !== "string" ||
      !isAbsolute(approval.original_allowance_directory) ||
      typeof approval.original_sha256 !== "object" ||
      approval.original_sha256 === null
    )
      throw new Error("Unverified original allowance");
    const hashes = approval.original_sha256 as Record<string, unknown>;
    await privatePath(approval.original_allowance_directory, true);
    for (const name of ["approval.json", "automatic.json", "human.json", "human-dispatched.json"]) {
      const path = join(approval.original_allowance_directory, name);
      await privatePath(path);
      if (hashes[name] !== hash(await readFile(path, "utf8")))
        throw new Error("Original allowance changed");
    }
    if (
      hash(await readFile(join(approved.approvalDirectory, "original-automatic.json"), "utf8")) !==
        hashes["automatic.json"] ||
      approval.session_id !== approved.session ||
      typeof approval.run_id !== "string" ||
      approval.run_id !== automatic.run_id
    )
      throw new Error("Regression original session mismatch");
  }
  if (
    (!regression && approval.protocol !== "autocal-a9-bounded-v1") ||
    approval.additional_tasks !== (regression ? 1 : 2) ||
    approval.maximum_new_events !== (regression ? 0 : 2) ||
    approval.model !== model ||
    JSON.stringify(approval.roles) !==
      JSON.stringify(
        regression ? ["human-context-regression"] : ["automatic", "human-continuation"],
      ) ||
    approval.project !== approved.project ||
    (regression ? approval.prompt_sha256 : approval.human_prompt_sha256) !== hash(approved.text) ||
    typeof approval.nonce !== "string" ||
    !/^[a-f0-9]{32}$/.test(approval.nonce) ||
    typeof approval.expires_at_ms !== "number" ||
    !Number.isSafeInteger(approval.expires_at_ms) ||
    automatic.role !== "automatic" ||
    automatic.model !== model ||
    automatic.project !== approved.project ||
    automatic.session_id !== approved.session ||
    automatic.nonce !== (regression ? approval.original_nonce : approval.nonce) ||
    automatic.event_id !== approval.execution_event
  ) {
    throw new Error("Unverified bounded A9 allowance or original session");
  }
  const expires = approval.expires_at_ms;
  return async (selection, text) => {
    if (
      Date.now() >= expires ||
      selection.project !== approved.project ||
      selection.session !== approved.session ||
      text !== approved.text
    )
      return false;
    let file;
    try {
      file = await open(join(approved.approvalDirectory, "human.json"), "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    try {
      await file.writeFile(
        JSON.stringify({
          role: regression ? "human-context-regression" : "human-continuation",
          model,
          nonce: approval.nonce,
          project: selection.project,
          session_id: selection.session,
          prompt_sha256: hash(text),
          intent_at: new Date().toISOString(),
          delivery: "unknown-until-receipt",
        }) + "\n",
      );
      await file.sync();
    } finally {
      await file.close();
    }
    const parent = await open(approved.approvalDirectory, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
    return true;
  };
}

export async function selectionStore(directory: string, defaultProject: string) {
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await privatePath(directory, true);
  const path = join(directory, "selection.json");
  let selection: AutoCalSelection = { project: defaultProject };
  try {
    await privatePath(path);
    const stored: unknown = JSON.parse(await readFile(path, "utf8"));
    if (
      typeof stored !== "object" ||
      stored === null ||
      !("project" in stored) ||
      typeof stored.project !== "string" ||
      Object.keys(stored).some((key) => key !== "project" && key !== "session") ||
      ("session" in stored && typeof stored.session !== "string")
    ) {
      throw new Error("Invalid AutoCal selection");
    }
    selection = stored as AutoCalSelection;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("AutoCal selection could not be verified; refusing startup");
    }
  }
  return {
    selection,
    async save(next: AutoCalSelection): Promise<void> {
      const staging = join(directory, `.selection-${randomUUID()}.json`);
      const file = await open(staging, "wx", 0o600);
      try {
        try {
          await file.writeFile(JSON.stringify(next));
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(staging, path);
        const parent = await open(directory, "r");
        try {
          await parent.sync();
        } finally {
          await parent.close();
        }
      } finally {
        await unlink(staging).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    },
  };
}

export async function acquirePollingLease(directory: string): Promise<() => Promise<void>> {
  await privatePath(directory, true);
  const path = join(directory, "polling.lock");
  const identity = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(identity);
    await file.sync();
  } finally {
    await file.close();
  }
  const parent = await open(directory, "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
  return async () => {
    await privatePath(path);
    if ((await readFile(path, "utf8")) !== identity) {
      throw new Error("AutoCal polling ownership changed; lock retained");
    }
    await unlink(path);
  };
}
