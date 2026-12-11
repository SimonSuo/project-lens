const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');

function chatGPTFixture({ granted = true, badNonce = false } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture', use: 'sig' };
  const clientId = 'oaiapp_fixture';
  let attempt;
  let refreshes = 0;
  let revoked = false;
  const requests = [];
  function jwt(nonce) {
    const claims = {
      iss: 'https://auth.openai.com', sub: 'fixture-user', aud: clientId,
      exp: Math.floor(Date.now() / 1000) + 500, nonce, email: 'fixture@example.test',
    };
    const fields = [{ alg: 'RS256', kid: key.kid }, claims].map(x => Buffer.from(JSON.stringify(x)).toString('base64url'));
    return [...fields, sign('RSA-SHA256', Buffer.from(fields.join('.')), privateKey).toString('base64url')].join('.');
  }

  async function browser(url, fetcher) {
    attempt = new URL(url);
    assert.equal(attempt.origin, 'https://auth.openai.com');
    assert.equal(attempt.pathname, '/api/accounts/authorize');
    assert.equal(attempt.searchParams.get('resource'), 'https://api.openai.com/v1');
    assert.equal(attempt.searchParams.get('code_challenge_method'), 'S256');
    assert.match(attempt.searchParams.get('scope'), /chatgpt\.tokens\.use\.direct/);
    assert.match(attempt.searchParams.get('ext_agent_host_id'), /^urn:uuid:/);
    const redirect = new URL(attempt.searchParams.get('redirect_uri'));
    assert.equal(redirect.hostname, '127.0.0.1');
    redirect.searchParams.set('state', 'incorrect-state');
    assert.equal((await fetcher(redirect)).status, 400);
    redirect.searchParams.set('state', attempt.searchParams.get('state'));
    redirect.searchParams.set('code', 'fixture-code');
    if (attempt.searchParams.get('client_id') === 'dynamic_agent_client') redirect.searchParams.set('client_id', clientId);
    assert.equal((await fetcher(redirect)).status, 200);
    return true;
  }

  async function fetcher(url, options) {
    const endpoint = new URL(url);
    if (endpoint.pathname === '/.well-known/jwks.json') return Response.json({ keys: [key] });
    if (endpoint.pathname === '/api/accounts/oauth/revoke') {
      assert.equal(new URLSearchParams(options.body).get('client_id'), clientId);
      revoked = true;
      return new Response('');
    }
    if (endpoint.pathname === '/api/accounts/oauth/token') {
      const fields = new URLSearchParams(options.body);
      assert.equal(fields.get('client_id'), clientId);
      assert.equal(fields.get('resource'), 'https://api.openai.com/v1');
      const type = fields.get('grant_type');
      if (type === 'authorization_code') {
        assert.equal(fields.get('redirect_uri'), attempt.searchParams.get('redirect_uri'));
        assert.equal(fields.get('code'), 'fixture-code');
        assert.equal(createHash('sha256').update(fields.get('code_verifier')).digest('base64url'), attempt.searchParams.get('code_challenge'));
      } else {
        assert.equal(type, 'refresh_token');
        assert.equal(fields.get('refresh_token'), 'fixture-refresh-' + refreshes);
        refreshes++;
      }
      return Response.json({
        token_type: 'Bearer', access_token: 'fixture-access-' + refreshes,
        refresh_token: 'fixture-refresh-' + refreshes, expires_in: 3600,
        ...(type === 'authorization_code' ? {
          id_token: jwt(badNonce ? 'mismatch' : attempt.searchParams.get('nonce')),
          scope: 'openid profile email offline_access resource.invoke' + (granted ? ' chatgpt.tokens.use.direct' : ''),
        } : {}),
      });
    }
    if (endpoint.pathname === '/v1/models') {
      assert.equal(options.headers.Authorization, 'Bearer fixture-access-' + refreshes);
      return Response.json({ models: [{ slug: 'fixture-model', display_name: 'Fixture model', visibility: 'list' },
        { slug: 'hidden', display_name: 'Hidden', visibility: 'hidden' }] });
    }
    assert.equal(endpoint.href, 'https://api.openai.com/v1/responses');
    assert.equal(options.headers.Authorization, 'Bearer fixture-access-' + refreshes);
    const body = JSON.parse(options.body);
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.ok(!('max_output_tokens' in body));
    assert.ok(!('tools' in body));
    assert.equal(body.input[0].role, 'user');
    const input = JSON.parse(body.input[0].content);
    requests.push(input);
    const related = input.evidence.find(item => item.path === 'omlx/engine_core.py') || input.evidence[0];
    const section = (text, entry) => ({ text, evidence_ids: entry ? [entry.id] : [] });
    const guide = {
      architecture: section('调度层接收引擎推进请求。', related),
      purpose: section('把等待中的请求加入推理批次。', input.evidence[0]),
      relationships: section('从 EngineCore 跟到 Scheduler.step。', related),
    };
    if (input.focus) {
      guide.purpose = section('把多次调度合并到一次执行器交接。', input.evidence[0]);
      guide.variables = input.focus.variables.map(variable => {
        const line = variable.writes[0] || variable.reads[0];
        const entry = input.evidence.find(item => item.path === input.activeFile && item.line === line);
        const text = variable.name === 'budget' ? '控制本轮连续调度的时间上限。' : '读取和更新 ' + variable.name + '。';
        return { name: variable.name, ...section(text, entry) };
      });
    }
    const payload = 'data: ' + JSON.stringify({ type: 'response.completed', response: {
      output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(guide) }] }],
    }}) + '\n\n';
    const bytes = Buffer.from(payload);
    return new Response(new ReadableStream({ start(controller) {
      for (let i = 0; i < bytes.length; i += 21) controller.enqueue(bytes.subarray(i, i + 21));
      controller.close();
    }}), { headers: { 'Content-Type': 'text/event-stream' } });
  }

  return { browser, fetcher, requests, wasRevoked: () => revoked };
}

module.exports = { chatGPTFixture };
