import { describe, it, expect, vi, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { ensureHome, resolveHome } from "../src/server/home.ts";
import { backup } from "../src/cli/backup.ts";
import { findPackageRoot } from "../src/package-root.ts";

/** Each file in a zip by name, read through the central directory and checked against its CRC. */
function unzip(archive: Buffer): Map<string, Buffer> {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    expect(archive.readUInt32LE(at)).toBe(0x02014b50);
    const crc = archive.readUInt32LE(at + 16);
    const packed = archive.readUInt32LE(at + 20);
    const nameLength = archive.readUInt16LE(at + 28);
    const local = archive.readUInt32LE(at + 42);
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    const dataAt = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = inflateRawSync(archive.subarray(dataAt, dataAt + packed));
    expect(crc32(data), name).toBe(crc);
    files.set(name, data);
    at += 46 + nameLength;
  }
  return files;
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function makeHome() {
  const root = mkdtempSync(path.join(tmpdir(), "laisso-backup-"));
  const env = { LAISSO_HOME: path.join(root, "home") };
  const home = resolveHome(env);
  ensureHome(home, env);
  const out = path.join(root, "out");
  mkdirSync(out);
  return { root, env, home, out };
}

const AT = new Date(2026, 11, 3, 14, 5, 9);

async function run(env: NodeJS.ProcessEnv, cwd: string, extra: { out?: string; json?: boolean; now?: Date } = {}) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const code = await backup({ env, cwd, out: extra.out, json: extra.json ?? false, now: () => extra.now ?? AT });
  const result = { code, stdout: log.mock.calls.map((c) => c.join(" ")).join("\n"), stderr: err.mock.calls.map((c) => c.join(" ")).join("\n") };
  log.mockRestore();
  err.mockRestore();
  return result;
}

afterEach(() => vi.restoreAllMocks());

describe("laisso backup", () => {
  it("zips config.yaml and the Pipelines, laid out as the home is, with a manifest", async () => {
    const { env, home, out } = makeHome();
    const { code, stdout } = await run(env, out);
    expect(code).toBe(0);
    const file = path.join(out, "laisso-backup-20261203-140509.zip");
    expect(stdout).toContain(file);

    const files = unzip(readFileSync(file));
    expect([...files.keys()]).toEqual(["backup.json", "config.yaml", "pipelines/default.yaml", "pipelines/pr-review.yaml"]);
    expect(files.get("config.yaml")!.equals(readFileSync(home.configFile))).toBe(true);

    const manifest = JSON.parse(files.get("backup.json")!.toString("utf8"));
    expect(manifest).toEqual({
      laisso: findPackageRoot().version,
      parts: ["settings"],
      files: {
        "config.yaml": sha256(readFileSync(home.configFile)),
        "pipelines/default.yaml": sha256(readFileSync(path.join(home.pipelinesDir, "default.yaml"))),
        "pipelines/pr-review.yaml": sha256(readFileSync(path.join(home.pipelinesDir, "pr-review.yaml"))),
      },
    });
  });

  it("gives byte-identical archives for unchanged files, and a different one once a file changes", async () => {
    const { env, home, out } = makeHome();
    await run(env, out, { now: new Date(2026, 0, 1, 9, 0, 0) });
    await run(env, out, { now: new Date(2026, 5, 30, 23, 59, 59) });
    const [first, second] = readdirSync(out).sort().map((f) => readFileSync(path.join(out, f)));
    expect(first!.equals(second!)).toBe(true);

    writeFileSync(path.join(home.pipelinesDir, "mine.yaml"), "name: mine\n");
    await run(env, out, { now: new Date(2026, 6, 1, 0, 0, 0) });
    const third = readFileSync(path.join(out, "laisso-backup-20260701-000000.zip"));
    expect(third.equals(first!)).toBe(false);
    expect(unzip(third).has("pipelines/mine.yaml")).toBe(true);
  });

  it("follows a symlinked Pipeline and skips drafts left by an interrupted save", async () => {
    const { root, env, home, out } = makeHome();
    const elsewhere = path.join(root, "shared.yaml");
    writeFileSync(elsewhere, "name: shared\n");
    symlinkSync(elsewhere, path.join(home.pipelinesDir, "shared.yaml"));
    writeFileSync(path.join(home.pipelinesDir, "default.yaml.4242.tmp"), "half");
    await run(env, out);
    const files = unzip(readFileSync(path.join(out, readdirSync(out)[0]!)));
    expect(files.get("pipelines/shared.yaml")?.toString()).toBe("name: shared\n");
    expect([...files.keys()].some((n) => n.endsWith(".tmp"))).toBe(false);
  });

  it("writes to --out, as a file or into a directory, and never over an existing file", async () => {
    const { root, env, out } = makeHome();
    const named = path.join(root, "mine.zip");
    expect((await run(env, out, { out: named })).code).toBe(0);
    expect(readdirSync(root)).toContain("mine.zip");

    const dir = path.join(root, "elsewhere");
    mkdirSync(dir);
    expect((await run(env, out, { out: "../elsewhere" })).code).toBe(0);
    expect(readdirSync(dir)).toEqual(["laisso-backup-20261203-140509.zip"]);

    const again = await run(env, out, { out: named });
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("already exists");
  });

  it("reports what it wrote as JSON", async () => {
    const { env, home, out } = makeHome();
    const { stdout } = await run(env, out, { json: true });
    expect(JSON.parse(stdout)).toEqual({
      file: path.join(out, "laisso-backup-20261203-140509.zip"),
      home: home.root,
      parts: ["settings"],
      files: ["config.yaml", "pipelines/default.yaml", "pipelines/pr-review.yaml"],
    });
  });

  it("refuses a home with no config.yaml", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "laisso-backup-"));
    const { code, stderr } = await run({ LAISSO_HOME: path.join(root, "nothing") }, root);
    expect(code).toBe(1);
    expect(stderr).toContain("no config.yaml");
    expect(readdirSync(root)).toEqual([]);
  });

  it("writes a zip that unzip accepts", async () => {
    let hasUnzip = true;
    try {
      execFileSync("unzip", ["-v"], { stdio: "ignore" });
    } catch {
      hasUnzip = false;
    }
    if (!hasUnzip) return;
    const { env, out } = makeHome();
    await run(env, out);
    const file = path.join(out, readdirSync(out)[0]!);
    expect(() => execFileSync("unzip", ["-tq", file], { stdio: "pipe" })).not.toThrow();
  });
});
