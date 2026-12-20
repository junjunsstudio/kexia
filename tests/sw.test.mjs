// sw.js 單元測試：mock Cache Storage / fetch，驗證快取污染與 fallback 規則。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SW_SRC = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const ORIGIN = 'https://example.github.io';

function makeEnv(fetchImpl) {
  const stores = new Map(); // cacheName -> Map(url -> Response)
  const listeners = {};
  let skipWaitingCalls = 0;
  const cacheApi = name => ({
    async addAll(urls) {
      for (const u of urls) {
        const res = await fetchImpl(new Request(new URL(u, ORIGIN + '/')));
        if (!res.ok) throw new Error('addAll failed: ' + u);
        stores.get(name).set(new URL(u, ORIGIN + '/').href, res);
      }
    },
    async add(u) {
      const res = await fetchImpl(new Request(new URL(u, ORIGIN + '/')));
      if (!res.ok) throw new Error('add failed: ' + u);
      stores.get(name).set(new URL(u, ORIGIN + '/').href, res);
    },
    async match(req) {
      const url = typeof req === 'string' ? new URL(req, ORIGIN + '/').href : req.url;
      const hit = stores.get(name)?.get(url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      const url = typeof req === 'string' ? new URL(req, ORIGIN + '/').href : req.url;
      stores.get(name).set(url, res);
    },
  });
  const caches = {
    async open(name) { if (!stores.has(name)) stores.set(name, new Map()); return cacheApi(name); },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
  };
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: () => { skipWaitingCalls++; },
    clients: { claim: async () => {} },
  };
  const sandbox = { self, caches, fetch: fetchImpl, URL, Response, Request, Promise, console };
  vm.createContext(sandbox);
  vm.runInContext(SW_SRC, sandbox);
  const fire = async (type, event = {}) => {
    let waited;
    const e = { waitUntil: p => { waited = p; }, respondWith: p => { e.response = p; }, ...event };
    listeners[type](e);
    if (waited) await waited;
    return e;
  };
  return { stores, fire, skipWaitingCalls: () => skipWaitingCalls };
}

const okFetch = async req => new Response('body:' + new URL(req.url).pathname, { status: 200 });
const req = (path, mode = 'cors') => ({ url: ORIGIN + path, method: 'GET', mode });

test('install 預快取外殼且不 skipWaiting（等使用者點更新）', async () => {
  const env = makeEnv(okFetch);
  await env.fire('install');
  assert.equal(env.skipWaitingCalls(), 0);
  const names = [...env.stores.keys()];
  assert.equal(names.length, 1);
  assert.match(names[0], /-v\d+$/);
  assert.ok(env.stores.get(names[0]).size >= 10);
});

test('message SKIP_WAITING 才切換', async () => {
  const env = makeEnv(okFetch);
  await env.fire('message', { data: { type: 'SKIP_WAITING' } });
  assert.equal(env.skipWaitingCalls(), 1);
  await env.fire('message', { data: { type: 'OTHER' } });
  assert.equal(env.skipWaitingCalls(), 1);
});

test('activate 刪舊外殼快取、保留 OCR/PDF 模組快取', async () => {
  const env = makeEnv(okFetch);
  await env.fire('install');
  env.stores.set('class-photo-organizer-shell-v18', new Map());
  env.stores.set('tesseract-cache', new Map());
  env.stores.set('pdfjs-4.2.67', new Map());
  await env.fire('activate');
  assert.equal(env.stores.has('class-photo-organizer-shell-v18'), false);
  assert.equal(env.stores.has('tesseract-cache'), true);
  assert.equal(env.stores.has('pdfjs-4.2.67'), true);
});

test('子資源 500 不寫入快取（防快取污染）', async () => {
  let fail = false;
  const env = makeEnv(async r => fail
    ? new Response('oops', { status: 500 })
    : okFetch(r));
  await env.fire('install');
  fail = true;
  const e = await env.fire('fetch', { request: req('/js/extra.js') });
  const res = await e.response;
  assert.equal(res.status, 500);
  const cache = [...env.stores.values()][0];
  assert.equal(cache.has(ORIGIN + '/js/extra.js'), false);
});

test('子資源離線且無快取回錯誤，不回 index.html', async () => {
  let offline = false;
  const env = makeEnv(async r => { if (offline) throw new Error('offline'); return okFetch(r); });
  await env.fire('install');
  offline = true;
  const e = await env.fire('fetch', { request: req('/js/not-cached.js') });
  const res = await e.response;
  assert.equal(res.type, 'error');
});

test('導覽離線回快取外殼；子資源回同版快取', async () => {
  let offline = false;
  const env = makeEnv(async r => { if (offline) throw new Error('offline'); return okFetch(r); });
  await env.fire('install');
  offline = true;
  const nav = await env.fire('fetch', { request: req('/', 'navigate') });
  assert.equal((await nav.response).status, 200);
  const js = await env.fire('fetch', { request: req('/js/app.js') });
  assert.equal((await js.response).status, 200);
});

test('跨網域與非 GET 不攔截', async () => {
  const env = makeEnv(okFetch);
  const e1 = await env.fire('fetch', { request: { url: 'https://cdn.jsdelivr.net/x.js', method: 'GET', mode: 'cors' } });
  assert.equal(e1.response, undefined);
  const e2 = await env.fire('fetch', { request: { url: ORIGIN + '/js/app.js', method: 'POST', mode: 'cors' } });
  assert.equal(e2.response, undefined);
});
