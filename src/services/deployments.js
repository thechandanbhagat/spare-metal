import { safeReason } from '../utils/errors.js';

// @group Types : A branch advance makes an automatic delivery obsolete
class Superseded extends Error {}

// @group BusinessLogic > Releases : Serialize preparation, switching, recovery and retirement for one site
export class Deployments {
  constructor(history, runtime, config, token, log = console.error) {
    this.history = history;
    this.runtime = runtime;
    this.config = config;
    this.token = token;
    this.log = log;
    this.running = null;
    this.timer = null;
    this.closing = false;
  }

  get(id) {
    const record = this.history.get(id);
    if (!record) return undefined;
    return this.publicRecord(record);
  }

  publicRecord(record) {
    const { id: deploymentId, deliveryId, sha, kind, state, reason, initiator, createdAt, startedAt, finishedAt } = record;
    return { id: deploymentId, deliveryId, sha, kind, state, reason: reason ? safeReason(new Error(reason), this.token) : null,
      initiator, createdAt, startedAt, finishedAt };
  }

  status() {
    const { active } = this.history.site();
    const host = this.config.listenHost === '0.0.0.0' ? '127.0.0.1' : this.config.listenHost;
    const publicUrl = this.config.publicUrl || 'http://' + host + ':' + this.config.listenPort;
    return { app: { id: this.config.id, publicUrl }, active: active ? this.get(active) : null,
      recent: this.history.recent().map(record => this.publicRecord(record)) };
  }

  submit(kind, body) {
    const record = this.history.enqueue(kind, body);
    this.wake();
    return this.get(record.id);
  }

  async init() {
    await this.runtime.init();
    const interrupted = this.history.next();
    if (interrupted?.state === 'switching' || interrupted?.state === 'preparing') {
      this.recordFailure(interrupted, new Error('Controller restarted during ' + interrupted.state));
    }
    this.wake(true);
  }

  wake(checkSite = false) {
    if (this.closing || this.running) return;
    clearTimeout(this.timer);
    this.running = Promise.resolve().then(async () => {
      // An interrupted switch owns the route until its restoration is verified.
      const interrupted = this.history.next();
      if (interrupted && ['restoring', 'discarding'].includes(interrupted.state)) {
        await this.cleanup(interrupted);
      }
      if (checkSite) {
        try { await this.checkSite(); }
        catch (error) {
          if (!this.history.next()) throw error;
          this.log('Active release repair pending. ' + safeReason(error, this.token));
        }
      }
      while (!this.closing) {
        await this.retire();
        await this.runtime.collect(this.history.retainedReleaseIds());
        const job = this.history.next();
        if (!job) break;
        await this.process(job);
      }
    }).catch(error => this.log('Release reconciliation pending. ' + safeReason(error, this.token)))
      .finally(() => {
        this.running = null;
        if (!this.closing) {
          const retry = this.history.next() || this.history.site().pendingStop;
          this.timer = setTimeout(() => this.wake(true), retry ? 1000 : 5000);
          this.timer.unref();
        }
      });
  }

  async checkSite() {
    const id = this.history.site().active;
    if (!id) return;
    const active = this.history.get(id);
    await this.runtime.init();
    await this.runtime.start(active.releaseId, active.sha, active.port);
    try {
      await this.runtime.verify(active.sha);
    } catch {
      await this.restore(active);
    }
  }

  async retire() {
    const id = this.history.site().pendingStop;
    if (id) {
      await this.runtime.drain();
      await this.runtime.stop(id);
      this.history.retired();
    }
  }

  async requireTip(sha) {
    if (await this.runtime.tip() !== sha) {
      throw new Superseded('Requested SHA is no longer the allowed branch tip');
    }
  }

  async process(job) {
    const { active, previous } = this.history.site();
    const live = active && this.history.get(active);
    try {
      const rollback = job.kind === 'rollback';
      const target = rollback && previous ? this.history.get(previous) : job;
      if (rollback && !previous) throw new Error('No previous healthy release is available');
      if (!rollback) {
        await this.requireTip(job.sha);
        if (live?.sha === job.sha) throw new Superseded('Requested commit is already active');
        if (live && await this.runtime.isOlder(job.sha, live.releaseId)) {
          throw new Superseded('Requested commit precedes the active release. Use an explicit rollback.');
        }
      }
      const port = this.config.ports.find(port => port !== live?.port);
      const releaseId = rollback ? target.releaseId : job.id;
      this.history.preparing(job.id, target.sha, releaseId, port);
      if (!rollback) await this.runtime.prepare(releaseId, target.sha);
      await this.runtime.start(releaseId, target.sha, port);
      await this.runtime.healthy(port, target.sha);
      if (!rollback) await this.requireTip(target.sha);
      this.history.switching(job.id);
      await this.runtime.route(port);
      await this.runtime.verify(target.sha);
      if (!rollback) await this.requireTip(target.sha);
      this.history.activate(this.history.get(job.id));
    } catch (error) {
      this.recordFailure(this.history.get(job.id), error);
      await this.cleanup(this.history.get(job.id));
    }
  }

  recordFailure(job, error) {
    const state = job.state === 'switching' ? 'restoring' : 'discarding';
    const outcome = error instanceof Superseded ? 'superseded' : 'failed';
    this.history.recovering(job.id, state, safeReason(error, this.token), outcome);
  }

  async restore(live) {
    if (!live) {
      await this.runtime.route(null);
      return;
    }
    await this.runtime.start(live.releaseId, live.sha, live.port);
    await this.runtime.healthy(live.port, live.sha);
    await this.runtime.route(live.port);
    await this.runtime.verify(live.sha);
  }

  async cleanup(job) {
    if (job.state === 'restoring') {
      const { active } = this.history.site();
      await this.runtime.init();
      await this.restore(active && this.history.get(active));
      await this.runtime.drain();
    }
    if (job.releaseId) await this.runtime.stop(job.releaseId);
    this.history.finish(job.id, job.failureState, job.reason);
  }

  async close() {
    this.closing = true;
    clearTimeout(this.timer);
    await this.running;
  }
}
