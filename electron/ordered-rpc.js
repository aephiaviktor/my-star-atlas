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
  return /rate[ _-]?limit|too many requests|max usage|quota|credits?|unauthorized|forbidden|payment required|invalid api.?key|\b429\b/i.test(message);
}

async function failureReason(response) {
  if (response.status === 408) return 'Request timed out';
  if (response.status >= 500) {
    const body = await response.clone().text();
    return restricted(body) ? null : 'HTTP ' + response.status;
  }
  if (!response.ok || !response.clone) return null;
  let payload;
  try { payload = await response.clone().json(); }
  catch { return 'Invalid RPC response'; }
  // Never replay a batch that might already have partially succeeded.
  if (Array.isArray(payload)) return null;
  const error = payload?.error;
  if (!error || restricted(error.message)) return null;
  return [-32005, -32016, -32603, -32004].includes(error.code) ? 'RPC node unavailable' : null;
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
        reason = await failureReason(response);
        if (!reason) {
          down.delete(url);
          select(index, failure || (lastSwitch ? 'Preferred endpoint available' : 'Initial selection'));
          return response;
        }
      } catch (error) {
        if (init?.signal?.aborted || restricted(error.message) || error.name === 'MarketplaceRpcBudgetExhaustedError') throw error;
        if (!timeout.aborted && !/fetch failed|failed to fetch|network|socket|connection reset|timed? ?out|ECONN|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_/i.test([error.message, error.code, error.cause?.code].join(' '))) throw error;
        reason = timeout.aborted ? 'Request timed out' : 'Connection failed';
      }
      down.set(url, now() + 30000);
      failure = labels[index] + ': ' + reason;
    }
    select(-1, failure || 'No available endpoint');
    throw new Error(failure || 'All configured RPC endpoints are temporarily unavailable.');
  }
  return { request, status, reset };
}

module.exports = { createRouter, validateEndpoint };
