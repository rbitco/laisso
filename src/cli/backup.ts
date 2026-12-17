import { existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveHome } from "../server/home.ts";
import { findPackageRoot } from "../package-root.ts";
import { backupFileName, BackupError, buildBackup } from "../backup/backup.ts";

export interface BackupOptions {
  /** A file to write, or a directory to write the dated file into; the current directory when not given. */
  out?: string;
  json: boolean;
  /** LAISSO_HOME and HOME are read from here: the process's own unless a test says otherwise. */
  env?: NodeJS.ProcessEnv;
  /** The directory a relative or absent --out is taken from: the process's own unless a test says otherwise. */
  cwd?: string;
  now?: () => Date;
}

/**
 * `laisso backup`: write a Backup of the Laisso home's Settings to a zip. Needs no running Laisso, and refuses to
 * overwrite a file already there.
 */
export async function backup(opts: BackupOptions): Promise<number> {
  const home = resolveHome(opts.env ?? process.env);
  const cwd = opts.cwd ?? process.cwd();
  const name = backupFileName((opts.now ?? (() => new Date()))());
  const target = opts.out === undefined ? path.join(cwd, name) : path.resolve(cwd, opts.out);
  const file = existsSync(target) && statSync(target).isDirectory() ? path.join(target, name) : target;
  if (existsSync(file)) {
    console.error(`${file} already exists; pass --out to write somewhere else`);
    return 1;
  }
  try {
    const { archive, manifest } = buildBackup(home, ["settings"], findPackageRoot().version);
    writeFileSync(file, archive, { flag: "wx" });
    const files = Object.keys(manifest.files);
    if (opts.json) console.log(JSON.stringify({ file, home: home.root, parts: manifest.parts, files }, null, 2));
    else console.log(`backed up ${manifest.parts.join(", ")} from ${home.root} (${files.length} files) to ${file}`);
    return 0;
  } catch (error) {
    if (error instanceof BackupError) {
      console.error(error.message);
      return 1;
    }
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "EACCES")) {
      console.error(`cannot write ${file}: ${error.message}`);
      return 1;
    }
    throw error;
  }
}
