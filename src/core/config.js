/**
 * config.js — user settings saved in ~/.ghost-code/config.json.
 * The file holds API keys, so it is only readable by its owner.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function configPath(home = os.homedir()) {
  return path.join(home, ".ghost-code", "config.json");
}

export async function loadConfig(home) {
  try {
    const value = JSON.parse(await fs.readFile(configPath(home), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export async function saveConfig(home, config) {
  const file = configPath(home);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tmp, file);
}

export function cleanName(name) {
  return String(name ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 40);
}
