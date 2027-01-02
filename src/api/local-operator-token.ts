import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export function localOperatorTokenPath(env: NodeJS.ProcessEnv): string {
  return path.resolve(env.HEIMDALL_OPERATOR_TOKEN_FILE || path.join(homedir(), ".heimdall", "operator-token"));
}

/** Refuse unsafe files instead of following links or silently changing permissions. */
export function readLocalOperatorToken(file: string): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
      throw new Error("operator token must be a private, user-owned regular file (0600)");
    }
    const token = readFileSync(fd, "utf8").trim();
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("invalid local operator token file");
    return token;
  } finally {
    closeSync(fd);
  }
}

/** Publish a complete token atomically, without replacing another process's token. */
export function ensureLocalOperatorToken(file: string): string {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (process.platform !== "win32" && ((stat.mode & 0o022) !== 0 || stat.uid !== process.getuid?.()))) {
    throw new Error("operator token directory must be user-owned and not writable by others");
  }
  try {
    return readLocalOperatorToken(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = path.join(dir, `.operator-token-${randomUUID()}`);
  writeFileSync(temporary, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 });
  try {
    try {
      linkSync(temporary, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    unlinkSync(temporary);
  }
  return readLocalOperatorToken(file);
}
