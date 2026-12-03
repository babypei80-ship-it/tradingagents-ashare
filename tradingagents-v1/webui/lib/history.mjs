import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { endNodes, preview } from './events.mjs';

const jobFile = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\.json$/;

export function writeAtomic(path, data) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export class History {
  constructor(directory, max, redact, log) {
    this.directory = directory;
    this.max = max;
    this.redact = redact;
    this.jobsDir = join(directory, 'jobs');
    this.jobs = new Map();
    mkdirSync(this.jobsDir, { recursive: true, mode: 0o700 });
    for (const file of readdirSync(this.jobsDir, { withFileTypes: true })) {
      if (!file.isFile() || !jobFile.test(file.name)) continue;
      try {
        const job = this.redact(JSON.parse(readFileSync(join(this.jobsDir, file.name), 'utf8')));
        if (`${job.meta.id}.json` !== file.name || !Array.isArray(job.events) || !Array.isArray(job.graph.nodes)) {
          throw new Error('历史记录格式无效');
        }
        if (job.meta.status === 'running') {
          job.meta.status = 'interrupted';
          job.meta.endedAt = new Date().toISOString();
          endNodes(job, job.meta.endedAt);
          this.writeJob(job);
        }
        this.jobs.set(job.meta.id, job);
      } catch (error) {
        log(`无法恢复历史 ${file.name}：${error.message}`);
      }
    }
    this.prune();
    this.writeIndex();
  }

  list() {
    return [...this.jobs.values()].reverse().sort((a, b) => b.meta.startedAt.localeCompare(a.meta.startedAt))
      .map(({ meta, result }) => ({ ...meta, resultPreview: preview(result) }));
  }

  writeJob(job) {
    writeAtomic(join(this.jobsDir, `${job.meta.id}.json`), this.redact(job));
  }

  writeIndex() {
    writeAtomic(join(this.directory, 'index.json'), this.redact(this.list()));
  }

  save(job) {
    this.writeJob(job);
    this.jobs.set(job.meta.id, job);
    this.prune();
    this.writeIndex();
  }

  prune() {
    for (const { id, status } of this.list().slice(this.max)) {
      if (status !== 'running') this.removeJob(id);
    }
  }

  removeJob(id) {
    rmSync(join(this.jobsDir, `${id}.json`), { force: true });
    this.jobs.delete(id);
  }

  delete(id) {
    this.removeJob(id);
    this.writeIndex();
  }
}
