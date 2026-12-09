/**
 * The storage sweep deletes what no record names, so a column that names a stored file and is missing
 * from its list would make it delete files in use. Every `String` field, scalar or list, named `key`
 * or ending in `Key` in the Prisma schema is either one of the sweep's references or excluded here
 * with its reason: a new one fails this test until it is classified (#306).
 */

import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

import { describe, expect, it } from 'vitest';

import { IMAGE_BUCKETS } from '@luke/core';

import { STORED_FILE_REFERENCES } from '../src/services/storageSweep.service';

const PRISMA_DIR = join(__dirname, '../../../packages/db/prisma');

/** Key-named columns that name no stored file, or that the sweep reads by itself. */
const NOT_STORED_FILE_REFERENCES: Record<string, string> = {
  'AppConfig.key': 'configuration key',
  'FileObject.key': 'the stored file itself: the sweep reads every FileObject row of a bucket',
  'NotificationPreference.eventKey': 'notification event identifier',
  'NotificationDedupKey.key': 'notification dedup identifier',
};

function keyColumns(): string[] {
  const columns: string[] = [];
  for (const file of readdirSync(PRISMA_DIR).filter(f => f.endsWith('.prisma'))) {
    let model: string | null = null;
    for (const line of readFileSync(join(PRISMA_DIR, file), 'utf8').split('\n')) {
      const opened = /^model\s+(\w+)\s*\{/.exec(line);
      if (opened) model = opened[1]!;
      else if (/^\}/.test(line)) model = null;
      else if (model) {
        const field = /^\s+(\w+)\s+String(\?|\[\])?(\s|$)/.exec(line)?.[1];
        if (field && (field === 'key' || field.endsWith('Key'))) columns.push(`${model}.${field}`);
      }
    }
  }
  return columns.sort();
}

describe('stored-file references', () => {
  it('classifies every key-named column of the schema', () => {
    const referenced = STORED_FILE_REFERENCES.map(r => `${r.model}.${r.field}`);
    const classified = [...referenced, ...Object.keys(NOT_STORED_FILE_REFERENCES)].sort();
    expect(keyColumns()).toEqual(classified);
  });

  it('names every swept bucket by at least one column', () => {
    for (const bucket of IMAGE_BUCKETS) {
      expect(STORED_FILE_REFERENCES.some(r => r.bucket === bucket), bucket).toBe(true);
    }
  });
});
