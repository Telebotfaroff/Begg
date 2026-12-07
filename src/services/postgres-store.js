import pg from "pg";
import { randomUUID } from "node:crypto";

const { Pool } = pg;

const schema = `
CREATE TABLE IF NOT EXISTS begg_batches (
  id UUID PRIMARY KEY,
  owner_telegram_id BIGINT NOT NULL,
  source_key TEXT NOT NULL,
  source_url TEXT NOT NULL,
  query_text TEXT,
  mode TEXT NOT NULL DEFAULT 'manual' CHECK (mode IN ('manual','full','new_only','automatic')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','paused','completed','failed','cancelled')),
  selected_count INTEGER NOT NULL DEFAULT 0,
  completed_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS begg_videos (
  id BIGSERIAL PRIMARY KEY,
  source_key TEXT NOT NULL,
  source_video_id TEXT NOT NULL,
  page_url TEXT NOT NULL,
  title TEXT NOT NULL,
  thumbnail_url TEXT,
  duration_seconds INTEGER,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (source_key, source_video_id)
);
CREATE TABLE IF NOT EXISTS begg_jobs (
  id UUID PRIMARY KEY,
  batch_id UUID NOT NULL REFERENCES begg_batches(id) ON DELETE CASCADE,
  video_id BIGINT NOT NULL REFERENCES begg_videos(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','downloading','downloaded','uploading','completed','failed','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (batch_id, video_id)
);
ALTER TABLE begg_jobs ALTER COLUMN batch_id DROP NOT NULL;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS owner_telegram_id BIGINT;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS chat_id BIGINT;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS source_key TEXT;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS source_video_id TEXT;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS job_type TEXT NOT NULL DEFAULT 'batch';
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS destination TEXT;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS status_message_id BIGINT;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS download_engine TEXT;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS file_name TEXT;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS file_path TEXT;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS file_size BIGINT;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS file_duration_seconds DOUBLE PRECISION;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS file_width INTEGER;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS file_height INTEGER;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS download_started_at TIMESTAMPTZ;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS download_finished_at TIMESTAMPTZ;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS upload_started_at TIMESTAMPTZ;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS upload_finished_at TIMESTAMPTZ;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS delivery JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE begg_jobs ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX IF NOT EXISTS begg_jobs_owner_created_idx ON begg_jobs(owner_telegram_id, created_at DESC);
CREATE TABLE IF NOT EXISTS begg_users (telegram_user_id BIGINT PRIMARY KEY, username TEXT, first_name TEXT, last_name TEXT, language_code TEXT, is_bot BOOLEAN NOT NULL DEFAULT FALSE, first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
ALTER TABLE begg_batches ADD COLUMN IF NOT EXISTS chat_id BIGINT;
ALTER TABLE begg_batches ADD COLUMN IF NOT EXISTS destination TEXT;
ALTER TABLE begg_batches ADD COLUMN IF NOT EXISTS pages_scanned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE begg_batches ADD COLUMN IF NOT EXISTS reported_total INTEGER;
ALTER TABLE begg_batches ADD COLUMN IF NOT EXISTS skipped_duplicates INTEGER NOT NULL DEFAULT 0;
ALTER TABLE begg_batches ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE begg_videos ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE begg_videos ADD COLUMN IF NOT EXISTS uploader TEXT;
ALTER TABLE begg_videos ADD COLUMN IF NOT EXISTS studio TEXT;
ALTER TABLE begg_videos ADD COLUMN IF NOT EXISTS categories JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE begg_videos ADD COLUMN IF NOT EXISTS tags JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE begg_videos ADD COLUMN IF NOT EXISTS models JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE INDEX IF NOT EXISTS begg_jobs_status_created_idx ON begg_jobs(status, created_at);
CREATE INDEX IF NOT EXISTS begg_jobs_batch_status_idx ON begg_jobs(batch_id, status);
CREATE TABLE IF NOT EXISTS begg_user_settings (
  owner_telegram_id BIGINT NOT NULL,
  setting_key TEXT NOT NULL,
  setting_value TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_telegram_id, setting_key)
);
CREATE TABLE IF NOT EXISTS begg_allowed_users (
  telegram_user_id BIGINT PRIMARY KEY,
  added_by BIGINT NOT NULL,
  is_allowed BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS begg_source_checkpoints (
  source_key TEXT NOT NULL,
  page_url TEXT NOT NULL,
  last_seen_video_id TEXT,
  last_checked_at TIMESTAMPTZ,
  next_page INTEGER NOT NULL DEFAULT 1,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (source_key, page_url)
);
`;

export class PostgresStore {
  constructor(connectionString = process.env.DATABASE_URL) {
    this.pool = connectionString ? new Pool({
      connectionString,
      max: Math.max(1, Math.min(10, Number(process.env.DB_POOL_MAX || 5))),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
      ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : undefined
    }) : null;
  }

  get enabled() { return Boolean(this.pool); }

  async initialize() {
    if (!this.pool) return false;
    await this.pool.query(schema);
    await this.pool.query("SELECT 1");
    console.log("[BEGG] PostgreSQL schema is ready.");
    return true;
  }

  async createBatch({ ownerTelegramId, chatId = null, sourceKey, sourceUrl, queryText = null, mode = "manual", destination = null, pagesScanned = 0, reportedTotal = null, skippedDuplicates = 0, metadata = {}, videos }) {
    if (!this.pool) throw new Error("DATABASE_URL is not configured.");
    if (!Array.isArray(videos) || !videos.length) throw new Error("A batch must contain at least one video.");
    const client = await this.pool.connect();
    const batchId = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO begg_batches
         (id,owner_telegram_id,chat_id,source_key,source_url,query_text,mode,destination,selected_count,pages_scanned,reported_total,skipped_duplicates,metadata)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)`,
        [batchId,String(ownerTelegramId),chatId ? String(chatId) : null,sourceKey,sourceUrl,queryText,mode,destination,
          videos.filter(video => video.id && video.url).length,pagesScanned,reportedTotal,skippedDuplicates,JSON.stringify(metadata)]
      );
      for (const video of videos) {
        if (!video.id || !video.url) continue;
        const saved = await client.query(
          `INSERT INTO begg_videos (source_key, source_video_id, page_url, title, thumbnail_url, duration_seconds, metadata)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
           ON CONFLICT (source_key, source_video_id) DO UPDATE SET
             page_url=EXCLUDED.page_url, title=EXCLUDED.title,
             thumbnail_url=COALESCE(EXCLUDED.thumbnail_url, begg_videos.thumbnail_url),
             duration_seconds=COALESCE(EXCLUDED.duration_seconds, begg_videos.duration_seconds),
             metadata=begg_videos.metadata || EXCLUDED.metadata, last_seen_at=NOW()
           RETURNING id`,
          [sourceKey, String(video.id), video.url, video.title || "Untitled", video.thumbnail || null,
            Number(video.durationSeconds) || null, JSON.stringify(video)]
        );
        await client.query(
          `INSERT INTO begg_jobs
           (id,batch_id,video_id,owner_telegram_id,chat_id,source_key,source_video_id,job_type,destination,metadata)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'batch',$8,$9::jsonb)
           ON CONFLICT (batch_id,video_id) DO NOTHING`,
          [randomUUID(),batchId,saved.rows[0].id,String(ownerTelegramId),chatId ? String(chatId) : null,
            sourceKey,String(video.id),destination,JSON.stringify({ queuedVideo: video })]
        );
      }
      await client.query("COMMIT");
      return batchId;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async filterNotCompleted(sourceKey, videos) {
    if (!this.pool || !videos.length) return videos;
    const ids = videos.map(video => String(video.id)).filter(Boolean);
    if (!ids.length) return videos;
    const result = await this.pool.query(
      `SELECT DISTINCT v.source_video_id FROM begg_videos v
       JOIN begg_jobs j ON j.video_id=v.id
       WHERE v.source_key=$1 AND v.source_video_id=ANY($2::text[]) AND j.status='completed'`,
      [sourceKey, ids]
    );
    const completed = new Set(result.rows.map(row => row.source_video_id));
    return videos.filter(video => !completed.has(String(video.id)));
  }

  async updateJob(batchId, sourceKey, sourceVideoId, status, error = null) {
    if (!this.pool) return;
    await this.pool.query(
      `UPDATE begg_jobs j SET status=$4, last_error=$5, attempts=CASE WHEN $4='failed' THEN attempts+1 ELSE attempts END, updated_at=NOW()
       FROM begg_videos v WHERE j.video_id=v.id AND j.batch_id=$1 AND v.source_key=$2 AND v.source_video_id=$3`,
      [batchId, sourceKey, String(sourceVideoId), status, error ? String(error).slice(0, 2000) : null]
    );
  }

  async updateBatch(batchId, status) {
    if (!this.pool) return;
    await this.pool.query(
      `UPDATE begg_batches SET status=$2,
       completed_count=(SELECT COUNT(*) FROM begg_jobs WHERE batch_id=$1 AND status='completed'),
       failed_count=(SELECT COUNT(*) FROM begg_jobs WHERE batch_id=$1 AND status='failed'),
       updated_at=NOW() WHERE id=$1`,
      [batchId, status]
    );
  }

  async getUserSettings(ownerTelegramId) {
    if (!this.pool) return {};
    const result = await this.pool.query(
      "SELECT setting_key, setting_value FROM begg_user_settings WHERE owner_telegram_id=$1",
      [String(ownerTelegramId)]
    );
    return Object.fromEntries(result.rows.map(row => [row.setting_key, row.setting_value]));
  }

  async setUserSetting(ownerTelegramId, key, value) {
    if (!this.pool) return false;
    await this.pool.query(
      `INSERT INTO begg_user_settings (owner_telegram_id, setting_key, setting_value)
       VALUES ($1,$2,$3)
       ON CONFLICT (owner_telegram_id, setting_key) DO UPDATE
       SET setting_value=EXCLUDED.setting_value, updated_at=NOW()`,
      [String(ownerTelegramId), String(key), String(value ?? "")]
    );
    return true;
  }

  async setAllowedUser(userId, isAllowed, addedBy) {
    if (!this.pool) return false;
    await this.pool.query(
      `INSERT INTO begg_allowed_users (telegram_user_id, added_by, is_allowed)
       VALUES ($1,$2,$3)
       ON CONFLICT (telegram_user_id) DO UPDATE
       SET added_by=EXCLUDED.added_by, is_allowed=EXCLUDED.is_allowed, updated_at=NOW()`,
      [String(userId), String(addedBy), Boolean(isAllowed)]
    );
    return true;
  }

  async getAllowedUsers() {
    if (!this.pool) return [];
    const result = await this.pool.query(
      "SELECT telegram_user_id::text AS user_id, is_allowed FROM begg_allowed_users"
    );
    return result.rows;
  }

  async upsertUser(user = {}) {
    if (!this.pool || !user.id) return false;
    await this.pool.query(
      `INSERT INTO begg_users (telegram_user_id, username, first_name, last_name, language_code, is_bot)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (telegram_user_id) DO UPDATE SET
       username=EXCLUDED.username, first_name=EXCLUDED.first_name, last_name=EXCLUDED.last_name,
       language_code=EXCLUDED.language_code, is_bot=EXCLUDED.is_bot, last_seen_at=NOW()` ,
      [String(user.id), user.username || null, user.first_name || null, user.last_name || null, user.language_code || null, Boolean(user.is_bot)]
    );
    return true;
  }

  async createIndividualJob({ ownerTelegramId, chatId, statusMessageId, sourceKey, video, destination }) {
    if (!this.pool) return null;
    const client = await this.pool.connect();
    const jobId = randomUUID();
    try {
      await client.query("BEGIN");
      const saved = await client.query(
        `INSERT INTO begg_videos (source_key,source_video_id,page_url,title,thumbnail_url,duration_seconds,metadata)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
         ON CONFLICT (source_key,source_video_id) DO UPDATE SET page_url=EXCLUDED.page_url,title=EXCLUDED.title,
         thumbnail_url=COALESCE(EXCLUDED.thumbnail_url,begg_videos.thumbnail_url),
         duration_seconds=COALESCE(EXCLUDED.duration_seconds,begg_videos.duration_seconds),
         metadata=begg_videos.metadata || EXCLUDED.metadata,last_seen_at=NOW() RETURNING id`,
        [sourceKey,String(video.id),video.url,video.title || "Untitled",video.thumbnail || null,Number(video.durationSeconds) || null,JSON.stringify(video)]
      );
      await client.query(
        `INSERT INTO begg_jobs (id,batch_id,video_id,owner_telegram_id,chat_id,source_key,source_video_id,job_type,destination,status_message_id,metadata)
         VALUES ($1,NULL,$2,$3,$4,$5,$6,'individual',$7,$8,$9::jsonb)`,
        [jobId,saved.rows[0].id,String(ownerTelegramId),String(chatId),sourceKey,String(video.id),destination,statusMessageId,JSON.stringify({requestedVideo:video})]
      );
      await client.query("COMMIT");
      return jobId;
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  async updateJobRecord(jobId, patch = {}) {
    if (!this.pool || !jobId) return false;
    const file = patch.file || {};
    await this.pool.query(
      `UPDATE begg_jobs SET status=COALESCE($2,status),last_error=$3,
       attempts=CASE WHEN $2='failed' THEN attempts+1 ELSE attempts END,
       destination=COALESCE($4,destination),download_engine=COALESCE($5,download_engine),
       file_name=COALESCE($6,file_name),file_path=COALESCE($7,file_path),file_size=COALESCE($8,file_size),
       file_duration_seconds=COALESCE($9,file_duration_seconds),file_width=COALESCE($10,file_width),file_height=COALESCE($11,file_height),
       download_started_at=COALESCE($12,download_started_at),download_finished_at=COALESCE($13,download_finished_at),
       upload_started_at=COALESCE($14,upload_started_at),upload_finished_at=COALESCE($15,upload_finished_at),
       delivery=delivery || $16::jsonb,metadata=metadata || $17::jsonb,updated_at=NOW() WHERE id=$1`,
      [jobId,patch.status || null,patch.error ? String(patch.error).slice(0,4000) : null,patch.destination || null,
       patch.downloadEngine || null,file.filename || null,file.path || null,Number(file.size) || null,
       Number(file.metadata?.duration) || null,Number(file.metadata?.width) || null,Number(file.metadata?.height) || null,
       patch.downloadStartedAt ? new Date(patch.downloadStartedAt) : null,patch.downloadFinishedAt ? new Date(patch.downloadFinishedAt) : null,
       patch.uploadStartedAt ? new Date(patch.uploadStartedAt) : null,patch.uploadFinishedAt ? new Date(patch.uploadFinishedAt) : null,
       JSON.stringify(patch.delivery || {}),JSON.stringify(patch.metadata || {})]
    );
    return true;
  }

  async close() {
    if (this.pool) await this.pool.end();
  }
}
