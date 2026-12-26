import { backup, DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';

const pattern = /^daily-\d{4}-\d{2}-\d{2}\.db$/;
export function snapshots(file: string) {
  const dir = path.join(path.dirname(file), 'backups');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { dir, names: readdirSync(dir).filter(name => pattern.test(name)).sort().reverse() };
}

function checked(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') throw Error('SQLite-Integritätsprüfung fehlgeschlagen');
    db.prepare('SELECT id FROM users LIMIT 1').get();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Do not run a full SQLite integrity check on every dashboard refresh.
const verified = new Map<string, { stamp: string; ok: boolean }>();
export function lastGoodBackup(file: string, snapshot = snapshots(file)) {
  for (const name of snapshot.names) {
    const target = path.join(snapshot.dir, name);
    try {
      const { size, mtimeMs, ctimeMs } = statSync(target);
      const stamp = [size, mtimeMs, ctimeMs].join('/');
      if (verified.get(target)?.stamp !== stamp) {
        try {
          checked(target).close();
          verified.set(target, { stamp, ok: true });
        } catch { verified.set(target, { stamp, ok: false }); }
      }
      if (verified.get(target)?.ok) return new Date(mtimeMs).toISOString();
    } catch { /* Rotated or not readable. Try an older snapshot. */ }
  }
}

const suffixes = ['', '-wal', '-shm', '-journal'];

/** Work on a private copy. Never open a damaged production database to restore over it. */
async function stage(source: DatabaseSync, folder: string, publish: (copy: string) => void, restoring = false) {
  const tmp = mkdtempSync(path.join(folder, '.snapshot-'));
  const copy = path.join(tmp, 'data.db');
  try {
    await backup(source, copy);
    const db = new DatabaseSync(copy);
    try {
      db.exec('PRAGMA journal_mode=DELETE');
      if (restoring) {
        // Never revive sessions or automatically repeat notifications from a snapshot.
        db.exec("DELETE FROM web_sessions; UPDATE outbox SET status='failed' WHERE status IN ('buffered','sending','retry')");
      }
    } finally { db.close(); }
    checked(copy).close();
    publish(copy);
  } finally {
    for (const s of suffixes) if (existsSync(copy + s)) unlinkSync(copy + s);
    rmdirSync(tmp);
  }
}

export async function dailyBackup(db: DatabaseSync, file: string) {
  const { dir, names } = snapshots(file);
  const name = 'daily-' + new Date().toISOString().slice(0, 10) + '.db';
  if (names.includes(name) && lastGoodBackup(file, { dir, names: [name] })) return;
  const target = path.join(dir, name);
  await stage(db, dir, copy => renameSync(copy, target));
  for (const old of names.filter(n => n !== name).slice(6)) {
    const oldFile = path.join(dir, old);
    verified.delete(oldFile);
    unlinkSync(oldFile);
  }
  db.exec("DELETE FROM action_log WHERE created_at < datetime('now','-90 days'); DELETE FROM outbox WHERE status IN ('sent','cancelled') AND updated < (unixepoch()-2592000)*1000");
}

export async function restore(file: string, name: string) {
  const { dir, names } = snapshots(file);
  if (!names.includes(name)) throw Error('Sicherung auswählen: ' + names.join(', '));
  const source = checked(path.join(dir, name));
  try {
    await stage(source, path.dirname(file), copy => {
      const prior = path.join(dir, 'before-restore-' + Date.now() + '.db');
      if (suffixes.some(s => existsSync(prior + s))) throw Error('Sicherung des bisherigen Stands existiert bereits.');
      const moved: string[] = [];
      try {
        // Preserve the exact old bytes, including any uncheckpointed WAL, even on corruption.
        for (const s of suffixes) if (existsSync(file + s)) {
          renameSync(file + s, prior + s);
          moved.push(s);
        }
        renameSync(copy, file);
      } catch (error) {
        for (const s of moved.reverse()) renameSync(prior + s, file + s);
        throw error;
      }
    }, true);
  } finally { source.close(); }
}
