import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { LaissoHome } from "../server/home.ts";
import { zip, type ZipEntry } from "./zip.ts";

/** The parts of Laisso's home a Backup may hold. Only Settings so far. */
export type BackupPart = "settings";

/** What a Backup says about itself, as `backup.json` inside it. No timestamp, so unchanged files give the same archive. */
export interface BackupManifest {
  laisso: string;
  parts: BackupPart[];
  /** sha256 of each file in the Backup but the manifest, by its path in the archive. */
  files: Record<string, string>;
}

export const MANIFEST_NAME = "backup.json";

export class BackupError extends Error {}

/** A Backup of `parts`, laid out as the home is, with its manifest. */
export function buildBackup(home: LaissoHome, parts: BackupPart[], laissoVersion: string): { archive: Buffer; manifest: BackupManifest } {
  const entries = parts.flatMap((part) => PART_FILES[part](home));
  const files: Record<string, string> = {};
  for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : 1))) files[e.name] = createHash("sha256").update(e.data).digest("hex");
  const manifest: BackupManifest = { laisso: laissoVersion, parts, files };
  const archive = zip([...entries, { name: MANIFEST_NAME, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) }]);
  return { archive, manifest };
}

/** `laisso-backup-YYYYMMDD-HHMMSS.zip`, in local time. */
export function backupFileName(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}`;
  const time = `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  return `laisso-backup-${date}-${time}.zip`;
}

const PART_FILES: Record<BackupPart, (home: LaissoHome) => ZipEntry[]> = {
  settings: (home) => {
    if (!existsSync(home.configFile)) throw new BackupError(`no config.yaml in ${home.root}: is this a Laisso home? Run laisso setup first`);
    const entries: ZipEntry[] = [{ name: "config.yaml", data: readFileSync(home.configFile) }];
    if (existsSync(home.pipelinesDir)) entries.push(...filesUnder(home.root, home.pipelinesDir));
    return entries;
  },
};

/** Every file under `dir`, a symlink to one included, named by its path from `root`. Leftover drafts of an interrupted save are skipped. */
function filesUnder(root: string, dir: string): ZipEntry[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => ({ e, file: path.join(e.parentPath, e.name) }))
    .filter(({ e, file }) => !e.name.endsWith(".tmp") && (e.isFile() || (e.isSymbolicLink() && statSync(file, { throwIfNoEntry: false })?.isFile())))
    .map(({ file }) => ({ name: path.relative(root, file).split(path.sep).join("/"), data: readFileSync(file) }));
}
