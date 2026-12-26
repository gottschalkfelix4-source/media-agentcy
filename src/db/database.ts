import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    wa_id TEXT NOT NULL UNIQUE,          -- phone number digits (or "lid:<id>" if unknown)
    wa_jid TEXT,                         -- last chat JID we got a message from (used for replies)
    display_name TEXT,
    push_name TEXT,
    status TEXT NOT NULL DEFAULT 'pending',   -- pending | active | blocked
    role TEXT NOT NULL DEFAULT 'user',        -- user | admin
    jellyfin_user_id TEXT,
    jellyfin_username TEXT,
    plex_username TEXT,
    seerr_user_id INTEGER,
    ombi_username TEXT,
    summary TEXT,                        -- rolling conversation summary (long-term memory)
    admin_notified_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at TEXT
  );

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    role TEXT NOT NULL,                  -- user | assistant | event
    content TEXT NOT NULL,
    summarized INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_messages_user ON messages(user_id, id);

  CREATE TABLE facts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    fact TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'agent',  -- agent | admin | summary
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_facts_user ON facts(user_id);

  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    status TEXT NOT NULL DEFAULT 'open',   -- open | auto_fixing | escalated | resolved | closed
    severity TEXT NOT NULL DEFAULT 'normal', -- low | normal | high | critical
    category TEXT NOT NULL DEFAULT 'other',
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    media_ref TEXT,                        -- JSON
    diagnosis TEXT,
    actions TEXT NOT NULL DEFAULT '[]',    -- JSON array of {at, action, result}
    resolution TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at TEXT
  );
  CREATE INDEX idx_tickets_user ON tickets(user_id, status);

  CREATE TABLE bot_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    source TEXT NOT NULL,                  -- seerr | ombi
    external_id TEXT,                      -- request id in seerr/ombi
    tmdb_id INTEGER,
    media_type TEXT NOT NULL,              -- movie | tv
    title TEXT NOT NULL,
    notified_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE notified (
    source TEXT NOT NULL,
    external_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    notified_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (source, external_id, user_id)
  );

  CREATE TABLE watches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    ticket_id INTEGER REFERENCES tickets(id),
    kind TEXT NOT NULL,                    -- radarr_movie | sonarr_episodes
    ref TEXT NOT NULL,                     -- JSON
    label TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE action_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    ticket_id INTEGER,
    action TEXT NOT NULL,
    details TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE users ADD COLUMN bot_paused INTEGER NOT NULL DEFAULT 0;  -- admin took over the chat
  ALTER TABLE messages ADD COLUMN via TEXT;                            -- NULL = bot/user, 'admin' = written by the admin
  CREATE INDEX idx_messages_created ON messages(created_at);

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE llm_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    kind TEXT NOT NULL,                    -- message | event | summary | console
    model TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_usage_user ON llm_usage(user_id, created_at);

  CREATE TABLE web_sessions (
    token_hash TEXT PRIMARY KEY,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    user_agent TEXT
  );
  `,
  `
  ALTER TABLE bot_requests ADD COLUMN via TEXT;  -- NULL = asked the bot, 'web' = imported from the Jellyseerr/Ombi website
  CREATE INDEX idx_bot_requests_user ON bot_requests(user_id, source, external_id);
  `,
  `
  ALTER TABLE users ADD COLUMN digest INTEGER NOT NULL DEFAULT 1;  -- weekly "new on the server" message, 0 = opted out
  `,
  `
  CREATE TABLE handoffs (                  -- legacy handoff archive
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
    kind TEXT NOT NULL,                    -- ticket | outage
    token_hash TEXT NOT NULL UNIQUE,       -- historical callback digest
    status TEXT NOT NULL DEFAULT 'sent',   -- sent | working | fixed | failed | needs_admin | send_failed
    summary TEXT NOT NULL,
    last_message TEXT,
    reminded INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_handoffs_ticket ON handoffs(ticket_id);
  `,
  `
  CREATE INDEX idx_action_user ON action_log(user_id, action, created_at);
  CREATE INDEX idx_action_ticket ON action_log(ticket_id);
  `,
  `
  CREATE TABLE cleanup_offers (            -- "fully watched, may it be deleted?" questions to the requester
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    tmdb_id INTEGER NOT NULL,
    media_type TEXT NOT NULL,              -- movie | tv
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'asked',  -- asked | agreed | declined | deleted | rejected
    ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
    asked_at TEXT NOT NULL DEFAULT (datetime('now')),
    answered_at TEXT
  );
  CREATE INDEX idx_cleanup_user ON cleanup_offers(user_id, status);
  `,
  `
  ALTER TABLE users ADD COLUMN silo_username TEXT;  -- Silo login account (its profiles count together)
  ALTER TABLE users ADD COLUMN email TEXT;          -- contact address, needed to create a Silo account
  `,
  `
  CREATE TABLE outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode TEXT NOT NULL, payload TEXT NOT NULL, reply TEXT, recipient TEXT,
    status TEXT NOT NULL DEFAULT 'buffered', attempts INTEGER NOT NULL DEFAULT 0,
    due INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX outbox_buffer ON outbox(user_id,mode) WHERE status='buffered';
  CREATE INDEX outbox_due ON outbox(status,due);
  CREATE TABLE follows (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL, tmdb INTEGER NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL,
    PRIMARY KEY(user_id,type,tmdb)
  );
  `,
  `
  -- A status lookup used to create exactly the same rows as a real bot order.
  -- Keep the history, but trust only orders backed by an actual submission.
  -- Web rows are bound to their service account on the next verified sync.
  ALTER TABLE bot_requests ADD COLUMN owner_key TEXT;
  CREATE INDEX idx_request_source ON bot_requests(source, external_id);
  DELETE FROM kv WHERE key='requests_full_sync';
  UPDATE bot_requests AS b SET owner_key='bot' WHERE via IS NULL AND EXISTS (
    SELECT 1 FROM action_log a WHERE a.action='request_media' AND a.user_id=b.user_id
      AND json_valid(a.details)
      AND json_extract(a.details,'$.mediaType')=b.media_type
      AND json_extract(a.details,'$.tmdbId')=b.tmdb_id
      AND ((b.source='seerr' AND CAST(json_extract(a.details,'$.requestId') AS TEXT)=b.external_id)
        OR (b.source='ombi' AND json_extract(a.details,'$.via')='ombi'
            AND abs(unixepoch(a.created_at)-unixepoch(b.created_at))<=5))
  );
  -- Old availability batches have no verifiable request reference. Remove only
  -- these facts and discard any cached combined wording, including on retries.
  UPDATE outbox SET reply=NULL, payload=(
    SELECT json_group_array(json(value)) FROM json_each(outbox.payload)
    WHERE coalesce(json_extract(value,'$.key'),'') NOT GLOB 'available:*'
      AND coalesce(json_extract(value,'$.key'),'') NOT GLOB 'partial:*'
  ) WHERE status IN ('buffered','sending','retry','failed')
    AND EXISTS (SELECT 1 FROM json_each(outbox.payload)
      WHERE json_extract(value,'$.key') GLOB 'available:*' OR json_extract(value,'$.key') GLOB 'partial:*');
  UPDATE outbox SET status='cancelled' WHERE status IN ('buffered','sending','retry','failed') AND payload='[]';
  `,
  `
  ALTER TABLE bot_requests ADD COLUMN source_issue TEXT;
  CREATE INDEX idx_requests_pending ON bot_requests(user_id, created_at DESC) WHERE notified_at IS NULL;
  `,
  `
  -- Keep the original external IDs reserved even after a title leaves the active lists.
  ALTER TABLE bot_requests ADD COLUMN archived_at TEXT;
  ALTER TABLE bot_requests ADD COLUMN issue_since TEXT;
  UPDATE bot_requests SET issue_since=datetime('now') WHERE source_issue IS NOT NULL;
  UPDATE bot_requests AS r SET archived_at=datetime('now') WHERE notified_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM cleanup_offers o WHERE o.status='deleted' AND o.media_type=r.media_type AND o.tmdb_id=r.tmdb_id
      AND datetime(o.answered_at) >= datetime(r.notified_at) AND datetime(o.answered_at) >= datetime(r.created_at)
  );
  ALTER TABLE cleanup_offers ADD COLUMN request_id INTEGER REFERENCES bot_requests(id) ON DELETE SET NULL;
  ALTER TABLE cleanup_offers ADD COLUMN recipient TEXT;
  -- Old approvals have no provable link to an individual request or phone.
  UPDATE tickets SET status='resolved', resolved_at=datetime('now'), resolution='Alte Löschfreigabe ohne eindeutigen Anfragebezug aufgehoben'
    WHERE id IN (SELECT ticket_id FROM cleanup_offers WHERE status='agreed');
  UPDATE cleanup_offers SET status='expired' WHERE status IN ('asked','agreed');
  `,
];

export function openDatabase(file: string): DatabaseSync {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return db;
}
