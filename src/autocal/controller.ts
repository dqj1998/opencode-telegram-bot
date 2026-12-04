import { createAutoCalProjectClient } from "../opencode/autocal-client.js";
import { autoCalText, type AutoCalLocale } from "../i18n/autocal.js";

export interface AutoCalSelection {
  project: string;
  session?: string;
}

export interface AutoCalOptions {
  coordinatorUrl: string;
  coordinatorToken: string;
  projects: string[];
  locale: AutoCalLocale;
  readOnly?: boolean;
}

type Client = ReturnType<typeof createAutoCalProjectClient>;

export class AutoCalController {
  private selection: AutoCalSelection;
  private readonly clients: Map<string, Client>;

  constructor(
    private readonly options: AutoCalOptions,
    selection: AutoCalSelection,
    private readonly save: (selection: AutoCalSelection) => Promise<void>,
    private readonly permitSubmission?: (
      selection: AutoCalSelection,
      text: string,
    ) => Promise<boolean>,
  ) {
    this.options = { ...options, projects: [...options.projects] };
    if (
      options.projects.length === 0 ||
      new Set(options.projects).size !== options.projects.length ||
      !options.projects.includes(selection.project) ||
      (selection.session !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(selection.session))
    ) {
      throw new Error("Invalid AutoCal project/session selection");
    }
    this.selection = { ...selection };
    this.clients = new Map(
      options.projects.map((projectAlias) => [
        projectAlias,
        createAutoCalProjectClient({
          coordinatorUrl: options.coordinatorUrl,
          token: options.coordinatorToken,
          projectAlias,
        }),
      ]),
    );
  }

  private async read(path: string, project: string): Promise<Response> {
    return fetch(new URL(path, this.options.coordinatorUrl), {
      headers: {
        Authorization: `Bearer ${this.options.coordinatorToken}`,
        "X-AutoCal-Project": project,
      },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  }

  private readFailure(status: number): Parameters<typeof autoCalText>[1] {
    if (status === 409) return "sessionNotInProject";
    if (status === 404) return "sessionNotFound";
    return "readFailed";
  }

  private async classifySessionFailure(
    project: string,
    session: string,
  ): Promise<Parameters<typeof autoCalText>[1]> {
    try {
      return this.readFailure((await this.read(`/api/session/${session}`, project)).status);
    } catch {
      return "readFailed";
    }
  }

  private async verifyReadiness(project: string): Promise<void> {
    const response = await this.read("/autocal/readiness", project);
    if (!response.ok) throw new Error("AutoCal readiness failed");
    const state: unknown = await response.json();
    if (
      typeof state !== "object" ||
      state === null ||
      !("protocol" in state) ||
      !["autocal-m0-read-v1", "autocal-m0-supervised-v1"].includes(String(state.protocol)) ||
      !("ready" in state) ||
      state.ready !== true ||
      !("unlock_supported" in state) ||
      state.unlock_supported !== false
    ) {
      throw new Error("Unverified AutoCal gateway contract");
    }
    if (
      this.options.readOnly === false &&
      (state.protocol !== "autocal-m0-supervised-v1" ||
        !("supervised_continuation" in state) ||
        state.supervised_continuation !== true)
    ) {
      throw new Error("Supervised continuation contract required");
    }
  }

  async preflight(): Promise<void> {
    for (const project of this.options.projects) {
      await this.verifyReadiness(project);
    }
    if (this.selection.session) {
      const result = await this.clients
        .get(this.selection.project)!
        .session.get({ sessionID: this.selection.session });
      if (result.error || result.data?.id !== this.selection.session) {
        throw new Error("Original AutoCal session unavailable");
      }
    }
  }

  async handle(text: string): Promise<string> {
    const [command, ...args] = text.trim().split(/\s+/);
    const argument = args.join(" ");
    const t = (key: Parameters<typeof autoCalText>[1]) => autoCalText(this.options.locale, key);
    if (command === "/help" || command === "/start") return t("help");
    if (command === "/projects") {
      if (!argument) return this.options.projects.join("\n");
      if (!this.clients.has(argument)) return t("invalidProject");
      const next = { project: argument };
      await this.save(next);
      this.selection = next;
      return `${t("selected")} ${argument}`;
    }
    const selected = { ...this.selection };
    const client = this.clients.get(selected.project)!;
    if (command === "/sessions") {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(argument)) return t("sessionRequired");
      const result = await client.session.get({ sessionID: argument });
      if (result.error || result.data?.id !== argument) {
        return t(await this.classifySessionFailure(selected.project, argument));
      }
      const next = { project: selected.project, session: argument };
      await this.save(next);
      this.selection = next;
      return `${t("attached")} ${next.project} / ${next.session}`;
    }
    if (command === "/status") {
      const response = await this.read("/autocal/repository", selected.project);
      if (!response.ok) return t("readFailed");
      const state: unknown = await response.json();
      if (typeof state !== "object" || state === null || !("blocked" in state)) {
        return t("readFailed");
      }
      const blocked = state.blocked;
      const clockFaulted = "clock_faulted" in state && state.clock_faulted === true;
      if (typeof blocked !== "boolean") return t("readFailed");
      return `${selected.project} / ${selected.session ?? "-"}\n${t(
        blocked || clockFaulted ? "blocked" : "available",
      )}`;
    }
    if (!selected.session) return t("sessionRequired");
    if (command === "/history") {
      const response = await this.read(
        `/api/session/${selected.session}/message`,
        selected.project,
      );
      if (!response.ok) return t(this.readFailure(response.status));
      const value: unknown = await response.json();
      if (
        typeof value !== "object" ||
        value === null ||
        !("data" in value) ||
        !Array.isArray(value.data)
      ) {
        return t("readFailed");
      }
      const messages = value.data
        .filter(
          (item: unknown): item is { type: "assistant"; content: unknown[] } =>
            typeof item === "object" &&
            item !== null &&
            "type" in item &&
            item.type === "assistant" &&
            "content" in item &&
            Array.isArray(item.content),
        )
        .slice(0, 10)
        .reverse()
        .flatMap((item) =>
          item.content
            .filter(
              (part: unknown): part is { type: "text"; text: string } =>
                typeof part === "object" &&
                part !== null &&
                "type" in part &&
                part.type === "text" &&
                "text" in part &&
                typeof part.text === "string",
            )
            .map((part) => part.text),
        )
        .join("\n\n")
        .slice(-3000);
      return `${t("history")}\n${messages || t("emptyHistory")}`;
    }
    if (command === "/abort") {
      const result = await client.session.abort({ sessionID: selected.session });
      return t(result.error ? "deliveryUnknown" : "interrupt");
    }
    if (command?.startsWith("/")) return t("help");
    if (!text.trim()) return t("help");
    if (this.options.readOnly !== false) return t("readOnly");
    await this.verifyReadiness(selected.project);
    if (this.permitSubmission && !(await this.permitSubmission(selected, text))) {
      return t("notPermitted");
    }
    const result = await client.session.promptAsync({
      sessionID: selected.session,
      parts: [{ type: "text", text }],
    });
    return t(result.error ? "deliveryUnknown" : "submitted");
  }
}
