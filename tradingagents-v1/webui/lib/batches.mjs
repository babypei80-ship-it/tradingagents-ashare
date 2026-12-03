import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomic } from './history.mjs';

const batchFile = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\.json$/;
const statuses = new Set(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted']);
export const pending = ({ status }) => status === 'queued' || status === 'running';

export function interrupt(batch) {
  return {
    ...batch, status: 'interrupted',
    items: batch.items.map((item) => pending(item) ? { ...item, status: 'interrupted' } : item),
  };
}

export class Batches {
  constructor(directory, redact, log) {
    this.directory = join(directory, 'batches');
    this.redact = redact;
    this.records = new Map();
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    for (const file of readdirSync(this.directory, { withFileTypes: true })) {
      if (!file.isFile() || !batchFile.test(file.name)) continue;
      try {
        const batch = redact(JSON.parse(readFileSync(join(this.directory, file.name), 'utf8')));
        if (`${batch.id}.json` !== file.name || typeof batch.model !== 'string' ||
            typeof batch.createdAt !== 'string' || !Number.isFinite(Date.parse(batch.createdAt)) ||
            !statuses.has(batch.status) || !Array.isArray(batch.items) ||
            !batch.items.every((item) => statuses.has(item?.status) && typeof item.symbol === 'string')) {
          throw new Error('批次记录格式无效');
        }
        const needsInterrupt = pending(batch) || batch.items.some(pending);
        const restored = needsInterrupt ? interrupt(batch) : batch;
        if (restored !== batch) this.write(restored);
        this.records.set(restored.id, restored);
      } catch (error) {
        log(`无法恢复批次 ${file.name}：${error.message}`);
      }
    }
  }

  write(batch) {
    writeAtomic(join(this.directory, `${batch.id}.json`), this.redact(batch));
  }

  add(batch) {
    this.write(batch);
    this.records.set(batch.id, batch);
  }

  list() {
    return [...this.records.values()].reverse().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}
