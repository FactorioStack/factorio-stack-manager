// The checks of smoke-share.sh, which runs this inside its throwaway FSM's container.
import fs from 'node:fs';
import { createRequire } from 'node:module';

const AdmZip = createRequire('/app/backend/package.json')('adm-zip');
const base = 'http://127.0.0.1:8080/api';
const packs = `${process.env.DATA_DIR}/ModPacks`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = '';
let failures = 0;
function check(ok, what, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${!ok && detail !== undefined ? `  -> ${JSON.stringify(detail).slice(0, 500)}` : ''}`);
  if (!ok) failures++;
  return ok;
}
async function call(method, url, body, ms = 60_000) {
  const form = body instanceof FormData;
  const r = await fetch(base + url, {
    method, signal: AbortSignal.timeout(ms),
    headers: { cookie, ...(body && !form ? { 'content-type': 'application/json' } : {}) },
    body: form ? body : body && JSON.stringify(body),
  });
  if (url === '/auth/login') cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const text = await r.text();
  let json = text;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (r.status >= 400) throw new Error(`${method} ${url}: ${r.status} ${text.slice(0, 300)}`);
  return json;
}
async function until(what, fn, seconds = 90) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const got = await fn();
    if (got) return got;
    await sleep(500);
  }
  throw new Error(`gave up waiting: ${what}`);
}
/** FSM answers for this long, however much it is deleting. The longest wait, or null when it stopped answering. */
async function answersFor(seconds) {
  let longest = 0;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(250)) {
    const at = Date.now();
    try { await call('GET', '/system/status', undefined, 5000); } catch { return null; }
    longest = Math.max(longest, Date.now() - at);
  }
  return longest;
}
const hidden = (folder) => fs.existsSync(`${packs}/${folder}/mods`) ? fs.readdirSync(`${packs}/${folder}/mods`).filter((f) => f.startsWith('.fuse_hidden')).length : 0;

const MODS = ['share-a', 'share-b', 'share-c'];
async function addMods(id, version) {
  for (const name of MODS) {
    const zip = new AdmZip();
    zip.addFile(`${name}_${version}/info.json`, Buffer.from(JSON.stringify({ name, version, title: name, author: 'FSM', factorio_version: '2.1', dependencies: ['base'] })));
    zip.addFile(`${name}_${version}/data.lua`, Buffer.from(`log("${name} ${version}")`));
    const form = new FormData();
    form.append('file', new Blob([zip.toBuffer()]), `${name}_${version}.zip`);
    await call('POST', `/modpacks/${id}/mods/upload?replace=${name}`, form).catch(() => call('POST', `/modpacks/${id}/mods/upload`, form));
  }
}
async function startTest(id) {
  await until('the mods are there', async () => (await call('GET', `/modpacks/${id}/downloads`)).ready);
  await call('POST', `/modpacks/${id}/test`);
  await until('the mod test runs', async () => {
    const { test } = await call('GET', `/modpacks/${id}/test`);
    if (test.finishedAt) throw new Error(`the mod test ended: ${JSON.stringify(test.problems)} ${test.log.slice(-600)}`);
    return test.ready;
  });
}
async function publish(id, note) {
  await startTest(id);
  await call('POST', `/modpacks/${id}/test/approve`);
  await call('POST', `/modpacks/${id}/publish`, { note });
}
const folders = () => fs.readdirSync(packs).filter((f) => fs.existsSync(`${packs}/${f}/mods/share-a_1.0.0.zip`) || hidden(f));

try {
  await until('FSM starts', () => fetch(`${base}/system/status`).then(() => true, () => false));
  await call('POST', '/auth/login', { password: 'smoke-share' });
  const made = await call('POST', '/modpacks', { name: 'Share', baseGame: 'vanilla', factorioTag: process.env.FACTORIO_TAG });
  const template = (made.pack ?? made).id;
  await addMods(template, '1.0.0');
  await publish(template, 'first');

  const draft = (await call('POST', '/servers/draft', { source: 'generate', name: 'share' })).draft.id;
  await call('PUT', `/servers/draft/${draft}/template`, { templateId: template });
  const { id } = (await call('POST', `/servers/draft/${draft}/finalize`, { start: false })).server;
  const running = () => call('POST', `/servers/${id}/rcon`, { command: '/time' }).then(() => true, () => false);
  await call('POST', `/servers/${id}/start`);
  await until('the server runs', running);
  const [old] = folders();
  check(!!old, `the server runs on the first version, in ModPacks/${old}`);

  // 1. A running server restarts onto a new version of its template.
  if (process.env.ONLY !== 'discard') {
  const next = await call('POST', `/modpacks/${template}/draft`);
  const nextId = (next.pack ?? next).id;
  await addMods(nextId, '1.0.1');
  await publish(nextId, 'second');
  console.log('      restarting the server onto the new version');
  // Its own restart may have started already, which answers "busy".
  const restart = call('POST', `/servers/${id}/restart`).catch(() => {});
  const waited = await answersFor(25);
  if (!check(waited !== null, 'FSM keeps answering while the server restarts onto the new mods', { stillDeleting: old, hiddenFiles: hidden(old) })) throw new Error('FSM hangs');
  await restart;
  await until('the server runs again', running);
  const mods = (await call('GET', `/servers/${id}/logs`)).logs ?? '';
  check(/share-a 1\.0\.1/.test(JSON.stringify(mods)), 'the server runs the new mods', String(mods).slice(-300));
  check(!folders().includes(old), 'the old mod folder is gone', fs.existsSync(`${packs}/${old}/mods`) && fs.readdirSync(`${packs}/${old}/mods`));
  console.log(`      longest wait for an answer: ${waited} ms`);

  }

  // 2. A draft is thrown away while its test server still has its mods open.
  const thrown = await call('POST', `/modpacks/${template}/draft`);
  const thrownId = (thrown.pack ?? thrown).id;
  await addMods(thrownId, '1.0.2');
  await startTest(thrownId);
  call('DELETE', `/modpacks/${template}/draft`).catch(() => {});
  check((await answersFor(15)) !== null, 'FSM keeps answering while a draft in testing is discarded', { hiddenFiles: hidden(thrownId) });
  check(await running(), 'the server is still running');
} catch (err) {
  check(false, 'the script finished', String(err?.message ?? err));
}
console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
