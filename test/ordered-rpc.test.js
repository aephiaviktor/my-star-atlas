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

test('provider refusals try both alternates while transaction and local failures stop', async () => {
  for (const response of [401, 402, 403, 429].map(status => new Response('', { status })).concat([
    new Response('max usage reached', { status: 503 }),
    Response.json({ error: { code: -32005, message: 'rate limit' } }),
    Response.json({ error: { code: -32600, message: 'Monthly credits exhausted' } })])) {
    const calls = [];
    const router = createRouter();
    await router.request(urls, {}, async (_, init, index) => {
      calls.push(index);
      if (!index) return response;
      if (index === 1) throw Error('quota exceeded');
      return success();
    });
    assert.deepEqual(calls, [0, 1, 2]);
    assert.equal(router.status().active, 'Fallback 2');
  }
  let n = 0;
  const rejected = Response.json({ error: { code: -32002, message: 'Simulation failed' } });
  assert.equal(await createRouter().request(urls, {}, async () => { n++; return rejected; }), rejected);
  const local = Object.assign(Error('budget exhausted'), { name: 'MarketplaceRpcBudgetExhaustedError' });
  await assert.rejects(createRouter().request(urls, {}, async () => { n++; throw local; }), /budget/);
  assert.equal(n, 2);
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

test('unfamiliar transport failures and incomplete replies retry, valid empty values do not', async () => {
  for (const value of [null, [], 0, false, '']) {
    const router = createRouter();
    const calls = [];
    const result = await router.request(urls, { body: '{"id":7,"method":"custom"}' }, async (_, init, index) => {
      calls.push(index);
      if (index === 0) throw new Error('unrecognized transport problem');
      return Response.json(index === 1 ? { id: 7 } : { id: 7, result: value });
    });
    assert.deepEqual((await result.json()).result, value);
    assert.deepEqual(calls, [0, 1, 2]);
  }
});

test('eligibility and provider refusals do not count as successful recovery', async () => {
  let now = 0;
  const router = createRouter({ now: () => now });
  await router.request(urls, {}, async (_, init, index) => index ? success() : new Response(''));
  now += 31000;
  assert.equal(router.status().active, 'Fallback 1');
  await router.request(urls, {}, async (_, init, i) => i ? success() : new Response('', { status: 429 }));
  assert.equal(router.status().active, 'Fallback 1');
  now += 31000;
  await router.request(urls, {}, success);
  assert.equal(router.status().active, 'Main');
});
