import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startApi, type Api } from './http.js';
import { saveZip } from './saveFixture.js';

const { modpacksDir } = await import('../src/config.js');
const { removeFolder } = await import('../src/lib/removeFolder.js');
const { ModFolders } = await import('../src/services/modFolders.js');
const { serverFiles } = await import('../src/services/serverFiles.js');

/*
 * The mod folders of replaced template versions. FSM once deleted one while the server restarting
 * off it still had its files open. On a share such as Unraid's that never ended, and FSM stopped
 * answering. backend/scripts/smoke-share.sh shows it with real Factorio on a real share.
 */

const folder = (id: string) => path.join(modpacksDir, id);
const files = (id: string) => (fs.existsSync(path.join(folder(id), 'mods')) ? fs.readdirSync(path.join(folder(id), 'mods')).sort() : []);
function fill(id: string) {
  fs.mkdirSync(path.join(folder(id), 'mods'), { recursive: true });
  fs.writeFileSync(path.join(folder(id), 'mods', 'one_1.0.0.zip'), 'x');
  fs.writeFileSync(path.join(folder(id), 'mods', 'two_1.0.0.zip'), 'x');
}

/** Like Unraid's share: deleting a file in a folder that is open gives it a hidden name instead. Closing it deletes those. */
function share(t: test.TestContext) {
  const open = new Set<string>();
  let hidden = 0;
  const unlink = fs.promises.unlink;
  t.mock.method(fs.promises, 'unlink', async (file: fs.PathLike) => {
    if (![...open].some((id) => String(file).startsWith(folder(id) + path.sep))) return unlink(file);
    if (++hidden > 1000) throw new Error('deleting without end');
    fs.renameSync(file, path.join(path.dirname(String(file)), `.fuse_hidden${String(hidden).padStart(8, '0')}`));
  });
  return {
    open: (id: string) => void open.add(id),
    close: (id: string) => {
      open.delete(id);
      for (const f of files(id)) if (f.startsWith('.fuse_hidden')) fs.rmSync(path.join(folder(id), 'mods', f));
    },
    renamed: () => hidden,
  };
}

const profile = { imageId: 'img', gameVersion: '2.1.25', derived: true, mods: new Map([['base', { name: 'base', version: '2.1.25', requires: [] }]]) };

/** A template with a server on it, on a Docker that remembers which mod folder the server's container has open. */
async function setup(t: test.TestContext) {
  const disk = share(t);
  /** The folder the running container mounts. */
  const container: { mods: string | null } = { mods: null };
  const fail: { at: 'prepare' | 'start' | null } = { at: null };
  /** Set when a container's mods were touched while it ran. */
  const damaged: string[] = [];
  const intact = () => {
    if (container.mods && files(container.mods).join() !== 'one_1.0.0.zip,two_1.0.0.zip') damaged.push(container.mods);
  };
  const a: Api = await startApi((ctx) => {
    ctx.packMods.sync = async () => {};
    ctx.packMods.ensure = async () => { if (fail.at === 'prepare') throw new Error('no download'); };
    ctx.packMods.learnVersion = async () => {};
    ctx.docker.ensureNetwork = async () => {};
    ctx.docker.hostPortsInUse = async () => new Set<number>();
    ctx.docker.status = async () => ({ exists: !!container.mods, running: !!container.mods }) as never;
    ctx.docker.logs = async () => 'Hosting game at IP ADDR' as never;
    ctx.docker.stop = async () => intact();
    ctx.docker.remove = async () => {
      intact();
      if (container.mods) disk.close(container.mods);
      container.mods = null;
    };
    ctx.docker.createContainer = async (row) => {
      container.mods = path.basename(path.dirname(serverFiles.modsDir(row.id)));
      return 'container';
    };
    ctx.docker.start = async () => {
      if (fail.at === 'start') { container.mods = null; throw new Error('no such image'); }
      disk.open(container.mods!);
    };
    const manager = ctx.manager as unknown as { imageProfiles: object; mods: object; saveHistory: object };
    manager.imageProfiles = { forServer: async () => profile, peekImage: async () => profile, peekServer: async () => profile };
    manager.mods = { installedMods: () => [], downloadMissing: async () => [] };
  });
  t.after(() => a.close());
  const { ctx } = a;
  const template = (await a.call('POST', '/modpacks', { name: 'Plain', baseGame: 'vanilla' })).body.pack.id as string;
  ctx.modpacksRepo.update(template, { published: 1 });
  fill(template);
  const id = (await a.call('POST', '/servers/draft', { source: 'generate', name: 'Nauvis' })).body.draft.id as string;
  await a.call('PUT', `/servers/draft/${id}/template`, { templateId: template });
  assert.equal((await a.call('POST', `/servers/draft/${id}/finalize`, {})).status, 201);
  serverFiles.writeSave(id, 'world', saveZip([{ name: 'base', version: '2.1.25' }], [2, 1, 25, 0]));
  ctx.repo.update(id, { save_name: 'world', generate_new_save: 0 } as never);
  /** Replace the live version's files, as publishing a draft does. */
  const publish = (next: string) => {
    fill(next);
    const old = ctx.modpacksRepo.getById(template)!.folder ?? template;
    ctx.modpacksRepo.update(template, { folder: next });
    serverFiles.releasePackFolder(old);
  };
  const settled = () => ctx.modFolders.idle();
  return { a, ctx, id, template, disk, container, damaged, fail, publish, settled };
}

test('a restart onto a new version keeps the old mods until the old container is gone, then deletes them', async (t) => {
  const s = await setup(t);
  await s.ctx.manager.start(s.id);
  assert.equal(s.container.mods, s.template);
  s.publish('bbbbbbbb');
  await s.settled();
  assert.equal(files(s.template).length, 2, 'publishing leaves a running server its mods');
  await s.ctx.manager.restart(s.id);
  await s.settled();
  assert.deepEqual(s.damaged, [], 'nothing was deleted under the running server');
  assert.equal(s.disk.renamed(), 0, 'no open file was deleted');
  assert.equal(s.container.mods, 'bbbbbbbb');
  assert.equal(fs.existsSync(folder(s.template)), false, 'the old version is gone');
  assert.equal(files('bbbbbbbb').length, 2);
});

for (const at of ['prepare', 'start'] as const) {
  test(`a restart that fails (${at}) keeps the old mods, and the next one that works deletes them`, async (t) => {
    const s = await setup(t);
    await s.ctx.manager.start(s.id);
    s.publish('cccccccc');
    s.fail.at = at;
    await assert.rejects(() => s.ctx.manager.restart(s.id));
    await s.ctx.modFolders.clear();
    assert.equal(files(s.template).length, 2, 'kept');
    s.publish('dddddddd');
    s.fail.at = null;
    await s.ctx.manager.restart(s.id);
    await s.settled();
    assert.deepEqual(s.damaged, []);
    assert.deepEqual([s.template, 'cccccccc', 'dddddddd'].map((f) => fs.existsSync(folder(f))), [false, false, true]);
  });
}

test('deleting a server deletes the version only it still used', async (t) => {
  const s = await setup(t);
  await s.ctx.manager.start(s.id);
  s.publish('eeeeeeee');
  await s.ctx.manager.delete(s.id);
  await s.settled();
  assert.deepEqual(s.damaged, []);
  assert.deepEqual([s.template, 'eeeeeeee'].map((f) => fs.existsSync(folder(f))), [false, true]);
});

test('a folder with files in use on such a share is tried once, and again later, also after FSM restarts', async (t) => {
  const s = await setup(t);
  fill('ffffffff');
  s.disk.open('ffffffff');
  s.ctx.modFolders.release('ffffffff'); // as discarding a draft does while its test server stops
  await s.settled();
  assert.equal(s.disk.renamed(), 2, 'each file once');
  assert.deepEqual(files('ffffffff'), ['.fuse_hidden00000001', '.fuse_hidden00000002']);
  await s.ctx.modFolders.clear();
  assert.equal(s.disk.renamed(), 4, 'once more, and no further');
  s.disk.close('ffffffff');
  await new ModFolders(s.ctx.db, s.ctx.modpacksRepo, s.ctx.repo).clear();
  assert.equal(fs.existsSync(folder('ffffffff')), false);
});

test('FSM does other things while a mod folder is deleted', async (t) => {
  const s = await setup(t);
  let finish!: () => void;
  const slow = new ModFolders(s.ctx.db, s.ctx.modpacksRepo, s.ctx.repo, () => new Promise((r) => (finish = () => r(true))));
  slow.release('abababab');
  assert.equal((await s.a.call('GET', '/servers')).status, 200);
  finish();
  await slow.idle();
});

test('a folder that nobody let go of is never deleted, whatever its name', async (t) => {
  const s = await setup(t);
  fill('12121212'); // a folder of an install whose database was lost, say
  for (const f of ['../servers', '', null, 'ModPacks', s.template]) s.ctx.modFolders.release(f);
  await s.ctx.modFolders.clear();
  assert.ok(fs.existsSync(folder('12121212')) && fs.existsSync(folder(s.template)) && fs.existsSync(path.join(modpacksDir, '..', 'servers')));
});

test('removeFolder says whether the folder is gone', async () => {
  fill('34343434');
  assert.equal(await removeFolder(folder('34343434')), true);
  assert.equal(await removeFolder(folder('34343434')), true, 'already gone');
});

test('any order of publishing, restarts, failed restarts and deletes leaves running servers their mods, and nothing behind', async (t) => {
  const s = await setup(t);
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const made = [s.template];
  for (let step = 0; step < 60; step++) {
    const what = random(5);
    if (what < 2) {
      made.push((0x50000000 + step).toString(16));
      s.publish(made.at(-1)!);
    } else if (what === 4) await s.ctx.modFolders.clear();
    else {
      s.fail.at = what === 3 ? null : (['prepare', 'start', null] as const)[random(3)];
      await s.ctx.manager.restart(s.id).catch(() => {});
    }
    await s.settled();
    const live = s.ctx.modpacksRepo.getById(s.template)!.folder ?? s.template;
    assert.equal(files(live).length, 2, `step ${step}: the live version is whole`);
    if (s.container.mods) assert.equal(files(s.container.mods).join(), 'one_1.0.0.zip,two_1.0.0.zip', `step ${step}: so is what the server runs`);
  }
  s.fail.at = null;
  await s.ctx.manager.restart(s.id);
  await s.settled();
  assert.deepEqual(s.damaged, []);
  assert.equal(s.disk.renamed(), 0);
  assert.deepEqual(made.filter((f) => fs.existsSync(folder(f))), [made.at(-1)], 'only the live version is left');
});
