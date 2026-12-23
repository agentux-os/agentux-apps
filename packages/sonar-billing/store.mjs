import { readFileSync } from 'node:fs';
import { open, rename } from 'node:fs/promises';

/**
 * A Map kept in a JSON file. Without a file it lives in memory only.
 *
 * A file that exists but can't be read or understood throws: starting empty
 * would refuse paying organizations and then overwrite their records.
 */
export function openStore(filePath, { key, valid }) {
  const entries = new Map();
  if (filePath) {
    let raw = null;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`cannot read ${filePath}: ${err.message}`);
    }
    if (raw !== null) {
      let data;
      try {
        data = JSON.parse(raw);
      } catch (err) {
        throw new Error(`${filePath} is not valid JSON: ${err.message}`);
      }
      const values = data && typeof data === 'object' && !Array.isArray(data) ? Object.values(data) : null;
      if (!values || !values.every((value) => value && typeof value === 'object' && valid(value))) {
        throw new Error(`${filePath} does not hold the expected records`);
      }
      // Keyed again from the records: older files used other keys.
      for (const value of values) entries.set(key(value), value);
    }
  }

  let writing = Promise.resolve();
  const write = async () => {
    const temporary = `${filePath}.tmp`;
    // Unlock tokens are in here: for this user only.
    const file = await open(temporary, 'w', 0o600);
    try {
      await file.writeFile(JSON.stringify(Object.fromEntries(entries), null, 2));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, filePath);
  };

  return {
    entries,
    /** Writes the current entries, one write at a time, replacing the file whole. */
    save() {
      if (!filePath) return Promise.resolve();
      const done = writing.then(write);
      writing = done.catch(() => {});
      return done;
    }
  };
}
