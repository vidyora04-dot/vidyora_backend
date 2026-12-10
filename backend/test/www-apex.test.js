// §37: www.<PUBLIC_ORIGIN host> → 301 to PUBLIC_ORIGIN with path + query preserved (only when PUBLIC_ORIGIN is set).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer } from './helpers.js';

let srv;
before(async () => { srv = await startServer({ seed: false, env: { PUBLIC_ORIGIN: 'https://vidyora.example' } }); });
after(() => srv.close());

function get(path, host) {
  const { hostname, port } = new URL(srv.origin);
  return new Promise((resolve, reject) => {
    http.request({ hostname, port, path, headers: { host } }, (res) => { res.resume(); res.on('end', () => resolve(res)); })
      .on('error', reject).end();
  });
}

test('www host → 301 to the apex origin, path + query kept (pages, legacy .html, API, assets)', async () => {
  for (const [p, loc] of [
    ['/', 'https://vidyora.example/'],
    ['/about?utm=1&x=a%20b', 'https://vidyora.example/about?utm=1&x=a%20b'],
    ['/courses/neet.html?a=1', 'https://vidyora.example/courses/neet.html?a=1'],
    ['/portal/login?next=%2Fportal%2Fadmin%2F', 'https://vidyora.example/portal/login?next=%2Fportal%2Fadmin%2F'],
    ['/api/v1/health', 'https://vidyora.example/api/v1/health'],
  ]) {
    for (const host of ['www.vidyora.example', 'WWW.Vidyora.Example']) {
      const r = await get(p, host);
      assert.equal(r.statusCode, 301, `${host}${p}`);
      assert.equal(r.headers.location, loc, `${host}${p}`);
    }
  }
});

test('apex and other hosts are served normally; no open redirect', async () => {
  assert.equal((await get('/about', 'vidyora.example')).statusCode, 200);
  assert.equal((await get('/about', `127.0.0.1:${new URL(srv.origin).port}`)).statusCode, 200);
  assert.equal((await get('/about', 'www.evil.example')).statusCode, 200);
  assert.equal((await get('/about', 'www.vidyora.example.evil.com')).statusCode, 200);
  const r = await get('//evil.example/x', 'www.vidyora.example');
  assert.equal(r.statusCode, 301);
  assert.equal(r.headers.location, 'https://vidyora.example/');
});

test('wwwToApex unit: off for empty/invalid/www PUBLIC_ORIGIN', async () => {
  const { wwwToApex } = await import('../src/middleware/delivery.js');
  for (const o of ['', 'not a url', 'https://www.vidyora.example']) {
    let called = false;
    wwwToApex(o)({ host: 'www.www.vidyora.example', originalUrl: '/' }, {}, () => { called = true; });
    assert.ok(called, o);
  }
});
