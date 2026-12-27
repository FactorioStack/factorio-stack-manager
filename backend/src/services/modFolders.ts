import path from 'node:path';
import { modpacksDir } from '../config.js';
import { kvJson, setKvJson, type DB } from '../db/index.js';
import type { ModpacksRepo } from '../db/modpacksRepo.js';
import type { ServersRepo } from '../db/serversRepo.js';
import { getLogger } from '../lib/logger.js';
import { removeFolder } from '../lib/removeFolder.js';

const log = getLogger('mod-folders');
/** Folders let go of but still there, kept so a restart of FSM doesn't forget them. */
const KEY = 'mod-folders-to-delete';

/**
 * Deletes the mod folders of replaced template versions, thrown-away drafts and deleted templates.
 * Only ones it was told to let go of, never one it merely doesn't know.
 */
export class ModFolders {
  private work: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: DB,
    private readonly packs: ModpacksRepo,
    private readonly servers: ServersRepo,
    private readonly remove: (dir: string) => Promise<boolean> = removeFolder,
  ) {}

  /** A template version, draft or template is done with this folder: delete it as soon as no server uses it. */
  release(folder: string | null | undefined): void {
    if (!folder || !/^[0-9a-f]{8}$/.test(folder) || this.packs.folderInUse(folder)) return;
    this.save(new Set([...this.waiting(), folder]));
    void this.clear();
  }

  /** Delete what was let go of and isn't in use. The rest waits for the next time. */
  clear(): Promise<void> {
    this.work = this.work.then(async () => {
      for (const folder of this.waiting()) {
        if (this.servers.modsFolderInUse(folder)) continue;
        if (!this.packs.folderInUse(folder) && !(await this.remove(path.join(modpacksDir, folder)))) {
          log.info(`ModPacks/${folder} still has files in use; trying again later`);
          continue;
        }
        this.save(new Set(this.waiting().filter((f) => f !== folder)));
      }
    }).catch((err) => void log.warn('could not delete old mod folders', { error: err }));
    return this.work;
  }

  /** Settles once everything asked for so far was tried. */
  idle(): Promise<void> {
    return this.work;
  }

  private waiting(): string[] {
    return kvJson<string[]>(this.db, KEY, []);
  }

  private save(folders: Set<string>): void {
    setKvJson(this.db, KEY, [...folders]);
  }
}
