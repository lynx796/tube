// All persistent state lives in one SQLite file (Node's built-in node:sqlite, no native deps).
// The playground notebook can open the same file to train on your real data.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

-- One row per session token. id = sha256(token) in hex (the token itself is never stored), or
-- 'h:<name>' when an auth proxy passes the user name. Every other table's "user" column is this id.
CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  settings    TEXT                -- JSON { queue, thumbnails }
);

-- Each user's own library: categories of boxes, edited on the page.
CREATE TABLE IF NOT EXISTS categories (
  id           INTEGER PRIMARY KEY,
  user         TEXT NOT NULL,
  name         TEXT NOT NULL,
  description  TEXT,
  position     INTEGER NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS categories_user ON categories (user, position);

CREATE TABLE IF NOT EXISTS boxes (
  id           INTEGER PRIMARY KEY,
  user         TEXT NOT NULL,
  category_id  INTEGER NOT NULL REFERENCES categories (id) ON DELETE CASCADE,
  position     INTEGER NOT NULL,
  spec         TEXT NOT NULL,     -- JSON { title, description, sources: [{ url, title }], custom, order, limit, moods, sequential, player, auth }
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS boxes_user ON boxes (user, category_id, position);

-- Resolved sources (a playlist, channel, ETH course, single video, search query): cached JSON.
-- Shared between users: two people with the same playlist cause one fetch.
CREATE TABLE IF NOT EXISTS sources (
  id          TEXT PRIMARY KEY,   -- url, or 'explore:<provider>:<query>'
  data        TEXT,               -- JSON { title, subtitle, description, items: [...] }
  error       TEXT,
  fetched_at  INTEGER,            -- last attempt (ms)
  ok_at       INTEGER             -- last success (ms)
);

-- Per-video metadata fetched on demand (e.g. channel + description for Watch-later items).
CREATE TABLE IF NOT EXISTS video_meta (
  key         TEXT PRIMARY KEY,
  data        TEXT,
  fetched_at  INTEGER
);

CREATE TABLE IF NOT EXISTS progress (
  user  TEXT NOT NULL,
  key   TEXT NOT NULL,
  t     REAL NOT NULL,      -- position (s)
  d     REAL,               -- duration (s)
  done  INTEGER NOT NULL DEFAULT 0,
  at    INTEGER NOT NULL,
  PRIMARY KEY (user, key)
);

-- Every training signal. item = snapshot of the video (title, channel, tags...) at that time,
-- so the profile can be rebuilt even when the video left every source.
CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY,
  user        TEXT NOT NULL,
  key         TEXT NOT NULL,
  type        TEXT NOT NULL,   -- pick | pass | like | dislike | complete | abandon | block
  at          INTEGER NOT NULL,
  impression  INTEGER,         -- suggestion impression this event belongs to (if any)
  item        TEXT
);
CREATE INDEX IF NOT EXISTS events_user ON events (user, at);

-- One row per "show me 3": what was asked, what was shown with the exact features used.
CREATE TABLE IF NOT EXISTS impressions (
  id       INTEGER PRIMARY KEY,
  user     TEXT NOT NULL,
  at       INTEGER NOT NULL,
  request  TEXT NOT NULL,      -- JSON { moods, lengths }
  shown    TEXT NOT NULL,      -- JSON [{ key, slot, score, x }]
  picked   TEXT
);

-- Your editable taste list: channels and videos you like (training data + candidate sources).
CREATE TABLE IF NOT EXISTS likes (
  id        INTEGER PRIMARY KEY,
  user      TEXT NOT NULL,
  kind      TEXT NOT NULL,     -- channel | video
  url       TEXT NOT NULL,
  title     TEXT,
  moods     TEXT,              -- JSON array, optional default moods
  note      TEXT,
  item      TEXT,              -- JSON snapshot (videos) / channel info (channels)
  added_at  INTEGER NOT NULL,
  UNIQUE (user, url)
);

CREATE TABLE IF NOT EXISTS blocked_channels (
  user         TEXT NOT NULL,
  channel_key  TEXT NOT NULL,
  title        TEXT,
  at           INTEGER NOT NULL,
  PRIMARY KEY (user, channel_key)
);

-- Manual mood corrections, for a video ('video:<key>') or a whole channel ('channel:<key>').
CREATE TABLE IF NOT EXISTS mood_overrides (
  user    TEXT NOT NULL,
  target  TEXT NOT NULL,
  moods   TEXT NOT NULL,
  PRIMARY KEY (user, target)
);

-- Learned ranking weights (online logistic regression).
CREATE TABLE IF NOT EXISTS model (
  user        TEXT PRIMARY KEY,
  weights     TEXT NOT NULL,
  updates     INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL
);
`;

export function openDb(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'tube.db'));
  db.exec(SCHEMA);
  return db;
}

export const json = (s, fallback = null) => {
  if (s == null) return fallback;
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
};
