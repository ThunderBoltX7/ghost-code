/**
 * checkpoints.js — automatic pre-write/pre-edit snapshots for instant /undo.
 *
 * Every mutating tool call (write / edit) records the original content of the
 * target file before changing it. Snapshots are grouped by turn id (one turn
 * equals one user prompt). `/undo` restores the newest turn that still has
 * snapshots, atomically putting every touched file back to its pre-turn state.
 */
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { projectHash } from "./session.js";

const MANIFEST = "manifest.json";
const BACKUPS = "backups";

function toPosix(p) {
  return p.split(path.sep).join("/");
}

export function newTurnId() {
  return `t-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  await fs.rename(tmp, file);
}

async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export class CheckpointManager {
  /**
   * @param {object} options
   * @param {string} options.cwd Workspace root that relative paths resolve against.
   * @param {string} [options.rootDir] Storage root. Defaults to ~/.ghost-code/checkpoints/<project-hash>.
   */
  constructor({ cwd, rootDir }) {
    this.cwd = path.resolve(cwd);
    this.rootDir = rootDir ?? path.join(os.homedir(), ".ghost-code", "checkpoints", projectHash(this.cwd));
    this.activeTurnId = null;
    this._lock = Promise.resolve();
  }

  /** Serialize all manifest mutations. */
  _serial(fn) {
    const run = this._lock.then(fn, fn);
    this._lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Bind subsequent snapshots to a turn. Pass null to detach. */
  setActiveTurn(turnId) {
    this.activeTurnId = turnId ?? null;
  }

  /** Ensure a turn manifest exists and return it. */
  async _manifest(turnId, { create = true } = {}) {
    const dir = path.join(this.rootDir, turnId);
    const file = path.join(dir, MANIFEST);
    let manifest = await readJson(file);
    if (!manifest && create) {
      manifest = {
        turnId,
        createdAt: new Date().toISOString(),
        cwd: this.cwd,
        undone: false,
        undoneAt: null,
        files: [],
      };
      await fs.mkdir(path.join(dir, BACKUPS), { recursive: true });
      await writeJsonAtomic(file, manifest);
    }
    return manifest;
  }

  /**
   * Snapshot the current state of a file before it is modified.
   * Only the first snapshot of a path within a turn is kept, so multi-step
   * edits inside one turn still restore to the true pre-turn content.
   *
   * @param {string} relPath Path relative to the workspace root (posix or native separators).
   * @param {string | null} [turnId] Explicit turn override.
   * @returns {Promise<{ path: string, existed: boolean, firstInTurn: boolean, size: number }>}
   */
  async snapshot(relPath, turnId = this.activeTurnId) {
    const normalized = toPosix(path.normalize(relPath)).replace(/^\.\//, "");
    const id = turnId ?? "loose";
    return this._serial(async () => {
      const manifest = await this._manifest(id);
      const existing = manifest.files.find((entry) => entry.path === normalized);
      if (existing) {
        return { path: normalized, existed: existing.existed, firstInTurn: false, size: existing.size ?? 0 };
      }

      const abs = path.resolve(this.cwd, normalized);
      let content = null;
      try {
        content = await fs.readFile(abs);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }

      const dir = path.join(this.rootDir, id);
      let backup = null;
      if (content !== null) {
        const index = manifest.files.length;
        const safeBase = path.basename(normalized).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 60) || "file";
        backup = `${BACKUPS}/${String(index).padStart(3, "0")}-${safeBase}`;
        await fs.mkdir(path.join(dir, BACKUPS), { recursive: true });
        await fs.writeFile(path.join(dir, backup), content);
      }

      const entry = {
        path: normalized,
        existed: content !== null,
        backup,
        size: content === null ? 0 : content.length,
        takenAt: new Date().toISOString(),
      };
      manifest.files.push(entry);
      await writeJsonAtomic(path.join(dir, MANIFEST), manifest);
      return { path: normalized, existed: entry.existed, firstInTurn: true, size: entry.size };
    });
  }

  /** List all turn manifests, newest first. */
  async history() {
    let names = [];
    try {
      names = await fs.readdir(this.rootDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const manifests = [];
    for (const dirent of names) {
      if (!dirent.isDirectory()) continue;
      const manifest = await readJson(path.join(this.rootDir, dirent.name, MANIFEST));
      if (manifest) manifests.push(manifest);
    }
    manifests.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(b.turnId).localeCompare(String(a.turnId)));
    return manifests;
  }

  /** Files recorded for a turn. */
  async filesForTurn(turnId) {
    const manifest = await this._manifest(turnId, { create: false });
    return manifest?.files ?? [];
  }

  /**
   * Restore the workspace to its pre-turn state.
   *
   * @param {string} [turnId] Specific turn to undo; defaults to the newest undoable turn.
   * @returns {Promise<{ ok: boolean, turnId?: string, restored: string[], removed: string[], files: string[], reason?: string }>}
   */
  async undo(turnId) {
    return this._serial(async () => {
      let target = null;
      if (turnId) {
        target = await this._manifest(turnId, { create: false });
        if (!target) return { ok: false, restored: [], removed: [], files: [], reason: `No checkpoint found for turn ${turnId}.` };
        if (target.undone) return { ok: false, restored: [], removed: [], files: target.files.map((f) => f.path), reason: "That turn was already undone." };
      } else {
        const manifests = await this.history();
        target = manifests.find((m) => !m.undone && m.files.length > 0) ?? null;
        if (!target) {
          return { ok: false, restored: [], removed: [], files: [], reason: "Nothing to undo — no file changes have been recorded in this workspace." };
        }
      }

      const restored = [];
      const removed = [];
      const errors = [];
      const dir = path.join(this.rootDir, target.turnId);

      // Roll back in reverse order so repeated edits to the same path resolve to the first snapshot.
      for (const entry of [...target.files].reverse()) {
        const abs = path.resolve(this.cwd, entry.path);
        try {
          if (entry.existed) {
            const backupAbs = path.join(dir, entry.backup);
            const content = await fs.readFile(backupAbs);
            await fs.mkdir(path.dirname(abs), { recursive: true });
            await fs.writeFile(abs, content);
            restored.push(entry.path);
          } else {
            await fs.rm(abs, { force: true });
            removed.push(entry.path);
          }
        } catch (error) {
          errors.push(`${entry.path}: ${error.message}`);
        }
      }

      target.undone = true;
      target.undoneAt = new Date().toISOString();
      await writeJsonAtomic(path.join(dir, MANIFEST), target);

      if (errors.length > 0) {
        return {
          ok: false,
          turnId: target.turnId,
          restored,
          removed,
          files: target.files.map((f) => f.path),
          reason: `Some files could not be restored: ${errors.join("; ")}`,
        };
      }
      return {
        ok: true,
        turnId: target.turnId,
        restored: [...new Set(restored)],
        removed: [...new Set(removed)],
        files: target.files.map((f) => f.path),
      };
    });
  }

  /** List files that currently exist on disk and differ from their checkpoint state (used by /diff). */
  async modifiedSinceCheckpoint(turnId) {
    const files = await this.filesForTurn(turnId);
    const changed = [];
    const dir = path.join(this.rootDir, turnId);
    for (const entry of files) {
      const abs = path.resolve(this.cwd, entry.path);
      const exists = await pathExists(abs);
      if (entry.existed) {
        if (!exists) {
          changed.push({ path: entry.path, status: "deleted", backup: entry.backup ? path.join(dir, entry.backup) : null });
        } else {
          const [before, after] = await Promise.all([fs.readFile(path.join(dir, entry.backup)), fs.readFile(abs)]);
          if (!before.equals(after)) changed.push({ path: entry.path, status: "modified", backup: path.join(dir, entry.backup) });
        }
      } else if (exists) {
        changed.push({ path: entry.path, status: "created", backup: null });
      }
    }
    return changed;
  }
}

/** Factory mirroring the other core modules. */
export function createCheckpoints({ cwd, rootDir } = {}) {
  return new CheckpointManager({ cwd: cwd ?? process.cwd(), rootDir });
}
