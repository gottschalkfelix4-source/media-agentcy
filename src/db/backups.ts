import { backup, DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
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

export async function dailyBackup(db: DatabaseSync, file: string) {
  const { dir, names } = snapshots(file);
  const name = 'daily-' + new Date().toISOString().slice(0, 10) + '.db';
  if (names.includes(name)) return;
  const target = path.join(dir, name);
  await backup(db, target + '.tmp');
  checked(target + '.tmp').close();
  renameSync(target + '.tmp', target);
  for (const old of names.slice(6)) unlinkSync(path.join(dir, old));
  db.exec("DELETE FROM action_log WHERE created_at < datetime('now','-90 days'); DELETE FROM outbox WHERE status IN ('sent','cancelled') AND updated < (unixepoch()-2592000)*1000");
}

export async function restore(file: string, name: string) {
  const { dir, names } = snapshots(file);
  if (!names.includes(name)) throw Error('Sicherung auswählen: ' + names.join(', '));
  const source = checked(path.join(dir, name));
  try {
    if (existsSync(file)) {
      const current = checked(file);
      try { await backup(current, path.join(dir, 'before-restore-' + Date.now() + '.db')); }
      finally { current.close(); }
    }
    await backup(source, file);
    const restored = new DatabaseSync(file);
    try {
      // Do not reactivate old browser sessions or automatically repeat old notifications.
      restored.exec("DELETE FROM web_sessions; UPDATE outbox SET status='failed' WHERE status IN ('buffered','sending','retry')");
    } finally { restored.close(); }
  } finally { source.close(); }
}
