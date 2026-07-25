import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { CuratedScript } from '@a1m/shared';

/**
 * The fixed set of scripts the phone may run.
 *
 * Deliberately a closed list loaded from disk: the API never accepts script text
 * from the client, so a stolen phone session cannot run arbitrary code on an
 * endpoint. Add entries by dropping a .ps1 in endpoint-scripts/library and
 * listing it in manifest.json.
 */

const manifestEntrySchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/, 'script ids are lowercase letters, digits, and dashes'),
  name: z.string().min(1).max(80),
  description: z.string().min(1).max(300),
  destructive: z.boolean(),
  file: z
    .string()
    .min(1)
    .regex(/^[A-Za-z0-9._-]+\.ps1$/, 'script files are plain .ps1 filenames, no paths'),
});

const manifestSchema = z.array(manifestEntrySchema);

export interface LibraryScript extends CuratedScript {
  body: string;
}

const defaultDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../endpoint-scripts/library');

export class ScriptLibrary {
  private readonly scripts = new Map<string, LibraryScript>();

  constructor(baseDir: string = defaultDir) {
    const manifestPath = join(baseDir, 'manifest.json');
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
    const entries = manifestSchema.parse(raw);

    for (const entry of entries) {
      if (this.scripts.has(entry.id)) {
        throw new Error(`Duplicate script id '${entry.id}' in ${manifestPath}`);
      }
      const body = readFileSync(join(baseDir, entry.file), 'utf8');
      this.scripts.set(entry.id, {
        id: entry.id,
        name: entry.name,
        description: entry.description,
        destructive: entry.destructive,
        body,
      });
    }
  }

  list(): CuratedScript[] {
    return [...this.scripts.values()]
      .map(({ id, name, description, destructive }) => ({ id, name, description, destructive }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id: string): LibraryScript | null {
    return this.scripts.get(id) ?? null;
  }
}
