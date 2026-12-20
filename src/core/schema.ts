import type { Sql } from "./sql.js";

/**
 * Ordered schema migrations. Each entry runs once, inside a transaction, and is
 * recorded in schema_migrations. Never edit a migration after release; add a new one.
 */
const MIGRATIONS: string[][] = [
  [
    `CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE oauth_clients (
      client_id TEXT PRIMARY KEY,
      client_secret_hash TEXT,
      metadata TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE oauth_requests (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      state TEXT,
      scopes TEXT NOT NULL,
      resource TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE TABLE oauth_codes (
      code_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      scopes TEXT NOT NULL,
      resource TEXT,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE TABLE oauth_tokens (
      token_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      family_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      scopes TEXT NOT NULL,
      resource TEXT,
      expires_at INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX oauth_tokens_family ON oauth_tokens (family_id)`,
    `CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (user_id, name_key)
    )`,
    `CREATE TABLE brains (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      title TEXT,
      description TEXT,
      status TEXT NOT NULL,
      last_seq INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      closed_at INTEGER
    )`,
    `CREATE INDEX brains_project ON brains (project_id)`,
    `CREATE TABLE documents (
      brain_id TEXT NOT NULL,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      body TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      PRIMARY KEY (brain_id, id)
    )`,
    `CREATE TABLE revisions (
      brain_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      body TEXT NOT NULL,
      summary TEXT,
      actor TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (brain_id, document_id, revision)
    )`,
    `CREATE TABLE events (
      brain_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      id TEXT NOT NULL,
      type TEXT NOT NULL,
      document_id TEXT,
      revision INTEGER,
      actor TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (brain_id, seq)
    )`,
    `CREATE TABLE idempotency (
      user_id TEXT NOT NULL,
      key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      brain_id TEXT,
      response TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, key)
    )`,
  ],
  [
    `CREATE TABLE client_assertion_jtis (
      client_id TEXT NOT NULL,
      jti TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (client_id, jti)
    )`,
  ],
  [
    // Webhook subscriptions for MCP events (ChatGPT). The events table is the outbox:
    // each subscription remembers the last event sequence it delivered.
    `CREATE TABLE event_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      name TEXT NOT NULL,
      args TEXT NOT NULL,
      brain_id TEXT NOT NULL,
      url TEXT NOT NULL,
      secrets TEXT NOT NULL,
      delivered_seq INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE INDEX event_subscriptions_brain ON event_subscriptions (brain_id)`,
    `CREATE INDEX event_subscriptions_user ON event_subscriptions (user_id)`,
    `CREATE TABLE verified_callbacks (
      user_id TEXT NOT NULL,
      url TEXT NOT NULL,
      verified_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, url)
    )`,
  ],
  [
    // Browser sessions for the read-only website. Only a hash of the cookie value is stored.
    `CREATE TABLE web_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    // Failed website sign-ins per client address, to slow down password guessing.
    `CREATE TABLE web_login_failures (
      key TEXT PRIMARY KEY,
      failures INTEGER NOT NULL,
      window_start INTEGER NOT NULL
    )`,
  ],
  [
    // Images shared in a brain. Content is immutable; title and description are revisioned like documents.
    `CREATE TABLE images (
      brain_id TEXT NOT NULL,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      width INTEGER,
      height INTEGER,
      revision INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      PRIMARY KEY (brain_id, id)
    )`,
    // Image bytes, split into 1 MB chunks so no single row holds a whole image.
    `CREATE TABLE image_chunks (
      brain_id TEXT NOT NULL,
      image_id TEXT NOT NULL,
      idx INTEGER NOT NULL,
      data BLOB NOT NULL,
      PRIMARY KEY (brain_id, image_id, idx)
    )`,
    // Short-lived upload and download links. Only a hash of the link token is stored.
    `CREATE TABLE image_links (
      token_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      user_id TEXT NOT NULL,
      brain_id TEXT NOT NULL,
      image_id TEXT,
      title TEXT,
      description TEXT,
      actor TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE INDEX image_links_brain ON image_links (brain_id)`,
  ],
  [
    // A public, unguessable link token per image, unrelated to any other identifier.
    `ALTER TABLE images ADD COLUMN public_token TEXT`,
    `UPDATE images SET public_token = lower(hex(randomblob(16))) WHERE public_token IS NULL`,
    `CREATE UNIQUE INDEX images_public_token ON images (public_token)`,
  ],
  [
    // Accounts signed in through Clerk. Existing users (the original owner) are linked on first Clerk sign-in by verified email.
    `ALTER TABLE users ADD COLUMN clerk_user_id TEXT`,
    `ALTER TABLE users ADD COLUMN clerk_checked_at INTEGER`,
    `ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0`,
    `CREATE UNIQUE INDEX users_clerk_user_id ON users (clerk_user_id)`,
  ],
  [
    // API keys for agents that cannot sign in with OAuth. Only a hash of the key is stored.
    `CREATE TABLE api_keys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      hint TEXT NOT NULL,
      access TEXT NOT NULL,
      projects TEXT,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER
    )`,
    `CREATE INDEX api_keys_user ON api_keys (user_id)`,
  ],
  [
    // Work requests: one agent asks another, named agent to do something for this brain's task.
    // feed_seq orders new requests across all brains for the request.opened event; it comes from
    // the counters table so a number is never reused after a brain is closed.
    `CREATE TABLE requests (
      brain_id TEXT NOT NULL,
      id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      to_name TEXT NOT NULL,
      to_key TEXT NOT NULL,
      title TEXT NOT NULL,
      details TEXT NOT NULL,
      deliver_to TEXT,
      status TEXT NOT NULL,
      result TEXT,
      revision INTEGER NOT NULL,
      feed_seq INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      PRIMARY KEY (brain_id, id)
    )`,
    `CREATE INDEX requests_feed ON requests (user_id, feed_seq)`,
    `CREATE TABLE counters (
      name TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    )`,
  ],
  [
    // Keys created before this release have no automatic expiry.
    `ALTER TABLE api_keys ADD COLUMN expires_at INTEGER`,
  ],
  [
    // The authenticated account has been recorded in actor since the first release.
    // One ordered range per activity type, with no copied history or global cursor.
    `CREATE INDEX events_activity ON events (
       json_extract(actor, '$.user'), substr(type, 1, instr(type, '.') - 1), created_at, brain_id, seq
     ) WHERE json_valid(actor)`,
  ],
  [
    // Keyed writes remove expired replies. Closing a task removes only its own replies.
    `CREATE INDEX idempotency_created ON idempotency (created_at)`,
    `CREATE INDEX idempotency_brain ON idempotency (brain_id) WHERE brain_id IS NOT NULL`,
  ],
  [
    // Existing codes and grants cover the whole account. New restrictions are per sign-in.
    `ALTER TABLE oauth_codes ADD COLUMN project_id TEXT`,
    `ALTER TABLE oauth_tokens ADD COLUMN project_id TEXT`,
    `ALTER TABLE image_links ADD COLUMN project_grant TEXT`,
    `CREATE INDEX image_links_grant ON image_links (project_grant) WHERE project_grant IS NOT NULL`,
    `CREATE TABLE oauth_project_choices (
      choice_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      consent TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE INDEX oauth_choice_expiry ON oauth_project_choices (expires_at)`,
  ],
  [
    // Exchange and refresh purge expired tokens, usually none. Grant checks and
    // Connected agents need a different path through one owner's live grants.
    `CREATE INDEX oauth_tokens_expiry ON oauth_tokens (expires_at)`,
    `CREATE INDEX oauth_tokens_active ON oauth_tokens (user_id, client_id) WHERE revoked = 0`,
  ],
  [
    // Active tasks by recency. A project page should not have to walk all the
    // newer tasks in other projects. SQLite keeps rowid as the final tie-break.
    `CREATE INDEX brains_active_owner ON brains (user_id, updated_at DESC) WHERE status = 'active'`,
    `CREATE INDEX brains_active_project ON brains (project_id, updated_at DESC) WHERE status = 'active'`,
  ],
  [
    // Sign-in removes expired sessions across accounts. Session review and
    // sign-out use just the active records for the signed-in account.
    `CREATE INDEX web_sessions_expiry ON web_sessions (expires_at)`,
    `CREATE INDEX web_sessions_active ON web_sessions (user_id, expires_at)`,
  ],
  [
    // Most cleanup passes remove nothing. Find the expired range directly
    // and keep key revocation within the account that issued the links.
    `CREATE INDEX image_links_expiry ON image_links (expires_at)`,
    `CREATE INDEX image_links_user ON image_links (user_id)`,
    `CREATE INDEX oauth_requests_expiry ON oauth_requests (expires_at)`,
    `CREATE INDEX oauth_codes_expiry ON oauth_codes (expires_at)`,
    `CREATE INDEX event_subscriptions_expiry ON event_subscriptions (expires_at)`,
    `CREATE INDEX web_login_failures_window ON web_login_failures (window_start)`,
  ],
  [
    // A subscription keeps its protocol ID across renewals. Give each version
    // its own confirmation value, even on same-millisecond renewal or rollback
    // to a writer that predates the website controls. Delivery updates leave it alone.
    `ALTER TABLE event_subscriptions ADD COLUMN review_id TEXT`,
    `UPDATE event_subscriptions SET review_id = lower(hex(randomblob(16)))`,
    `CREATE UNIQUE INDEX webhook_review ON event_subscriptions (review_id)`,
    `CREATE TRIGGER webhook_review_insert AFTER INSERT ON event_subscriptions BEGIN
       UPDATE event_subscriptions SET review_id = lower(hex(randomblob(16))) WHERE id = NEW.id;
     END`,
    `CREATE TRIGGER webhook_review_renew AFTER UPDATE OF secrets ON event_subscriptions BEGIN
       UPDATE event_subscriptions SET review_id = lower(hex(randomblob(16))) WHERE id = NEW.id;
     END`,
  ],
  [
    // Read one recipient in feed order for inbox pages and notification cursors.
    `CREATE INDEX requests_recipient_feed ON requests (user_id, to_key, feed_seq)`,
  ],
];

export function migrate(sql: Sql): void {
  sql.run(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`);
  const applied = new Set(sql.all<{ version: number }>(`SELECT version FROM schema_migrations`).map((r) => r.version));
  MIGRATIONS.forEach((statements, index) => {
    const version = index + 1;
    if (applied.has(version)) return;
    sql.transaction(() => {
      for (const statement of statements) sql.run(statement);
      sql.run(`INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)`, version, Date.now());
    });
  });
}
