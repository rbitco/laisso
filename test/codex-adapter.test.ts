import { describe, it, expect, afterEach } from "vitest";
import { homedir } from "node:os";
import path from "node:path";
import { codexAdapter } from "../src/runner/codex.ts";
import type { RunRequest } from "../src/runner/adapter.ts";
import { EFFORTS, PERMISSIONS, type ProfileConfig } from "../src/server/config.ts";
import { runnerFixture } from "./harness.ts";

// Seam two: the Codex adapter as pure functions against output recorded from
// codex-cli 0.157.1, and findSession against its recorded thread table.

const fixture = (name: string) => runnerFixture("codex", name);
const fixturesHome = path.join(import.meta.dirname, "fixtures", "codex");

const request: RunRequest = {
  stage: "implement",
  prompt: "Do the work described by the Ticket.",
  skills: ["implement", "tdd"],
  context: { id: "01J8ZK3M9Q4R5S6T7V8W9X0Y1Z", reference: "APP-12", repo: "app", branch: "APP-12-add-dark-mode", base: "main", title: "Add dark mode", body: "A toggle in settings.", prs: [] },
  cwd: "/tmp/laisso-fixture/worktree",
  mode: "headless",
  sessionId: "3e728ae2-8d99-42f3-a7ba-6066de05d169",
  limits: { wallTimeMs: 60_000, remainingSpendUsd: 4.5 },
  profile: { runner: "codex" },
};

describe("codex adapter command", () => {
  it("builds a headless codex exec with approvals never, workspace-write with network, JSON, the worktree, and skills as link-form mentions", () => {
    const cmd = codexAdapter.command(request);
    expect(cmd.argv.slice(0, 11)).toEqual(["codex", "-a", "never", "exec", "--json", "-C", "/tmp/laisso-fixture/worktree", "-s", "workspace-write", "-c", "sandbox_workspace_write.network_access=true"]);
    const skills = path.join(homedir(), ".agents", "skills");
    expect(cmd.argv.at(-1)).toBe(
      [
        `[$implement](${skills}/implement/SKILL.md)`,
        `[$tdd](${skills}/tdd/SKILL.md)`,
        "",
        "You are working Laisso Ticket 01J8ZK3M9Q4R5S6T7V8W9X0Y1Z (APP-12) in repo app on branch APP-12-add-dark-mode, Stage implement.",
        "Title: Add dark mode",
        "",
        "A toggle in settings.",
        "",
        "Open this Ticket's PRs against main ($LAISSO_BASE), its Target Branch.",
        "If you open a PR on a branch other than APP-12-add-dark-mode, run `laisso pr link <url>` so Laisso tracks it as this Ticket's; for a PR you only read, add --referenced. `laisso pr list --json` shows the Ticket's PRs as they are now.",
        "",
        "Do the work described by the Ticket.",
      ].join("\n"),
    );
    expect(cmd.argv).toHaveLength(12);
    expect(cmd.cwd).toBe(request.cwd);
    expect(cmd.env.LAISSO_SESSION).toBe(request.sessionId);
    expect(cmd.stdin).toBeUndefined();
    // Codex has no budget flag: Laisso enforces every limit itself.
    expect(codexAdapter.honours).toEqual([]);
    expect(codexAdapter.sessionIds).toBe("runner");
  });

  it("takes the skills directory from the profile's skills_dir, its model under -m, and its args after", () => {
    const cmd = codexAdapter.command({ ...request, profile: { runner: "codex", skills_dir: "/repo/.agents/skills", model: "gpt-5-codex", args: ["-c", "x=1"] } });
    expect(cmd.argv.slice(11, 15)).toEqual(["-m", "gpt-5-codex", "-c", "x=1"]);
    expect(cmd.argv).toHaveLength(16);
    expect(cmd.argv.at(-1)!.startsWith("[$implement](/repo/.agents/skills/implement/SKILL.md)\n[$tdd](/repo/.agents/skills/tdd/SKILL.md)\n\n")).toBe(true);
  });

  it("gives the model once under -m in every form, and none without one", () => {
    const profile = { runner: "codex" as const, model: "gpt-5-codex" };
    const forms = [
      codexAdapter.command({ ...request, profile }),
      codexAdapter.command({ ...request, profile, resume: true, runnerSessionId: "t" }),
      codexAdapter.command({ ...request, profile, mode: "terminal" }),
      codexAdapter.command({ ...request, profile, mode: "terminal", resume: true, runnerSessionId: "t" }),
    ];
    for (const cmd of forms) expect(cmd.argv.filter((a) => a === "-m")).toHaveLength(1);
    expect(forms[3]!.argv).toEqual(["codex", "resume", "t", "-s", "workspace-write", "-c", "sandbox_workspace_write.network_access=true", "-m", "gpt-5-codex"]);
    expect(codexAdapter.command(request).argv).not.toContain("-m");
  });

  it("resumes a headless run through exec resume on the thread id Codex assigned, with the sandbox set top-level", () => {
    const cmd = codexAdapter.command({ ...request, resume: true, runnerSessionId: "01a0e17d-746e-7123-93ce-e3f3b05e8375" });
    expect(cmd.argv.slice(0, 11)).toEqual(["codex", "-a", "never", "-s", "workspace-write", "-c", "sandbox_workspace_write.network_access=true", "exec", "resume", "--json", "01a0e17d-746e-7123-93ce-e3f3b05e8375"]);
    expect(cmd.argv).not.toContain("-C");
    expect(cmd.cwd).toBe(request.cwd);
    expect(cmd.env.LAISSO_SESSION).toBe(request.sessionId);
  });

  it("builds an interactive terminal command in the worktree with the prompt, and resumes by thread id", () => {
    const opened = codexAdapter.command({ ...request, mode: "terminal", name: "Laisso: APP-12 grill", skills: ["grilling"], prompt: null });
    expect(opened.argv.slice(0, 3)).toEqual(["codex", "-s", "workspace-write"]);
    expect(opened.argv.at(-1)!.startsWith("[$grilling](")).toBe(true);
    expect(opened.argv).not.toContain("exec");
    const resumed = codexAdapter.command({ ...request, mode: "terminal", resume: true, runnerSessionId: "01a0e17d-746e-7123-93ce-e3f3b05e8375", name: "Laisso: APP-12 grill" });
    expect(resumed.argv).toEqual(["codex", "resume", "01a0e17d-746e-7123-93ce-e3f3b05e8375", "-s", "workspace-write", "-c", "sandbox_workspace_write.network_access=true"]);
    // LAISSO_SESSION always names Laisso's own row, whatever Codex calls the thread.
    expect(resumed.env.LAISSO_SESSION).toBe(request.sessionId);
  });

  it("has no transcript path to promise before the thread exists", () => {
    expect(codexAdapter.transcriptPath(request)).toBeNull();
  });
});

describe("codex adapter effort and permission", () => {
  const cwd = request.cwd;
  /** Headless, headless resume, terminal and terminal resume under one profile, with the prompt elided. */
  const forms = (profile: ProfileConfig) =>
    [
      codexAdapter.command({ ...request, profile }),
      codexAdapter.command({ ...request, profile, resume: true, runnerSessionId: "t" }),
      codexAdapter.command({ ...request, profile, mode: "terminal", name: "N" }),
      codexAdapter.command({ ...request, profile, mode: "terminal", resume: true, runnerSessionId: "t" }),
    ].map((cmd) => cmd.argv.map((a) => (a.includes("\n") ? "<prompt>" : a)));
  /** `approval` is the root -a the headless forms keep only while permission is unset. */
  const shapes = (permission: string[], approval: string[], extra: string[] = []) => [
    ["codex", ...approval, "exec", "--json", "-C", cwd, ...permission, ...extra, "<prompt>"],
    ["codex", ...approval, ...permission, "exec", "resume", "--json", ...extra, "t", "<prompt>"],
    ["codex", ...permission, ...extra, "<prompt>"],
    ["codex", "resume", "t", ...permission, ...extra],
  ];
  /** Workspace-write turns the network off; Laisso turns it on so `laisso route` reaches localhost. */
  const network = ["-c", "sandbox_workspace_write.network_access=true"];
  const baseline = ["-s", "workspace-write", ...network];
  const never = ["-a", "never"];
  /** Codex refuses a single-value flag given twice in one scope; Laisso never gives one twice at all. */
  const repeats = (argv: string[]) => ["-m", "-s", "-a", "--approve-for-me", "--dangerously-bypass-approvals-and-sandbox"].filter((flag) => argv.filter((a) => a === flag).length > 1);

  it("keeps today's baseline in every form with effort and permission unset", () => {
    expect(forms({ runner: "codex" })).toEqual(shapes(baseline, never));
  });

  it.each(EFFORTS)("passes effort %s as -c model_reasoning_effort in every form, after the model and before the args", (effort) => {
    expect(forms({ runner: "codex", effort })).toEqual(shapes(baseline, never, ["-c", `model_reasoning_effort=${effort}`]));
    expect(forms({ runner: "codex", model: "gpt-5-codex", effort, args: ["-c", "x=1"] })).toEqual(shapes(baseline, never, ["-m", "gpt-5-codex", "-c", `model_reasoning_effort=${effort}`, "-c", "x=1"]));
  });

  const flags = { auto: ["--approve-for-me", ...network], edits: ["-s", "workspace-write", ...network], full: ["--dangerously-bypass-approvals-and-sandbox"] };
  it.each(PERMISSIONS)("emits only %s's flag in place of the baseline sandbox and approval, top-level for exec resume", (permission) => {
    expect(forms({ runner: "codex", permission })).toEqual(shapes([...flags[permission]], []));
    expect(forms({ runner: "codex", model: "m", effort: "high", permission })).toEqual(shapes([...flags[permission]], [], ["-m", "m", "-c", "model_reasoning_effort=high"]));
  });

  it("turns the network on in every workspace-write form, and leaves it alone under full", () => {
    const on = (argv: string[]) => argv.includes("sandbox_workspace_write.network_access=true");
    for (const permission of [undefined, "auto", "edits"] as const) for (const argv of forms({ runner: "codex", permission })) expect(on(argv), argv.join(" ")).toBe(true);
    for (const argv of forms({ runner: "codex", permission: "full" })) expect(on(argv), argv.join(" ")).toBe(false);
  });

  it("never repeats -m, -s or -a in any form, whatever model, effort and permission the profile sets", () => {
    for (const permission of [undefined, ...PERMISSIONS]) {
      for (const effort of [undefined, ...EFFORTS]) {
        for (const model of [undefined, "gpt-5-codex"]) {
          for (const argv of forms({ runner: "codex", model, effort, permission })) expect(repeats(argv), argv.join(" ")).toEqual([]);
        }
      }
    }
  });
});

describe("codex adapter parse", () => {
  it("reads a completed turn: the agent message, usage, and the thread id Codex assigned", () => {
    const outcome = codexAdapter.parse(fixture("success.jsonl"), request);
    expect(outcome).toEqual({
      status: "succeeded",
      sessionId: "01a0e18c-51ac-7eb2-a6c9-cea33285e2d4",
      finalMessage: "OK",
      usage: { input_tokens: 2051, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0 },
      costUsd: null,
      transcriptPath: null,
    });
  });

  it("reads a failed turn as failed with Codex's error", () => {
    const outcome = codexAdapter.parse(fixture("failed.jsonl"), request);
    expect(outcome.status).toBe("failed");
    expect(outcome.sessionId).toBe("01a0e17c-c242-7e80-bd95-97b5c3f3fd48");
    expect(outcome.finalMessage).toMatch(/^unexpected status 401 Unauthorized/);
    expect(outcome.usage).toBeNull();
  });

  it("reads a stream killed mid-turn as interrupted with the thread id, and empty output as interrupted with none", () => {
    expect(codexAdapter.parse(fixture("killed.jsonl"), request)).toMatchObject({ status: "interrupted", sessionId: "01a0e17c-c242-7e80-bd95-97b5c3f3fd48", finalMessage: null });
    expect(codexAdapter.parse("", request)).toMatchObject({ status: "interrupted", sessionId: null });
  });
});

describe("codex adapter findSession", () => {
  const previous = process.env.CODEX_HOME;
  afterEach(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  });

  it("finds the newest thread Codex created in the worktree since the launch, in the thread table under CODEX_HOME", () => {
    process.env.CODEX_HOME = fixturesHome;
    const cwd = "/tmp/laisso-fixture/codexprobe";
    // Two exec threads in that cwd: 06:10:44.934 and 06:11:30.545 UTC on 2026-09-27.
    expect(codexAdapter.findSession({ cwd, launchedAfter: new Date("2026-09-27T06:10:00Z") })).toBe("01a0e17d-746e-7123-93ce-e3f3b05e8375");
    expect(codexAdapter.findSession({ cwd, launchedAfter: new Date("2026-09-27T06:11:00Z") })).toBe("01a0e17d-746e-7123-93ce-e3f3b05e8375");
    expect(codexAdapter.findSession({ cwd, launchedAfter: new Date("2026-09-27T06:12:00Z") })).toBeNull();
    expect(codexAdapter.findSession({ cwd: `${cwd}/work`, launchedAfter: new Date("2026-09-27T06:12:00Z") })).toBe("01a0e18c-51ac-7eb2-a6c9-cea33285e2d4");
    expect(codexAdapter.findSession({ cwd: "/somewhere/else", launchedAfter: new Date(0) })).toBeNull();
  });

  it("finds nothing when Codex has no thread table yet", () => {
    process.env.CODEX_HOME = path.join(fixturesHome, "missing");
    expect(codexAdapter.findSession({ cwd: "/x", launchedAfter: new Date(0) })).toBeNull();
  });
});
