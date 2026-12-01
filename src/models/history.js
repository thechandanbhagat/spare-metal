import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { RequestError } from '../utils/errors.js';

// @group DatabaseOperations > History : Keep the deployment queue, routing intent and verified release pointers in SQLite
export class History {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS deployments (
        id TEXT PRIMARY KEY, deliveryId TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
        sha TEXT, state TEXT NOT NULL, reason TEXT, failureState TEXT,
        releaseId TEXT, port INTEGER, initiator TEXT NOT NULL,
        createdAt TEXT NOT NULL, startedAt TEXT, finishedAt TEXT
      );
      CREATE TABLE IF NOT EXISTS site (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        active TEXT, previous TEXT, pendingStop TEXT
      );
      INSERT OR IGNORE INTO site (singleton) VALUES (1);
    `);
  }

  get(id) {
    return this.db.prepare('SELECT * FROM deployments WHERE id = ?').get(id);
  }

  site() {
    return this.db.prepare('SELECT * FROM site WHERE singleton = 1').get();
  }

  recent() {
    return this.db.prepare('SELECT * FROM deployments ORDER BY rowid DESC LIMIT 20').all();
  }

  next() {
    return this.db.prepare(`SELECT * FROM deployments WHERE state NOT IN ('active','failed','superseded')
      ORDER BY rowid LIMIT 1`).get();
  }

  retainedReleaseIds() {
    const { active, previous, pendingStop } = this.site();
    return [pendingStop, ...this.db.prepare(`SELECT releaseId FROM deployments
      WHERE id IN (?, ?) OR state NOT IN ('active','failed','superseded')`)
      .all(active, previous).map(row => row.releaseId)].filter(Boolean);
  }

  enqueue(kind, { deliveryId, sha = null }) {
    const existing = this.db.prepare('SELECT * FROM deployments WHERE deliveryId = ?').get(deliveryId);
    if (existing) {
      if (existing.kind !== kind || (kind === 'deploy' && existing.sha !== sha)) {
        throw new RequestError(409, 'Delivery ID already identifies another operation');
      }
      return existing;
    }
    const id = randomUUID();
    this.db.prepare(`INSERT INTO deployments (id, deliveryId, kind, sha, state, initiator, createdAt)
      VALUES (?, ?, ?, ?, 'queued', ?, ?)`).run(id, deliveryId, kind, sha,
      kind === 'rollback' ? 'owner-rollback' : 'authenticated-delivery', new Date().toISOString());
    return this.get(id);
  }

  preparing(id, sha, releaseId, port) {
    this.db.prepare(`UPDATE deployments SET state = 'preparing', sha = ?, releaseId = ?, port = ?,
      startedAt = ? WHERE id = ?`).run(sha, releaseId, port, new Date().toISOString(), id);
  }

  switching(id) {
    this.db.prepare("UPDATE deployments SET state = 'switching' WHERE id = ?").run(id);
  }

  recovering(id, state, reason, failureState) {
    this.db.prepare('UPDATE deployments SET state = ?, reason = ?, failureState = ? WHERE id = ?')
      .run(state, reason, failureState, id);
  }

  finish(id, state, reason) {
    this.db.prepare('UPDATE deployments SET state = ?, reason = ?, finishedAt = ? WHERE id = ?')
      .run(state, reason, new Date().toISOString(), id);
  }

  activate(record) {
    const { active } = this.site();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old = active && this.get(active);
      if (old) this.db.prepare("UPDATE deployments SET state = 'superseded' WHERE id = ?").run(old.id);
      this.finish(record.id, 'active', null);
      this.db.prepare('UPDATE site SET previous = active, active = ?, pendingStop = ? WHERE singleton = 1')
        .run(record.id, old?.releaseId ?? null);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  retired() {
    this.db.exec('UPDATE site SET pendingStop = NULL WHERE singleton = 1');
  }

  close() {
    this.db.close();
  }
}
