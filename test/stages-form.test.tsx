// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { DEFAULT_CONFIG, type Config } from "../src/server/config.ts";
import type { ActionListing, ConfigFile, PipelineView, StageFields } from "../src/api/views.ts";
import { StagesForm, type LoadedPipeline } from "../src/dashboard/app/pipelines/StagesForm.tsx";
import { closeProfileDrawer, ProfileDrawerHost } from "../src/dashboard/app/profiles/drawer.tsx";
import { Notice, showNotice } from "../src/dashboard/app/notice.tsx";

// The Stage editor as a person uses it (ADR 0012): what each edit, add, move and removal sends on Save.

class FakeEventSource extends EventTarget {
  close(): void {}
}
vi.stubGlobal("EventSource", FakeEventSource);

const PIPELINE: PipelineView = {
  profile: null,
  budget: {},
  stages: [
    { kind: "runner", name: "plan", label: "plan", prompt: "Plan it.\nCarefully.", skills: ["grilling"], profile: null, human: false, advance: true, artifact: "spec", repeat: null, budget: { rounds: 2 } },
    { kind: "action", name: "notify", label: "Review", action: "transition", with: { status: "Review" } },
  ],
};

const ACTIONS: ActionListing[] = [
  { name: "transition", repo: null, params: ["status"], timeout: "5m", run: "./move" },
  { name: "deploy", repo: null, params: ["env", "region"], timeout: "5m", run: "./deploy" },
  { name: "deploy", repo: "web", params: ["env"], timeout: "5m", run: "./web-deploy" },
  { name: "ci-green", repo: null, params: [], timeout: "5m", run: "gh pr checks" },
];

const CONFIG: Config = {
  ...DEFAULT_CONFIG,
  profiles: { "claude-opus": { runner: "claude", model: "opus" }, codex: { runner: "codex", model: "gpt-6-sol" } },
  default_profile: "claude-opus",
  // A repo with its own claude-opus, which a Stage, having no repo, does not open on.
  repos: { app: { path: "/code/app", tracker: "jira", project: "APP", pipeline: "default", actions: {}, profiles: { "claude-opus": { runner: "claude", model: "haiku" } }, default_profile: null } },
};

type Sent = { method: string; route: string; body: unknown };

/** A stand-in for Laisso's /api: config, its Actions, and every write it was sent; `refuse` makes the next write fail. */
function fakeLaisso() {
  const sent: Sent[] = [];
  const state = { refuse: null as string | null, breaks: null as string | null };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    if (method === "GET" && url === "/api/actions") return json(ACTIONS);
    if (method === "GET" && url === "/api/config") return json({ file: "/c.yaml", text: "", config: CONFIG, restart: [] } satisfies ConfigFile);
    if (method === "GET" && url === "/api/pipelines") return json([]);
    const body = init.body ? JSON.parse(String(init.body)) : null;
    sent.push({ method, route: url, body });
    if (state.refuse) return json({ error: state.refuse }, 400);
    if (state.breaks && !url.endsWith("?confirm=1")) return json({ error: state.breaks, breaks: [] }, 409);
    return json({});
  });
  return { sent, state };
}

const notice = () => document.querySelector('[data-role="notice"]')!;
/** A Stage on the line, by the name its head shows. */
const stage = (name: string) => screen.getByText(name, { selector: ".nm" }).closest<HTMLElement>(".stage")!;
const toggle = (name: string) => within(stage(name)).getAllByRole("button")[0]!;
const saveState = () => document.querySelector(".savebar .state")!.textContent;

async function showForm(pipeline: PipelineView = PIPELINE, reusedBy: LoadedPipeline["reusedBy"] = [], reuse: LoadedPipeline["reuse"] = null) {
  const onSaved = vi.fn();
  const file: LoadedPipeline = { name: "default", file: "/p/default.yaml", text: "", pipeline, problem: null, reuses: reuse !== null, reuse, parts: false, reusedBy };
  render(<StagesForm file={file} onSaved={onSaved} />);
  await screen.findByText("Pipeline settings");
  return { onSaved, user: userEvent.setup() };
}

async function save(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Save changes" }));
}

/** What the app draws over every view: the notice line and the profile drawer. */
const Overlays = () => (
  <>
    <Notice />
    <ProfileDrawerHost />
  </>
);

beforeEach(() => {
  showNotice("");
  render(<Overlays />);
});
afterEach(() => {
  closeProfileDrawer();
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal("EventSource", FakeEventSource);
});

describe("the Stage line", () => {
  it("numbers each Stage, marks its kind, and closes it to one line until opened", async () => {
    fakeLaisso();
    const { user } = await showForm();
    expect([...document.querySelectorAll(".rail > .stage .station")].map((s) => s.textContent)).toEqual(["1", "2"]);
    expect(stage("plan").className).toBe("stage k-runner");
    expect(stage("notify").className).toBe("stage k-action");
    expect(within(stage("plan")).getByText("claude-opus, leaves spec", { selector: ".sum" })).toBeTruthy();
    expect(within(stage("plan")).getByText("Plan it.", { selector: ".peek" })).toBeTruthy();
    expect(within(stage("notify")).getByText("transition, status: Review", { selector: ".sum" })).toBeTruthy();
    expect(within(stage("plan")).queryByRole("textbox", { name: "Prompt" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Expand all" }));
    expect(within(stage("plan")).getByRole("textbox", { name: "Prompt" })).toBeTruthy();
    expect(within(stage("notify")).getByRole("textbox", { name: "status" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(stage("plan").className).toBe("stage k-runner");
    // Opening and closing changes nothing to save.
    expect(saveState()).toBe("No unsaved changes");
  });

  it("redraws a Stage's line as it is edited: a Human Stage, what it leaves, and how it moves on", async () => {
    fakeLaisso();
    const { user } = await showForm();
    await user.click(toggle("plan"));
    const plan = stage("plan");
    await user.click(within(plan).getByRole("checkbox", { name: "Human Stage: opens a terminal for you to work in" }));
    await user.selectOptions(within(plan).getByRole("combobox", { name: "Artifact" }), "none");
    await user.click(within(plan).getByRole("checkbox", { name: "Move to the next Stage on its own" }));
    await user.click(within(plan).getByRole("checkbox", { name: "Repeat on Feedback until the artifact is met" }));
    expect(plan.className).toBe("stage k-human open");
    expect(within(plan).getByText("Human")).toBeTruthy();
    expect(within(plan).getByText("claude-opus, no artifact, repeats on Feedback, waits for Start", { selector: ".sum" })).toBeTruthy();
    expect(saveState()).toBe("Unsaved changes");
    expect(document.querySelector("form")!.className).toBe("pipe-form dirty");
  });
});

describe("Save", () => {
  it("sends only the changed fields of an edit, a blank clearing its key, with the Pipeline's own settings", async () => {
    const laisso = fakeLaisso();
    const { user, onSaved } = await showForm();
    await user.selectOptions(screen.getByRole("combobox", { name: "Agent Profile" }), "codex");
    await user.type(screen.getByRole("textbox", { name: "Spend limit per Ticket (USD)" }), "4.5");
    await user.click(toggle("plan"));
    const plan = stage("plan");
    await user.clear(within(plan).getByRole("textbox", { name: "Prompt" }));
    await user.type(within(plan).getByRole("textbox", { name: "Prompt" }), "Plan it.");
    await user.clear(within(plan).getByRole("textbox", { name: "Skills" }));
    await user.type(within(plan).getByRole("textbox", { name: "Skills" }), "grilling,  to-spec ,");
    await user.clear(within(plan).getByRole("textbox", { name: "Feedback rounds" }));
    await user.type(within(plan).getByRole("textbox", { name: "Time per Session" }), "45m");
    // Changed and changed back: nothing for it.
    await user.selectOptions(within(plan).getByRole("combobox", { name: "Artifact" }), "pr-merged");
    await user.selectOptions(within(plan).getByRole("combobox", { name: "Artifact" }), "spec");
    await user.click(toggle("notify"));
    await user.clear(within(stage("notify")).getByRole("textbox", { name: "status" }));
    await user.type(within(stage("notify")).getByRole("textbox", { name: "status" }), "Done");
    await save(user);

    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent).toEqual([{ method: "PATCH", route: "/api/pipelines/default", body: { budget: { spend: 4.5 }, stages: { plan: { prompt: "Plan it.", skills: ["grilling", "to-spec"], budget: { rounds: null, wallTime: "45m" } }, notify: { with: { status: "Done" } } }, profile: "codex" } }]);
    // The keys go in the order the old editor sent them, so new keys land in the file in the same order.
    expect(JSON.stringify(laisso.sent[0]!.body)).toBe('{"budget":{"spend":4.5},"stages":{"plan":{"budget":{"rounds":null,"wallTime":"45m"},"prompt":"Plan it.","skills":["grilling","to-spec"]},"notify":{"with":{"status":"Done"}}},"profile":"codex"}');
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("clears a Stage's fields with blanks, and sends a renamed Stage under its saved name", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm();
    await user.click(toggle("plan"));
    const plan = stage("plan");
    await user.clear(within(plan).getByRole("textbox", { name: "Name" }));
    await user.type(within(plan).getByRole("textbox", { name: "Name" }), "think");
    await user.clear(within(plan).getByRole("textbox", { name: "Prompt" }));
    await user.clear(within(plan).getByRole("textbox", { name: "Skills" }));
    await user.selectOptions(within(plan).getByRole("combobox", { name: "Artifact" }), "none");
    await save(user);
    await waitFor(() => expect(laisso.sent).toHaveLength(1));
    expect(laisso.sent[0]!.body).toEqual({ stages: { plan: { name: "think", prompt: null, skills: null, artifact: null } } });
  });

  it("adds a Runner Stage after any Stage, opened and focused, sent in the order as its fields", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm();
    await user.click(screen.getByRole("button", { name: "add a Stage after plan" }));
    await user.click(screen.getByRole("button", { name: "+ Runner Stage" }));
    const fresh = stage("New Stage");
    expect(fresh.className).toBe("stage k-runner open fresh");
    expect(document.activeElement).toBe(within(fresh).getByRole("textbox", { name: "Name" }));
    expect([...document.querySelectorAll(".rail > .stage .nm")].map((n) => n.textContent)).toEqual(["plan", "New Stage", "notify"]);
    expect(saveState()).toBe("Unsaved changes");
    await user.type(document.activeElement!, "review");
    await user.type(within(fresh).getByRole("textbox", { name: "Prompt" }), "Review it.");
    await user.type(within(fresh).getByRole("textbox", { name: "Feedback rounds" }), "3");
    await save(user);
    await waitFor(() => expect(laisso.sent).toHaveLength(1));
    expect(JSON.stringify(laisso.sent[0]!.body)).toBe('{"order":["plan",{"budget":{"rounds":3},"name":"review","prompt":"Review it."},"notify"]}');
  });

  it("adds an Action Stage with one field per param of the Action picked", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm();
    await user.click(screen.getByRole("button", { name: "add a Stage after notify" }));
    // Cancel adds nothing.
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "add a Stage after notify" }));
    await user.click(screen.getByRole("button", { name: "+ Action Stage" }));
    const fresh = stage("New Stage");
    const action = within(fresh).getByRole("combobox", { name: "Action" });
    expect(document.activeElement).toBe(action);
    // Each Action once, a global one ahead of a repo's of the same name.
    expect(within(action).getAllByRole("option").map((o) => o.textContent)).toEqual(["pick one", "ci-green", "deploy", "transition"]);
    expect(within(fresh).getByText("no Action picked", { selector: ".sum" })).toBeTruthy();
    await user.selectOptions(action, "deploy");
    expect(within(fresh).getAllByRole("textbox").map((i) => i.getAttribute("name"))).toEqual(["env", "region"]);
    await user.type(within(fresh).getByRole("textbox", { name: "env" }), "prod");
    expect(within(fresh).getByText("deploy, env: prod, region: (blank)", { selector: ".sum" })).toBeTruthy();
    await save(user);
    await waitFor(() => expect(laisso.sent).toHaveLength(1));
    // A param left blank is left out, so the server names it as missing.
    expect(laisso.sent[0]!.body).toEqual({ order: ["plan", "notify", { action: "deploy", with: { env: "prod" } }] });
  });

  it("swaps a saved Action Stage's params when another Action is picked, clearing the old ones", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm();
    await user.click(toggle("notify"));
    const notify = stage("notify");
    await user.selectOptions(within(notify).getByRole("combobox", { name: "Action" }), "deploy");
    await user.type(within(notify).getByRole("textbox", { name: "env" }), "prod");
    await user.type(within(notify).getByRole("textbox", { name: "region" }), "eu");
    await save(user);
    await waitFor(() => expect(laisso.sent).toHaveLength(1));
    expect(laisso.sent[0]!.body).toEqual({ stages: { notify: { action: "deploy", with: { env: "prod", region: "eu", status: null } } } });
  });

  it("keeps an Action config lacks pickable, with the params the Stage has", async () => {
    fakeLaisso();
    const { user } = await showForm({ ...PIPELINE, stages: [PIPELINE.stages[0]!, { kind: "action", name: "page", label: "ops", action: "pager", with: { team: "ops" } }] });
    await user.click(toggle("page"));
    const action = within(stage("page")).getByRole("combobox", { name: "Action" });
    expect(within(action).getAllByRole("option").map((o) => o.textContent)).toEqual(["pager (not in config.yaml)", "ci-green", "deploy", "transition"]);
    expect((within(stage("page")).getByRole("textbox", { name: "team" }) as HTMLInputElement).value).toBe("ops");
  });

  it("moves a Stage, sending the new order alone", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm();
    expect(screen.queryByRole("button", { name: "move plan up" })).toBeNull();
    expect(screen.queryByRole("button", { name: "move notify down" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "move notify up" }));
    expect([...document.querySelectorAll(".rail > .stage .nm")].map((n) => n.textContent)).toEqual(["notify", "plan"]);
    expect(saveState()).toBe("Unsaved changes");
    await save(user);
    await waitFor(() => expect(laisso.sent).toHaveLength(1));
    expect(laisso.sent[0]!.body).toEqual({ order: ["notify", "plan"] });
  });

  it("removes a Stage on Save, with undo, and keeps at least one", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm();
    await user.click(screen.getByRole("button", { name: "remove plan" }));
    expect(stage("plan").className).toBe("stage k-runner removed");
    expect(within(stage("plan")).getByText("removed on Save")).toBeTruthy();
    expect([...document.querySelectorAll(".rail > .stage .station")].map((s) => s.textContent)).toEqual(["", "1"]);
    // The last Stage left cannot go.
    const last = screen.getByRole("button", { name: "remove notify" }) as HTMLButtonElement;
    expect(last.disabled).toBe(true);
    expect(last.title).toBe("a Pipeline keeps at least one Stage");
    await user.click(within(stage("plan")).getByRole("button", { name: "Undo" }));
    expect(stage("plan").className).toBe("stage k-runner");
    await user.click(screen.getByRole("button", { name: "remove notify" }));
    await save(user);
    await waitFor(() => expect(laisso.sent).toHaveLength(1));
    expect(laisso.sent[0]!.body).toEqual({ order: ["plan"] });
  });

  it("drops a new Stage at once when it is removed, leaving nothing to send", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm();
    await user.click(screen.getByRole("button", { name: "add a Stage after plan" }));
    await user.click(screen.getByRole("button", { name: "+ Runner Stage" }));
    expect(screen.getByRole("button", { name: "remove the new Stage" }).title).toBe("drop this new Stage");
    await user.click(screen.getByRole("button", { name: "remove the new Stage" }));
    expect(screen.queryByText("New Stage")).toBeNull();
    await save(user);
    expect(notice().textContent).toBe("nothing changed");
    expect(laisso.sent).toEqual([]);
  });

  it("refuses a number field that holds something else, opening its Stage at the field, and shows a refused save", async () => {
    const laisso = fakeLaisso();
    const { user, onSaved } = await showForm();
    await user.click(toggle("plan"));
    await user.type(within(stage("plan")).getByRole("textbox", { name: "Attempts" }), "two");
    await user.click(toggle("plan"));
    await save(user);
    expect(notice().textContent).toBe("attempts must be a number");
    expect(document.activeElement).toBe(within(stage("plan")).getByRole("textbox", { name: "Attempts" }));
    expect(laisso.sent).toEqual([]);

    laisso.state.refuse = "Stage plan: no profile named codex";
    await user.clear(document.activeElement!);
    await user.type(document.activeElement!, "2");
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("Stage plan: no profile named codex"));
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(false);
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe("a Stage's Agent Profile", () => {
  it("shows what the Stage runs, inherited from the Pipeline dropdown or default_profile, and each mode's line", async () => {
    fakeLaisso();
    const { user } = await showForm();
    await user.click(toggle("plan"));
    const button = within(stage("plan")).getByRole("button", { name: /^Agent Profile/ });
    expect([...button.children].map((s) => s.textContent)).toEqual(["inherit → claude-opus  ✎", "headless  claude · opus · effort default · auto (default)", "human     claude · opus · effort default · edits (default)"]);
    const dropdown = screen.getByRole("combobox", { name: "Agent Profile" });
    expect(within(dropdown).getAllByRole("option").map((o) => o.textContent)).toEqual(["config default (claude-opus)", "claude-opus", "codex"]);
    await user.selectOptions(dropdown, "codex");
    expect(button.children[0]!.textContent).toBe("inherit → codex  ✎");
  });

  it("opens the drawer on it, where Use and Inherit change the editor only, for Save to write", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm();
    await user.click(toggle("plan"));
    await user.click(within(stage("plan")).getByRole("button", { name: /^Agent Profile/ }));
    const drawer = await screen.findByRole("dialog", { name: "Agent Profiles" });
    expect(await within(drawer).findByText("Stage plan of Pipeline default")).toBeTruthy();
    // The Pipeline editor has no repo, so the drawer opens on the global tab.
    expect(within(drawer).getAllByRole("tab").map((t) => [t.textContent, t.getAttribute("aria-selected")])).toEqual([["global", "true"], ["app", "false"]]);
    await user.click(await within(drawer.querySelector<HTMLElement>('[data-role="profile-nav"]')!).findByText("codex"));
    await user.click(await within(drawer).findByRole("button", { name: "Use codex for plan" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(laisso.sent).toEqual([]);
    const button = within(stage("plan")).getByRole("button", { name: /^Agent Profile/ });
    expect(button.children[0]!.textContent).toBe("codex  ✎  (unsaved)");
    expect(within(stage("plan")).getByText("codex, leaves spec", { selector: ".sum" })).toBeTruthy();
    expect(saveState()).toBe("Unsaved changes");
    await save(user);
    await waitFor(() => expect(laisso.sent).toHaveLength(1));
    expect(laisso.sent[0]!.body).toEqual({ stages: { plan: { profile: "codex" } } });
  });
});

describe("the Artifact picker", () => {
  const artifact = (card: HTMLElement) => within(card).getByRole("combobox", { name: "Artifact" }) as HTMLSelectElement;

  it("lists the built-in Artifacts, a file, and config's Actions as checks, keeping a saved one config lacks", async () => {
    fakeLaisso();
    const { user } = await showForm();
    await user.click(toggle("plan"));
    const picker = artifact(stage("plan"));
    expect(picker.value).toBe("spec");
    expect(within(picker).getAllByRole("option").map((o) => o.textContent)).toEqual(["none", "spec", "tracker-spec", "tracker-comment", "commits-on-branch", "pr-exists", "pr-review", "pr-merged", "file in the worktree", "action ci-green", "action deploy", "action transition"]);
    expect([...picker.querySelectorAll("optgroup")].map((g) => g.label)).toEqual(["Built in", "Check Actions"]);
  });

  it("shows a field per param of the Action picked and saves it as action and with", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm();
    await user.click(toggle("plan"));
    const plan = stage("plan");
    await user.selectOptions(artifact(plan), "action deploy");
    expect(within(plan).getByText("claude-opus, leaves action deploy", { selector: ".sum" })).toBeTruthy();
    await user.type(within(plan).getByRole("textbox", { name: "env" }), "prod");
    // A param left blank is refused before anything is sent, and its field is focused.
    await save(user);
    expect(notice().textContent).toBe("action deploy needs region");
    expect(laisso.sent).toEqual([]);
    await waitFor(() => expect(document.activeElement).toBe(within(plan).getByRole("textbox", { name: "region" })));
    await user.type(within(plan).getByRole("textbox", { name: "region" }), " eu ");
    await save(user);
    await waitFor(() => expect(laisso.sent).toHaveLength(1));
    expect(laisso.sent[0]!.body).toEqual({ stages: { plan: { artifact: { action: "deploy", with: { env: "prod", region: "eu" } } } } });
  });

  it("saves an Action with no params as one line", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm();
    await user.click(toggle("plan"));
    const plan = stage("plan");
    await user.selectOptions(artifact(plan), "action ci-green");
    expect(within(plan).queryByRole("textbox", { name: "env" })).toBeNull();
    await save(user);
    await waitFor(() => expect(laisso.sent).toHaveLength(1));
    expect(laisso.sent[0]!.body).toEqual({ stages: { plan: { artifact: "action ci-green" } } });
  });

  it("saves a file Artifact by its path, and refuses one with none", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm();
    await user.click(toggle("plan"));
    const plan = stage("plan");
    await user.selectOptions(artifact(plan), "file");
    await save(user);
    expect(notice().textContent).toBe("a file Artifact needs a path");
    await user.type(within(plan).getByRole("textbox", { name: "Path" }), "NOTES.md");
    await save(user);
    await waitFor(() => expect(laisso.sent).toHaveLength(1));
    expect(laisso.sent[0]!.body).toEqual({ stages: { plan: { artifact: "file NOTES.md" } } });
  });

  it("opens a saved check Action and its params as written, sending nothing until they change", async () => {
    const laisso = fakeLaisso();
    const plan = { ...PIPELINE.stages[0]!, artifact: "action deploy", artifactWith: { env: "prod", region: "eu" } } as PipelineView["stages"][number];
    const { user } = await showForm({ ...PIPELINE, stages: [plan, PIPELINE.stages[1]!] });
    await user.click(toggle("plan"));
    const card = stage("plan");
    expect(artifact(card).value).toBe("action deploy");
    expect((within(card).getByRole("textbox", { name: "region" }) as HTMLInputElement).value).toBe("eu");
    await save(user);
    expect(notice().textContent).toBe("nothing changed");
    await user.clear(within(card).getByRole("textbox", { name: "region" }));
    await user.type(within(card).getByRole("textbox", { name: "region" }), "us");
    await save(user);
    await waitFor(() => expect(laisso.sent).toHaveLength(1));
    expect(laisso.sent[0]!.body).toEqual({ stages: { plan: { artifact: { action: "deploy", with: { env: "prod", region: "us" } } } } });
  });
});

describe("a field save that breaks a reusing Pipeline (LASSO-219)", () => {
  it("asks first, listing what breaks; Cancel leaves it unsaved, Save anyway sends it confirmed", async () => {
    const laisso = fakeLaisso();
    laisso.state.breaks = "Saving default breaks 1 Pipeline: bug-fix: stage 1 (use default.plan): default has no Stage named plan";
    const { user, onSaved } = await showForm();
    await user.selectOptions(screen.getByRole("combobox", { name: "Agent Profile" }), "codex");
    await save(user);
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText(laisso.state.breaks)).toBeTruthy();
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(onSaved).not.toHaveBeenCalled();
    expect(saveState()).toBe("Unsaved changes");
    await save(user);
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Save anyway" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(laisso.sent.map((x) => x.route)).toEqual(["/api/pipelines/default", "/api/pipelines/default", "/api/pipelines/default?confirm=1"]);
  });
});

describe("a Stage other Pipelines reuse (LASSO-220)", () => {
  it("carries a marker naming them, and Stages nobody takes carry none", async () => {
    fakeLaisso();
    await showForm(PIPELINE, [{ pipeline: "bug-fix", stages: ["plan", "notify"] }, { pipeline: "codex-review", stages: ["plan"] }]);
    expect(within(stage("plan")).getByText("↗ bug-fix, codex-review")).toBeTruthy();
    expect(within(stage("notify")).getByText("↗ bug-fix")).toBeTruthy();
    cleanup();
    fakeLaisso();
    await showForm();
    expect(document.querySelector('[data-role="reused-by"]')).toBeNull();
  });
});

describe("a Pipeline that reuses Stages, in the field editor (LASSO-222)", () => {
  const runnerStage = (name: string, prompt: string, extra: Partial<Extract<StageFields, { kind: "runner" }>> = {}): StageFields => ({ kind: "runner", name, label: name, prompt, skills: [], profile: null, human: false, advance: true, artifact: null, repeat: null, budget: {}, ...extra });
  const PLAN = runnerStage("plan", "Plan it.", { human: true });
  const IMPLEMENT = runnerStage("implement", "Carry it out.", { budget: { rounds: 3 } });
  const NOTIFY: StageFields = { kind: "action", name: "notify", label: "Review", action: "transition", with: { status: "Review" } };
  const SMOKE = runnerStage("smoke", "Run it.");
  const changedImplement = { ...IMPLEMENT, prompt: "Carry it out.\n\nTest first." } as StageFields;
  const REUSE: NonNullable<LoadedPipeline["reuse"]> = [
    { stage: PLAN, origin: { pipeline: "default", stage: "plan", how: "include" }, source: PLAN, skipped: true },
    { stage: changedImplement, origin: { pipeline: "default", stage: "implement", how: "include" }, source: IMPLEMENT, skipped: false },
    { stage: SMOKE, origin: null, source: null, skipped: false },
    { stage: NOTIFY, origin: { pipeline: "default", stage: "notify", how: "use" }, source: NOTIFY, skipped: false },
  ];
  const BUG_FIX: PipelineView = { profile: null, budget: {}, stages: [changedImplement, SMOKE, NOTIFY] };
  const show = () => showForm(BUG_FIX, [], REUSE);
  const head = (name: string) => stage(name).querySelector("h3")!;

  it("tags each copied Stage with its source and how many fields it changes, and shows a skipped one greyed with Keep", async () => {
    fakeLaisso();
    await show();
    expect(within(head("implement")).getByText("from default")).toBeTruthy();
    expect(within(head("implement")).getByText("1 changed")).toBeTruthy();
    expect(within(head("notify")).getByText("use default")).toBeTruthy();
    expect(within(head("notify")).queryByText(/changed/)).toBeNull();
    expect(head("smoke").querySelector('[data-role="reuse-tag"]')).toBeNull();
    const plan = stage("plan");
    expect(plan.className).toContain("skipped");
    expect(plan.querySelector(".station")!.textContent).toBe("");
    expect(within(plan).getByText("skipped from default")).toBeTruthy();
    expect(within(plan).getByRole("button", { name: "Keep" })).toBeTruthy();
    expect([...document.querySelectorAll(".rail .station")].map((st) => st.textContent)).toEqual(["", "1", "2", "3"]);
  });

  it("shows the source's value under each unchanged field, and Reset puts a changed one back", async () => {
    const laisso = fakeLaisso();
    const { user } = await show();
    await user.click(toggle("implement"));
    const implement = stage("implement");
    const note = (label: string) => within(implement).getByRole("textbox", { name: label }).closest(".noted")!.querySelector(".reuse-note")!;
    expect(note("Feedback rounds").textContent).toBe("from default: 3");
    expect(note("Skills").textContent).toBe("from default: none");
    expect(note("Prompt").textContent).toBe("changedReset to default");
    await user.clear(within(implement).getByRole("textbox", { name: "Feedback rounds" }));
    await user.type(within(implement).getByRole("textbox", { name: "Feedback rounds" }), "5");
    expect(within(head("implement")).getByText("2 changed")).toBeTruthy();
    await user.click(within(note("Prompt") as HTMLElement).getByRole("button", { name: "Reset to default" }));
    expect((within(implement).getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement).value).toBe("Carry it out.");
    expect(note("Prompt").textContent).toBe("from default: Carry it out.");
    await user.click(toggle("notify"));
    await user.clear(within(stage("notify")).getByRole("textbox", { name: "status" }));
    await user.type(within(stage("notify")).getByRole("textbox", { name: "status" }), "Done");
    expect(within(stage("notify")).getByRole("textbox", { name: "status" }).closest(".noted")!.querySelector(".reuse-note")!.textContent).toBe("changedReset to default");
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent).toEqual([{ method: "PATCH", route: "/api/pipelines/default", body: { stages: { implement: { prompt: "Carry it out.", budget: { rounds: 5 } }, notify: { with: { status: "Done" } } } } }]);
  });

  it("✕ skips an included Stage, removes a use or an own Stage, and Keep copies a skipped one again", async () => {
    const laisso = fakeLaisso();
    const { user } = await show();
    const remove = (name: string) => within(head(name)).getByRole("button", { name: "remove " + name });
    expect(remove("implement").title).toBe("skip this Stage of default on Save");
    expect(within(head("notify")).getByRole("button", { name: "remove notify" }).title).toBe("remove this use on Save");
    expect(remove("smoke").title).toBe("remove this Stage on Save");
    await user.click(remove("implement"));
    expect(within(head("implement")).getByText("skipped on Save")).toBeTruthy();
    await user.click(remove("smoke"));
    expect(within(head("smoke")).getByText("removed on Save")).toBeTruthy();
    await user.click(within(stage("plan")).getByRole("button", { name: "Keep" }));
    expect(stage("plan").className).not.toContain("removed");
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent).toEqual([{ method: "PATCH", route: "/api/pipelines/default", body: { order: ["plan", "notify"] } }]);
    cleanup();
    render(<Overlays />);
    const again = fakeLaisso();
    const second = await show();
    await second.user.click(within(head("notify")).getByRole("button", { name: "remove notify" }));
    await save(second.user);
    await waitFor(() => expect(again.sent).toEqual([{ method: "PATCH", route: "/api/pipelines/default", body: { order: ["implement", "smoke"] } }]));
  });
});

describe("moving and adding Stages among reused ones (LASSO-223)", () => {
  const runnerStage = (name: string): StageFields => ({ kind: "runner", name, label: name, prompt: name + ".", skills: [], profile: null, human: false, advance: true, artifact: null, repeat: null, budget: {} });
  const [PLAN, IMPLEMENT, REVIEW, SMOKE] = ["plan", "implement", "review", "smoke"].map(runnerStage) as [StageFields, StageFields, StageFields, StageFields];
  const from = (stage: StageFields) => ({ stage, origin: { pipeline: "default", stage: stage.name, how: "include" as const }, source: stage, skipped: false });
  const REUSE: NonNullable<LoadedPipeline["reuse"]> = [from(PLAN), from(IMPLEMENT), from(REVIEW), { stage: SMOKE, origin: null, source: null, skipped: false }];
  const show = () => showForm({ profile: null, budget: {}, stages: [PLAN, IMPLEMENT, REVIEW, SMOKE] }, [], REUSE);

  it("sends the new order when a reused Stage moves, its change carried by the server", async () => {
    const laisso = fakeLaisso();
    const { user } = await show();
    await user.click(screen.getByRole("button", { name: "move review down" }));
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent).toEqual([{ method: "PATCH", route: "/api/pipelines/default", body: { order: ["plan", "implement", "smoke", "review"] } }]);
  });

  it("sends a Stage added inside an include in its place", async () => {
    const laisso = fakeLaisso();
    const { user } = await show();
    const plus = within(stage("plan").nextElementSibling as HTMLElement).getByRole("button");
    await user.click(plus);
    await user.click(screen.getByRole("button", { name: "+ Runner Stage" }));
    await user.type(screen.getByRole("textbox", { name: "Name" }), "triage");
    await user.type(screen.getByRole("textbox", { name: "Prompt" }), "Triage.");
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent).toEqual([{ method: "PATCH", route: "/api/pipelines/default", body: { order: ["plan", { name: "triage", prompt: "Triage." }, "implement", "review", "smoke"] } }]);
  });
});

// Phases in the editor (LASSO-287, LASSO-288, LASSO-289): a box per Phase over its Stages.
const runnerStage = (name: string, extra: Partial<Extract<StageFields, { kind: "runner" }>> = {}): StageFields => ({ kind: "runner", name, label: name, prompt: name + ".", skills: [], profile: null, human: false, advance: true, artifact: null, repeat: null, budget: {}, ...extra });
const CI: StageFields = { kind: "wait", name: "ci", label: "ci", wait: "action ci-green", waitWith: {}, advance: true, budget: {} };
const MERGE: StageFields = { kind: "action", name: "notify", label: "Review", action: "transition", with: { status: "Review" } };
const STAGES = [runnerStage("grill"), runnerStage("spec", { human: true }), runnerStage("implement"), CI, MERGE];
const PHASES = [
  { name: "Planning", from: "grill" },
  { name: "Build", from: "implement" },
  { name: "Ship", from: "ci" },
];
const PHASED: PipelineView = { profile: null, budget: {}, stages: STAGES, phases: PHASES };
const boxes = () => [...document.querySelectorAll<HTMLElement>('[data-role="phase-box"]')];
const box = (name: string) => screen.getByRole("region", { name });
const namesIn = (el: HTMLElement) => [...el.querySelectorAll(".stage .nm")].map((n) => n.textContent);
const fold = (name: string) => within(box(name)).getByRole("button", { name: /^(fold|unfold) / });
const phaseNames = () => boxes().map((b) => b.querySelector<HTMLInputElement>("input.phase-name")!.value);
const nameInput = (name: string) => within(box(name)).getByRole("textbox", { name: "Phase name" });
const split = (stage: string) => screen.getByRole("button", { name: `split here: a new Phase from ${stage}` });

describe("Phase boxes (LASSO-287)", () => {
  it("draws one box per Phase with its name, Stage count and a tooltip naming the Stage it runs through", async () => {
    fakeLaisso();
    await showForm(PHASED);
    expect(boxes().map((b) => b.querySelector<HTMLInputElement>("input.phase-name")!.value + " " + b.querySelector(".phase-count")!.textContent)).toEqual(["Planning 2 Stages", "Build 1 Stage", "Ship 2 Stages"]);
    expect(boxes().map((b) => b.querySelector(".phase-head")!.getAttribute("title"))).toEqual(["through spec", "through implement", "through notify"]);
    expect(namesIn(box("Planning"))).toEqual(["grill", "spec"]);
    expect(namesIn(box("Build"))).toEqual(["implement"]);
    expect(namesIn(box("Ship"))).toEqual(["ci", "notify"]);
    // Stations count on across the boxes.
    expect([...document.querySelectorAll(".rail > .stage .station")].map((s) => s.textContent)).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("folds a box to a dot per Stage in its kind's colour, without saving anything", async () => {
    fakeLaisso();
    const { user } = await showForm(PHASED);
    expect(box("Planning").querySelector('[data-role="phase-dots"]')).toBeNull();
    await user.click(fold("Planning"));
    await user.click(fold("Ship"));
    expect(fold("Planning").getAttribute("aria-expanded")).toBe("false");
    expect(box("Planning").querySelector(".rail")!.hasAttribute("hidden")).toBe(true);
    const dots = (name: string) => [...box(name).querySelectorAll('[data-role="phase-dots"] i')].map((i) => `${i.className} ${i.getAttribute("title")}`);
    expect(dots("Planning")).toEqual(["k-runner grill", "k-human spec"]);
    expect(dots("Ship")).toEqual(["k-wait ci", "k-action notify"]);
    expect(box("Build").querySelector(".rail")!.hasAttribute("hidden")).toBe(false);
    expect(saveState()).toBe("No unsaved changes");
    await user.click(fold("Planning"));
    expect(box("Planning").querySelector(".rail")!.hasAttribute("hidden")).toBe(false);
    expect(box("Planning").querySelector('[data-role="phase-dots"]')).toBeNull();
  });

  it("keeps Expand all and Collapse all to the Stages' fields, leaving folded boxes folded", async () => {
    fakeLaisso();
    const { user } = await showForm(PHASED);
    await user.click(fold("Build"));
    await user.click(screen.getByRole("button", { name: "Expand all" }));
    expect(stage("grill").className).toContain("open");
    expect(stage("implement").className).toContain("open");
    expect(fold("Build").getAttribute("aria-expanded")).toBe("false");
    await user.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(stage("grill").className).not.toContain("open");
    expect(fold("Build").getAttribute("aria-expanded")).toBe("false");
    expect(fold("Planning").getAttribute("aria-expanded")).toBe("true");
  });

  it("saves other edits without touching the phases: block", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    await user.click(fold("Planning"));
    await user.click(toggle("implement"));
    await user.type(within(stage("implement")).getByRole("textbox", { name: "Skills" }), "tdd");
    await user.click(screen.getByRole("button", { name: "move ci down" }));
    await user.click(screen.getByRole("button", { name: "move ci up" }));
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent).toEqual([{ method: "PATCH", route: "/api/pipelines/default", body: { stages: { implement: { skills: ["tdd"] } } } }]);
  });

  it("moves a Stage inside its box, from: following the Stage now first", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    await user.click(screen.getByRole("button", { name: "move notify up" }));
    expect(namesIn(box("Ship"))).toEqual(["notify", "ci"]);
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent[0]!.body).toEqual({ order: ["grill", "spec", "implement", "notify", "ci"], phases: [PHASES[0], PHASES[1], { name: "Ship", from: "notify" }] });
  });

  it("adds a Stage inside the box it was added in", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    await user.click(within(box("Planning")).getByRole("button", { name: "add a Stage after spec" }));
    await user.click(screen.getByRole("button", { name: "+ Runner Stage" }));
    await user.type(screen.getByRole("textbox", { name: "Name" }), "plan");
    expect(namesIn(box("Planning"))).toEqual(["grill", "spec", "plan"]);
    expect(namesIn(box("Build"))).toEqual(["implement"]);
    expect(box("Planning").querySelector(".phase-head")!.getAttribute("title")).toBe("through plan");
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent[0]!.body).toEqual({ order: ["grill", "spec", { name: "plan" }, "implement", "ci", "notify"] });
  });

  it("rewrites from: when the Stage a Phase starts at is renamed or removed", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    await user.click(toggle("implement"));
    const name = within(stage("implement")).getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "build");
    await user.click(within(stage("ci")).getByRole("button", { name: "remove ci" }));
    expect(box("Ship").querySelector(".phase-count")!.textContent).toBe("1 Stage");
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent[0]!.body).toEqual({
      stages: { implement: { name: "build" } },
      order: ["grill", "spec", "implement", "notify"],
      phases: [
        { name: "Planning", from: "grill" },
        { name: "Build", from: "build" },
        { name: "Ship", from: "notify" },
      ],
    });
  });

  it("shows reused Stages' source tags inside their boxes", async () => {
    fakeLaisso();
    const reuse: NonNullable<LoadedPipeline["reuse"]> = STAGES.map((s, i) => (i < 2 ? { stage: s, origin: { pipeline: "planning", stage: s.name, how: "include" as const }, source: s, skipped: false } : { stage: s, origin: null, source: null, skipped: false }));
    await showForm(PHASED, [], reuse);
    expect([...box("Planning").querySelectorAll('[data-role="reuse-tag"]')].map((t) => t.textContent)).toEqual(["from planning", "from planning"]);
    expect(box("Build").querySelector('[data-role="reuse-tag"]')).toBeNull();
  });

  it("draws a Pipeline without Phases as one line, as before", async () => {
    fakeLaisso();
    await showForm({ ...PHASED, phases: undefined });
    expect(boxes()).toHaveLength(0);
    expect(document.querySelector('[data-role="stage-list"]')!.className).toBe("rail");
    expect(document.querySelectorAll('[data-role="stage-list"] > .stage')).toHaveLength(5);
  });
});

describe("creating and editing Phases (LASSO-288)", () => {
  const PLAIN: PipelineView = { ...PHASED, phases: undefined };

  it("groups a Pipeline without Phases into one Phase over every Stage, which Save writes", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PLAIN);
    expect(boxes()).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "+ Group Stages into Phases" }));
    expect(phaseNames()).toEqual(["Phase 1"]);
    expect(namesIn(box("Phase 1"))).toEqual(["grill", "spec", "implement", "ci", "notify"]);
    expect(screen.queryByRole("button", { name: "+ Group Stages into Phases" })).toBeNull();
    expect(saveState()).toBe("Unsaved changes");
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent).toEqual([{ method: "PATCH", route: "/api/pipelines/default", body: { phases: [{ name: "Phase 1", from: "grill" }] } }]);
  });

  it("offers Split here only between two Stages of a box, and starts a Phase n at the lower Stage", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    expect([...document.querySelectorAll('[data-role="phase-split"]')].map((b) => b.getAttribute("aria-label"))).toEqual(["split here: a new Phase from spec", "split here: a new Phase from notify"]);
    await user.click(split("spec"));
    expect(phaseNames()).toEqual(["Planning", "Phase 2", "Build", "Ship"]);
    expect(namesIn(box("Planning"))).toEqual(["grill"]);
    expect(namesIn(box("Phase 2"))).toEqual(["spec"]);
    await user.click(split("notify"));
    // The placeholder numbers a Phase by its place.
    expect(phaseNames()).toEqual(["Planning", "Phase 2", "Build", "Ship", "Phase 5"]);
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent[0]!.body).toEqual({
      phases: [
        { name: "Planning", from: "grill" },
        { name: "Phase 2", from: "spec" },
        { name: "Build", from: "implement" },
        { name: "Ship", from: "ci" },
        { name: "Phase 5", from: "notify" },
      ],
    });
  });

  it("merges a box with the next, its Stages joining this one", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    expect(within(box("Ship")).queryByRole("button", { name: /^Merge with/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove Phases" })).toBeNull();
    await user.click(within(box("Planning")).getByRole("button", { name: "Merge with Build" }));
    expect(phaseNames()).toEqual(["Planning", "Ship"]);
    expect(namesIn(box("Planning"))).toEqual(["grill", "spec", "implement"]);
    expect(within(box("Planning")).getByRole("button", { name: "Merge with Ship" })).toBeTruthy();
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent[0]!.body).toEqual({ phases: [PHASES[0], PHASES[2]] });
  });

  it("renames a Phase in its header, keeping its box folded", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    await user.click(fold("Build"));
    await user.clear(nameInput("Build"));
    await user.type(nameInput("unnamed Phase"), "Code");
    expect(phaseNames()).toEqual(["Planning", "Code", "Ship"]);
    expect(fold("Code").getAttribute("aria-expanded")).toBe("false");
    // A split above it doesn't unfold it either.
    await user.click(split("spec"));
    expect(fold("Code").getAttribute("aria-expanded")).toBe("false");
    expect(fold("Phase 2").getAttribute("aria-expanded")).toBe("true");
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent[0]!.body).toEqual({ phases: [PHASES[0], { name: "Phase 2", from: "spec" }, { name: "Code", from: "implement" }, PHASES[2]] });
  });

  it("offers Remove Phases once one Phase is left, which Save writes as no phases:", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    await user.click(screen.getByRole("button", { name: "Merge with Build" }));
    await user.click(screen.getByRole("button", { name: "Merge with Ship" }));
    expect(phaseNames()).toEqual(["Planning"]);
    await user.click(within(box("Planning")).getByRole("button", { name: "Remove Phases" }));
    expect(boxes()).toHaveLength(0);
    expect(document.querySelector('[data-role="stage-list"]')!.className).toBe("rail");
    expect(screen.getByRole("button", { name: "+ Group Stages into Phases" })).toBeTruthy();
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent[0]!.body).toEqual({ phases: null });
  });

  it("sends nothing for Phase edits that end where they started", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PLAIN);
    await user.click(screen.getByRole("button", { name: "+ Group Stages into Phases" }));
    await user.click(screen.getByRole("button", { name: "Remove Phases" }));
    await save(user);
    expect(notice().textContent).toBe("nothing changed");
    expect(laisso.sent).toEqual([]);
  });

  it("shows an empty name as the load error and refuses to save", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    await user.clear(nameInput("Build"));
    const input = nameInput("unnamed Phase");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(box("unnamed Phase").querySelector('[data-role="phase-error"]')!.textContent).toBe("Pipeline default phase 2 needs a name");
    await save(user);
    expect(notice().textContent).toBe("Pipeline default phase 2 needs a name");
    expect(document.activeElement).toBe(input);
    expect(laisso.sent).toEqual([]);
    await user.type(input, "Build");
    expect(box("Build").querySelector('[data-role="phase-error"]')).toBeNull();
  });

  it("shows a name used twice as the load error on each Phase that has it, and refuses to save", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    const ship = nameInput("Ship");
    await user.clear(ship);
    await user.type(ship, " Planning ");
    expect(boxes().map((b) => b.querySelector('[data-role="phase-error"]')?.textContent ?? null)).toEqual(["Pipeline default has two Phases named Planning", null, "Pipeline default has two Phases named Planning"]);
    await save(user);
    expect(notice().textContent).toBe("Pipeline default has two Phases named Planning");
    expect(laisso.sent).toEqual([]);
  });

  it("still asks before a Phase save that breaks other Pipelines", async () => {
    const laisso = fakeLaisso();
    laisso.state.breaks = "Saving default breaks 1 Pipeline: bug-fix";
    const { user } = await showForm(PHASED);
    await user.click(screen.getByRole("button", { name: "Merge with Build" }));
    await save(user);
    const confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "Save anyway" }));
    await waitFor(() => expect(laisso.sent).toHaveLength(2));
    expect(laisso.sent[1]).toEqual({ method: "PATCH", route: "/api/pipelines/default?confirm=1", body: { phases: [PHASES[0], PHASES[2]] } });
  });
});

describe("moving Phase boundaries (LASSO-289)", () => {
  const up = (name: string) => screen.getByRole("button", { name: `move ${name} up` });
  const down = (name: string) => screen.getByRole("button", { name: `move ${name} down` });

  it("moves a Phase's first Stage up into the Phase before, keeping the run order, and its last down into the next", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    expect(up("ci").getAttribute("title")).toBe("move this Stage into Build, keeping its place");
    expect(down("spec").getAttribute("title")).toBe("move this Stage into Build, keeping its place");
    expect(up("notify").getAttribute("title")).toBe("run this Stage earlier");
    await user.click(up("ci"));
    expect(namesIn(box("Build"))).toEqual(["implement", "ci"]);
    expect(namesIn(box("Ship"))).toEqual(["notify"]);
    await user.click(down("spec"));
    expect(namesIn(box("Planning"))).toEqual(["grill"]);
    expect(namesIn(box("Build"))).toEqual(["spec", "implement", "ci"]);
    expect([...document.querySelectorAll(".rail > .stage .nm")].map((n) => n.textContent)).toEqual(["grill", "spec", "implement", "ci", "notify"]);
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent[0]!.body).toEqual({ phases: [PHASES[0], { name: "Build", from: "spec" }, { name: "Ship", from: "notify" }] });
  });

  it("refuses a move across a boundary that would empty a Phase, saying why", async () => {
    fakeLaisso();
    const { user } = await showForm(PHASED);
    // Build holds only implement.
    for (const button of [up("implement"), down("implement")]) {
      expect(button.hasAttribute("disabled")).toBe(true);
      expect(button.getAttribute("title")).toBe("Build would have no Stages left; merge it instead");
    }
    await user.click(down("spec"));
    expect(down("grill").getAttribute("title")).toBe("Planning would have no Stages left; merge it instead");
    expect(down("grill").hasAttribute("disabled")).toBe(true);
    // Once Build holds two, implement can leave it.
    expect(down("implement").hasAttribute("disabled")).toBe(false);
  });

  it("reorders inside a box as before", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    await user.click(down("grill"));
    expect(namesIn(box("Planning"))).toEqual(["spec", "grill"]);
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent[0]!.body).toEqual({ order: ["spec", "grill", "implement", "ci", "notify"], phases: [{ name: "Planning", from: "spec" }, PHASES[1], PHASES[2]] });
  });

  it("adds a Stage at a boundary into the box it was added in", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    await user.click(within(box("Build")).getByRole("button", { name: "add a Stage after implement" }));
    await user.click(screen.getByRole("button", { name: "+ Runner Stage" }));
    await user.type(screen.getByRole("textbox", { name: "Name" }), "lint");
    expect(namesIn(box("Build"))).toEqual(["implement", "lint"]);
    expect(namesIn(box("Ship"))).toEqual(["ci", "notify"]);
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent[0]!.body).toEqual({ order: ["grill", "spec", "implement", { name: "lint" }, "ci", "notify"] });
  });

  it("writes a Phase from its next Stage when its first is removed", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    await user.click(screen.getByRole("button", { name: "remove grill" }));
    expect(box("Planning").querySelector(".phase-count")!.textContent).toBe("1 Stage");
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent[0]!.body).toEqual({ order: ["spec", "implement", "ci", "notify"], phases: [{ name: "Planning", from: "spec" }, PHASES[1], PHASES[2]] });
  });

  it("merges a Phase whose only Stage is removed into the one before", async () => {
    const laisso = fakeLaisso();
    const { user } = await showForm(PHASED);
    await user.click(screen.getByRole("button", { name: "remove implement" }));
    expect(phaseNames()).toEqual(["Planning", "Ship"]);
    expect(namesIn(box("Planning"))).toEqual(["grill", "spec", "implement"]);
    await save(user);
    await waitFor(() => expect(notice().textContent).toBe("saved default"));
    expect(laisso.sent[0]!.body).toEqual({ order: ["grill", "spec", "ci", "notify"], phases: [PHASES[0], PHASES[2]] });
  });

  it("merges a Phase whose only new Stage is taken away, and a first Phase into the next", async () => {
    fakeLaisso();
    const { user } = await showForm(PHASED);
    await user.click(split("notify"));
    await user.click(within(box("Phase 4")).getByRole("button", { name: "add a Stage after notify" }));
    await user.click(screen.getByRole("button", { name: "+ Action Stage" }));
    expect(namesIn(box("Phase 4"))).toEqual(["notify", "New Stage"]);
    await user.click(up("notify"));
    expect(namesIn(box("Phase 4"))).toEqual(["New Stage"]);
    await user.click(screen.getByRole("button", { name: "remove the new Stage" }));
    expect(phaseNames()).toEqual(["Planning", "Build", "Ship"]);
    await user.click(screen.getByRole("button", { name: "remove grill" }));
    await user.click(screen.getByRole("button", { name: "remove spec" }));
    expect(phaseNames()).toEqual(["Build", "Ship"]);
    expect(namesIn(box("Build"))).toEqual(["grill", "spec", "implement"]);
  });
});
