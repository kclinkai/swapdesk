import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import * as z from 'zod';

const limit = z.object({ used: z.number().min(0).max(100), resetsAt: z.number().int().positive().max(8_640_000_000_000_000) }).strict();
const limitsSchema = z.object({ five_hour: limit.optional(), seven_day: limit.optional() }).strict();
export type LimitSample = { at: number; limits: z.infer<typeof limitsSchema> };

/** Claude gives the limits from each response to its status line, which leaves them here for the app. */
export class LimitSamples {
  private directory?: string;
  constructor(private readonly dataDirectory: string) {}
  /** A new file for one process. The files of an earlier app run have no reader. */
  file() {
    if (!this.directory) {
      const directory = join(this.dataDirectory, 'claude-limits');
      rmSync(directory, { recursive: true, force: true }); mkdirSync(directory, { mode: 0o700 });
      this.directory = directory;
    }
    return join(this.directory, `${randomUUID()}.json`);
  }
}
/** The time of the file is the time of the response, because repeated values do not write it again. */
export function readLimitSample(file: string, previous?: number): LimitSample | undefined {
  let at: number;
  try { at = statSync(file).mtimeMs; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  if (at !== previous) return { at, limits: limitsSchema.parse(JSON.parse(readFileSync(file, 'utf8'))) };
}
