import { randomBytes } from 'node:crypto';
import { transaction } from './db.js';
import type { RepoContext } from './db.js';
import { num } from './json.js';
import type { Row } from './json.js';

/** A snapshot taken through the manager (the backend owns the data; this is the index). */
export interface SnapshotRecord {
  sandboxId: string;
  /** The id the backend returned; what `restore` takes. */
  snapshotId: string;
  name: string;
  createdAt: number;
}

function toSnapshot(r: Row): SnapshotRecord {
  return {
    sandboxId: r['sandbox_id'] as string,
    snapshotId: r['snapshot_id'] as string,
    name: r['name'] as string,
    createdAt: num(r['created_at']),
  };
}

/** Placeholder rows for snapshots being taken (see `reserve`). */
const PENDING = 'pending:';
/**
 * A placeholder not renewed for this long is left over from a process that ended mid-snapshot
 * (a running snapshot renews its placeholder every `PENDING_RENEW_MS`, see `touch`).
 */
const PENDING_MAX_AGE_MS = 30 * 60 * 1000;
export const PENDING_RENEW_MS = 5 * 60 * 1000;

export class Snapshots {
  private readonly ctx: RepoContext;

  constructor(ctx: RepoContext) {
    this.ctx = ctx;
  }

  /** Record (or re-record: same id replaces the name/time) a snapshot of a sandbox. */
  add(input: { sandboxId: string; snapshotId: string; name: string }): SnapshotRecord {
    this.ctx.db
      .prepare(
        `INSERT INTO snapshots (sandbox_id, snapshot_id, name, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(sandbox_id, snapshot_id) DO UPDATE SET name = excluded.name, created_at = excluded.created_at`,
      )
      .run(input.sandboxId, input.snapshotId, input.name, this.ctx.now());
    return this.get(input.sandboxId, input.snapshotId)!;
  }

  /**
   * Reserves `name` for a snapshot about to be taken, in one transaction with the count, so that
   * parallel calls (also from other processes) cannot all pass a limit of `max` distinct names.
   * Returns the id of a placeholder row to `delete` when the snapshot is recorded or failed, or
   * `undefined` when the sandbox has `max` names already and `name` is not one of them.
   */
  reserve(sandboxId: string, name: string, max: number): string | undefined {
    return transaction(this.ctx.db, () => {
      this.ctx.db
        .prepare(
          `DELETE FROM snapshots WHERE sandbox_id = ? AND snapshot_id LIKE '${PENDING}%' AND created_at < ?`,
        )
        .run(sandboxId, this.ctx.now() - PENDING_MAX_AGE_MS);
      const names = new Set(
        this.ctx.db
          .prepare('SELECT name FROM snapshots WHERE sandbox_id = ?')
          .all(sandboxId)
          .map((r) => r['name'] as string),
      );
      if (names.size >= max && !names.has(name)) return undefined;
      const id = `${PENDING}${randomBytes(8).toString('hex')}`;
      this.ctx.db
        .prepare(
          'INSERT INTO snapshots (sandbox_id, snapshot_id, name, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(sandboxId, id, name, this.ctx.now());
      return id;
    });
  }

  /** Keeps a placeholder of `reserve` alive while its snapshot is still being taken. */
  touch(sandboxId: string, placeholderId: string): void {
    this.ctx.db
      .prepare('UPDATE snapshots SET created_at = ? WHERE sandbox_id = ? AND snapshot_id = ?')
      .run(this.ctx.now(), sandboxId, placeholderId);
  }

  get(sandboxId: string, snapshotId: string): SnapshotRecord | undefined {
    const row = this.ctx.db
      .prepare('SELECT * FROM snapshots WHERE sandbox_id = ? AND snapshot_id = ?')
      .get(sandboxId, snapshotId);
    return row ? toSnapshot(row) : undefined;
  }

  /** Oldest first. */
  list(sandboxId: string): SnapshotRecord[] {
    return this.ctx.db
      .prepare(
        `SELECT * FROM snapshots WHERE sandbox_id = ? AND snapshot_id NOT LIKE '${PENDING}%' ORDER BY created_at, rowid`,
      )
      .all(sandboxId)
      .map(toSnapshot);
  }

  /** Every recorded snapshot of every sandbox, oldest first. */
  listAll(): SnapshotRecord[] {
    return this.ctx.db
      .prepare(
        `SELECT * FROM snapshots WHERE snapshot_id NOT LIKE '${PENDING}%' ORDER BY created_at, rowid`,
      )
      .all()
      .map(toSnapshot);
  }

  /** Forget one snapshot (it was deleted). */
  delete(sandboxId: string, snapshotId: string): boolean {
    return (
      num(
        this.ctx.db
          .prepare('DELETE FROM snapshots WHERE sandbox_id = ? AND snapshot_id = ?')
          .run(sandboxId, snapshotId).changes,
      ) > 0
    );
  }

  /** Forget all snapshots of a sandbox (it was removed). */
  deleteAll(sandboxId: string): number {
    return num(
      this.ctx.db.prepare('DELETE FROM snapshots WHERE sandbox_id = ?').run(sandboxId).changes,
    );
  }
}
