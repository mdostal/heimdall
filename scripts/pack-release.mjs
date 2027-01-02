// Prepare release assets locally. This script never publishes anything.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = path.resolve(process.argv[2] || path.join(root, "release"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
function run(args, cwd) {
  const result = spawnSync(npm, args, { cwd, encoding: "utf8", shell: process.platform === "win32" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || `npm ${args.join(" ")} failed`);
  return result.stdout;
}

run(["run", "build"], root);
mkdirSync(output, { recursive: true });
const staging = mkdtempSync(path.join(tmpdir(), "heimdall-release-"));
try {
  const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  // Consumers install compiled JS and runtime dependencies only. In particular,
  // never ask npm to run prepare/tsc in the global production install.
  delete manifest.scripts;
  delete manifest.devDependencies;
  for (const entry of [...manifest.files, "LICENSE"]) {
    cpSync(path.join(root, entry), path.join(staging, entry), { recursive: true });
  }
  // Internal reporter utilities are not imported by the installed service.
  rmSync(path.join(staging, "dist", "hive"), { recursive: true, force: true });
  writeFileSync(path.join(staging, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const [packed] = JSON.parse(run(["pack", "--ignore-scripts", "--json", "--pack-destination", output], staging));
  renameSync(path.join(output, packed.filename), path.join(output, "pantheon-heimdall.tgz"));
  cpSync(path.join(root, "scripts/install.sh"), path.join(output, "install.sh"));
  writeFileSync(path.join(output, "SHA256SUMS"), ["pantheon-heimdall.tgz", "install.sh"].map(name =>
    `${createHash("sha256").update(readFileSync(path.join(output, name))).digest("hex")}  ${name}\n`).join(""));
  console.log(`Prepared ${manifest.name}@${manifest.version} in ${output}. Publication requires owner approval.`);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
