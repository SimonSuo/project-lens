const { createHash, createPublicKey, randomBytes, verify } = require('node:crypto');
const { createServer } = require('node:http');

const AUTH = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const REGISTRATION = 'dynamic_agent_client';
const SCOPE = 'chatgpt.tokens.use.direct';
const SCOPES = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', SCOPE];
const CALLBACK = '/auth/callback';

class ChatGPTError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function planAllowed(session) {
  return !!session?.accessToken && [SCOPE, 'resource.invoke'].every(scope => session.scopes?.includes(scope));
}

function timeoutSignal(ms, signal) {
  const deadline = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([deadline, signal]) : deadline;
}

let desktopNet;
if (process.versions.electron) {
  try { desktopNet = require('electron').net; } catch { /* Node-only extension host */ }
}

async function chatGPTRequest(url, options = {}) {
  const init = { ...options, redirect: 'error', credentials: 'omit', cache: 'no-store' };
  try {
    if (desktopNet?.fetch) {
      const config = require('vscode').workspace.getConfiguration('http');
      // Use Chromium's system proxy/PAC handling. Preserve explicit VS Code proxy choices.
      if (!config.get('proxy') && config.get('proxySupport') !== 'off') {
        return await desktopNet.fetch(url, init);
      }
    }
    return await globalThis.fetch(url, init);
  } catch (error) {
    if (init.signal?.aborted) throw init.signal.reason;
    const reason = error.cause?.code || /^net::(ERR_[A-Z0-9_]+)$/.exec(error.message)?.[1];
    const code = typeof reason === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(reason) ? '（' + reason + '）' : '';
    throw new ChatGPTError('network', 'VS Code 无法连接 ' + new URL(url).hostname + code + '。请重试或检查代理设置。');
  }
}

async function oauthPost(path, fields, fetcher, signal) {
  const response = await fetcher(AUTH + path, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
    signal: timeoutSignal(14000, signal),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    const code = typeof result.error === 'string' ? result.error : result.error?.code;
    if (code === 'invalid_grant' || code === 'invalid_client') {
      throw new ChatGPTError(code, 'ChatGPT 登录已不能继续。请重新授权。');
    }
    throw new ChatGPTError('oauth_http', 'ChatGPT 授权请求失败（HTTP ' + response.status + '）。');
  }
  return response;
}

async function verifyIdentity(token, clientId, nonce, fetcher, signal) {
  const reject = () => new ChatGPTError('invalid_identity', '无法验证 ChatGPT 返回的账户身份。');
  let chunks, header, claims;
  try {
    chunks = token.split('.');
    if (chunks.length !== 3 || chunks.some(chunk => !/^[\w-]+$/.test(chunk))) throw reject();
    [header, claims] = chunks.slice(0, 2).map(chunk => JSON.parse(Buffer.from(chunk, 'base64url').toString()));
  } catch {
    throw reject();
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw reject();
  const response = await fetcher(AUTH + '/.well-known/jwks.json', {
    redirect: 'error', signal: timeoutSignal(10000, signal),
  });
  if (!response.ok) throw new ChatGPTError('jwks_unavailable', '无法获取 ChatGPT 验证公钥。');
  const jwks = await response.json();
  const key = jwks.keys?.find(item => item.kid === header.kid && item.kty === 'RSA' && (!item.use || item.use === 'sig'));
  try {
    if (!key || !verify('RSA-SHA256', Buffer.from(chunks.slice(0, 2).join('.')),
      createPublicKey({ key, format: 'jwk' }), Buffer.from(chunks[2], 'base64url'))) throw reject();
  } catch {
    throw reject();
  }
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const now = Date.now() / 1000;
  if (claims.iss !== AUTH || !audience.includes(clientId) ||
      ((audience.length > 1 || claims.azp !== undefined) && claims.azp !== clientId) ||
      !Number.isFinite(claims.exp) || claims.exp <= now ||
      (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now + 30)) ||
      (nonce !== undefined && claims.nonce !== nonce) ||
      typeof claims.sub !== 'string' || !claims.sub) throw reject();
  return { subject: claims.sub, email: typeof claims.email === 'string' ? claims.email : undefined };
}

async function tokens(result, previous, { clientId, nonce, fetcher, signal }) {
  const idToken = nonce === undefined ? undefined : result.id_token;
  const identity = idToken
    ? await verifyIdentity(idToken, clientId, nonce, fetcher, signal)
    : previous;
  if ((nonce !== undefined && !idToken) || !identity?.subject ||
      (previous?.subject && identity.subject !== previous.subject)) {
    throw new ChatGPTError('invalid_identity', '当前 ChatGPT 账户与此连接的已验证身份不一致。');
  }
  if (typeof result.access_token !== 'string' || !result.access_token ||
      String(result.token_type).toLowerCase() !== 'bearer' ||
      !Number.isFinite(result.expires_in) || result.expires_in <= 0) {
    throw new ChatGPTError('invalid_tokens', 'ChatGPT 返回的登录凭据不完整。');
  }
  const scopes = typeof result.scope === 'string' ? result.scope.split(/\s+/).filter(Boolean)
    : nonce === undefined ? previous.scopes || [] : [];
  const replacement = typeof result.refresh_token === 'string' && result.refresh_token ? result.refresh_token : undefined;
  if (nonce === undefined && !replacement) {
    throw new ChatGPTError('invalid_tokens', 'ChatGPT 未返回新的会话续期凭据。');
  }
  const earliest = typeof result.earliest_refresh_at === 'number'
    ? result.earliest_refresh_at * 1000 : Date.parse(result.earliest_refresh_at);
  return {
    clientId, subject: identity.subject, email: identity.email || previous?.email,
    idToken: idToken || previous?.idToken, accessToken: result.access_token,
    refreshToken: replacement, scopes, expiresAt: Date.now() + result.expires_in * 1000,
    refreshAt: Number.isFinite(earliest) ? earliest : 0,
  };
}

async function authorize({ hostId, profile, onRegistration, onCallback, reconsent, openBrowser, signal, fetcher = chatGPTRequest }) {
  const attempt = timeoutSignal(180000, signal);
  const state = randomBytes(32).toString('base64url');
  const nonce = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  let redirect;
  let finish;
  let received = false;
  const callback = new Promise(resolve => { finish = resolve; });
  const server = createServer((request, response) => {
    let location;
    try { location = new URL(request.url, redirect); } catch { /* invalid callback */ }
    const valid = redirect && request.method === 'GET' && request.headers.host === redirect.host
      && location?.origin === redirect.origin && location.pathname === CALLBACK
      && location.searchParams.getAll('state').length === 1 && location.searchParams.get('state') === state;
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (!valid || received) {
      response.writeHead(400).end('无法验证这次授权回调。');
      return;
    }
    received = true;
    const scriptNonce = randomBytes(16).toString('base64');
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'nonce-" + scriptNonce + "'");
    response.writeHead(200).end('<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
      + '<title>返回 VS Code</title><script nonce="' + scriptNonce + '">'
      + "history.replaceState(null,'','/auth/complete');</script>"
      + '<p>授权回调已返回。请切回 VS Code 查看登录结果，并完成模型选择。</p></html>');
    finish(location.searchParams);
  });
  const cancel = () => finish(null);
  attempt.addEventListener('abort', cancel, { once: true });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    if (attempt.aborted) throw new ChatGPTError('cancelled', '已取消 ChatGPT 登录。');
    redirect = new URL('http://127.0.0.1:' + server.address().port + CALLBACK);
    const url = new URL(AUTH + '/api/accounts/authorize');
    url.search = new URLSearchParams({
      client_id: profile?.clientId || REGISTRATION,
      ...(!profile?.clientId ? { agent_name_hint: 'Project Lens' } : {}),
      ...(reconsent ? { prompt: 'consent' } : {}),
      ext_agent_host_id: hostId, response_type: 'code', redirect_uri: redirect.href,
      scope: SCOPES.join(' '), resource: RESOURCE, state, nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    if (!(await openBrowser(url.href))) throw new ChatGPTError('browser', '无法打开 ChatGPT 登录页面。');
    const result = await callback;
    if (!result) throw new ChatGPTError('cancelled', 'ChatGPT 登录已取消或超时。');
    if (result.has('error')) throw new ChatGPTError('declined', 'ChatGPT 登录或授权未完成。');
    const code = result.get('code');
    const issued = result.get('client_id');
    const clientId = issued || profile?.clientId;
    if (!code || !clientId || clientId === REGISTRATION ||
        (issued && profile?.clientId && issued !== profile.clientId)) {
      throw new ChatGPTError('bad_callback', 'ChatGPT 返回的注册信息不完整。');
    }
    onCallback?.();
    if (!profile?.clientId && onRegistration) await onRegistration(clientId);
    const response = await oauthPost('/api/accounts/oauth/token', {
      grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier,
      redirect_uri: redirect.href, resource: RESOURCE,
    }, fetcher, attempt);
    return await tokens(await response.json(), profile, { clientId, nonce, fetcher, signal: attempt });
  } catch (error) {
    if (signal?.aborted) throw new ChatGPTError('cancelled', '已取消 ChatGPT 登录。');
    throw error;
  } finally {
    attempt.removeEventListener('abort', cancel);
    server.close();
    server.closeAllConnections?.();
  }
}

async function refresh(profile, fetcher = chatGPTRequest) {
  if (!profile.refreshToken) throw new ChatGPTError('invalid_grant', '请重新连接 ChatGPT 账户。');
  const response = await oauthPost('/api/accounts/oauth/token', {
    grant_type: 'refresh_token', client_id: profile.clientId,
    refresh_token: profile.refreshToken, resource: RESOURCE,
  }, fetcher);
  return tokens(await response.json(), profile, { clientId: profile.clientId, fetcher });
}

async function revoke(profile, fetcher = chatGPTRequest) {
  if (!profile.refreshToken) return;
  await oauthPost('/api/accounts/oauth/revoke', {
    token: profile.refreshToken, token_type_hint: 'refresh_token', client_id: profile.clientId,
  }, fetcher);
}

module.exports = { RESOURCE, ChatGPTError, authorize, refresh, revoke, planAllowed, timeoutSignal, chatGPTRequest };
