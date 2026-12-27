'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRouter, validateEndpoint } = require('../electron/ordered-rpc');
const urls = ['https://main.invalid', 'https://one.invalid', 'https://two.invalid'];
const success = () => Response.json({ result: 'ok' });

test('ordered failover, cooldown and recovery reuse the signed body without probes', async () => {
  let now = 1;
  const router = createRouter({ now: () => now });
  const calls = [];
  const body = JSON.stringify({ method: 'sendTransaction', params: ['signed'] });
  const send = async (url, init, index) => {
    calls.push(index);
    assert.equal(init.body, body);
    if (now === 1 && index === 0) throw new TypeError('fetch failed');
    if (index === 1) return new Response('Bad Gateway', { status: 502 });
    return success();
  };
  await router.request(urls, { body }, send);
  await router.request(urls, { body }, send);
  assert.deepEqual(calls, [0, 1, 2, 2]);
  assert.equal(router.status().active, 'Fallback 2');
  assert.ok(!JSON.stringify(router.status()).includes('invalid'));
  now += 30001;
  await router.request(urls, { body }, send);
  assert.deepEqual(calls, [0, 1, 2, 2, 0]);
  assert.equal(router.status().active, 'Main');
});

test('no rotation for rate, quota, authorization, simulation or local budget failures', async () => {
  for (const response of [new Response('', { status: 429 }), new Response('', { status: 401 }),
    new Response('max usage reached', { status: 503 }), Response.json({ error: { code: -32002, message: 'Simulation failed' } }),
    Response.json({ error: { code: -32005, message: 'rate limit' } })]) {
    let count = 0;
    assert.equal(await createRouter().request(urls, {}, async () => { count++; return response; }), response);
    assert.equal(count, 1);
  }
  let n = 0;
  await assert.rejects(createRouter().request(urls, {}, async () => { n++; throw Error('budget exhausted'); }), /budget/);
  assert.equal(n, 1);
});

test('skips missing and duplicate slots, handles unhealthy JSON-RPC and stops after all fail', async () => {
  const router = createRouter();
  let count = 0;
  const unhealthy = async () => { count++; return Response.json({ error: { code: -32005, message: 'node unhealthy' } }); };
  await assert.rejects(router.request([urls[0], urls[0] + '/', urls[2]], {}, unhealthy), /unavailable/);
  assert.equal(count, 2);
  await assert.rejects(router.request([urls[0], '', urls[2]], {}, unhealthy), /temporarily/);
  assert.equal(count, 2);
  assert.throws(() => validateEndpoint('file:///secret'));
});
