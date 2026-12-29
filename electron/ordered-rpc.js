'use strict';

const labels = ['Main', 'Fallback 1', 'Fallback 2'];

function validateEndpoint(value) {
  const input = String(value || '').trim();
  if (!input) return '';
  let url;
  try { url = new URL(input); } catch { throw new Error('Invalid RPC URL.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use an HTTP or HTTPS RPC URL without embedded login credentials.');
  }
  url.hash = '';
  return url.href;
}

function restricted(message) {
  return /\b(401|402|403|429)\b|rate[ _-]?limit|too many requests|max usage|quota|credits?|unauthori[sz]ed|forbidden|payment required|invalid api.?key|access denied|usage limit|budget exhausted/i.test(String(message));
}

function terminalError(error) {
  if (restricted(error?.message ?? error) || restricted(error?.code)) return false;
  return /simulation failed|transaction rejected|preflight failure|instruction error|custom program error|blockhash not found|block height exceeded|insufficient funds|invalid param|already processed|signature verification failed/i.test(error?.message ?? error)
    || [-32600, -32601, -32602, -32002, -32003, -32006, -32010, -32012, -32013, -32015].includes(error?.code);
}

// 'stop' propagates a refusal without reporting successful recovery.
async function inspectRpc(response, body) {
  if (!response) return 'Missing response';
  if ([401, 402, 403, 429].includes(response.status)) return 'HTTP ' + response.status;
  let request;
  try { request = JSON.parse(body); } catch { /* opaque body */ }
  let payload;
  if (typeof response.clone !== 'function') return 'Invalid RPC response';
  const raw = await response.clone().text();
  try { payload = JSON.parse(raw); }
  catch { return restricted(raw) ? 'RPC provider refused request' : 'Invalid RPC response'; }
  const replies = Array.isArray(payload) ? payload : [payload];
  if (replies.some(item => item?.error && terminalError(item.error))) return 'stop';
  if (!response.ok) return restricted(raw) ? 'RPC provider refused request' : 'HTTP ' + response.status;
  const requests = Array.isArray(request) ? request : [request];
  if (!replies.length || Array.isArray(payload) !== Array.isArray(request) || requests.length !== replies.length) return 'Incomplete RPC response';
  const expected = new Map(requests.map(item => [item?.id, item]));
  for (const reply of replies) {
    if (!reply || typeof reply !== 'object' || (reply.jsonrpc !== undefined && reply.jsonrpc !== '2.0')) return 'Malformed RPC response';
    if (reply.error) return restricted(reply.error.message) ? 'RPC provider refused request' : 'RPC node unavailable';
    if (!Object.hasOwn(reply, 'result')) return 'Missing RPC result';
    if (expected.has(undefined)) continue;
    if (!expected.has(reply.id)) return 'Unmatched RPC response';
    const method = expected.get(reply.id)?.method;
    expected.delete(reply.id);
    const result = reply.result;
    if (method === 'sendTransaction' && (typeof result !== 'string' || !result.trim())) return 'Missing transaction signature';
    if (result != null && ['getBalance', 'getMultipleAccounts', 'getAccountInfo', 'getLatestBlockhash', 'getSignatureStatuses', 'getTokenAccountBalance', 'getTokenAccountsByOwner', 'simulateTransaction'].includes(method)
        && (typeof result !== 'object' || !Object.hasOwn(result, 'value'))) return 'Missing RPC value';
  }
  return 'ok';
}

function createRouter({ now = Date.now, timeoutMs = 30000 } = {}) {
  const down = new Map();
  let active = null;
  let lastSwitch = null;
  function select(index, reason) {
    const next = labels[index] || null;
    if (active !== next) {
      lastSwitch = { reason, at: now() };
      active = next;
    }
  }
  function status() { return { active, lastSwitch }; }
  function reset() { down.clear(); active = null; lastSwitch = null; }

  async function request(urls, init, send = fetch) {
    const seen = new Set();
    let failure;
    for (const [index, raw] of urls.entries()) {
      const url = validateEndpoint(raw);
      if (!url || seen.has(url) || down.get(url) > now()) continue;
      seen.add(url);
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      signal.throwIfAborted();
      let reason;
      try {
        // Keep the serialized JSON-RPC body unchanged, including signed transactions.
        const response = await send(url, { ...init, signal }, index);
        reason = await inspectRpc(response, init?.body);
        if (reason === 'stop') return response;
        if (reason === 'ok') {
          down.delete(url);
          select(index, failure || (lastSwitch ? 'Preferred endpoint available' : 'Initial selection'));
          return response;
        }
      } catch (error) {
        if (init?.signal?.aborted || terminalError(error) || error?.name === 'MarketplaceRpcBudgetExhaustedError') throw error;
        reason = timeout.aborted ? 'Request timed out' : 'Connection failed';
      }
      if (active === labels[index]) select(-1, reason);
      down.set(url, now() + 30000);
      failure = labels[index] + ': ' + reason;
    }
    if (failure) select(-1, failure);
    throw new Error(failure || 'All configured RPC endpoints are temporarily unavailable.');
  }
  return { request, status, reset };
}

module.exports = { createRouter, validateEndpoint };
