import { promises as fsp } from 'node:fs';
import path from 'node:path';

/**
 * Delete a folder without holding up the rest of FSM, trying each thing in it once. Says whether
 * it is gone.
 *
 * Not `fs.rmSync`: on a share such as Unraid's, a file deleted while a server has it open comes
 * back under a hidden name (`.fuse_hidden…`), and `rmSync` deletes that one too, and the next,
 * without end and without letting anything else run. It goes by itself once the file is closed.
 */
export async function removeFolder(dir: string): Promise<boolean> {
  try {
    // Listed once, so what comes back while deleting isn't chased.
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await removeFolder(full);
      else await fsp.unlink(full).catch(() => {});
    }
    await fsp.rmdir(dir);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}
