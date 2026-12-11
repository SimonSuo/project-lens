const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { authorize, refresh, revoke, planAllowed } = require('../src/chatgpt-auth');
const { listChatGPTModels, requestChatGPTPlan } = require('../src/openai');
const { chatGPTFixture } = require('./chatgpt-fixture');

test('uses the subscribed account’s catalog names and order without injecting an API default', async () => {
  const catalog = [
    { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list' },
    { slug: 'gpt-6.1-terra', display_name: 'GPT-6.1 Terra', visibility: 'list' },
    { slug: 'gpt-6-astra', display_name: 'GPT-6 Astra', visibility: 'list' },
    { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hidden' },
  ];
  const models = await listChatGPTModels('account-token', async (url, request) => {
    assert.equal(url, 'https://api.openai.com/v1/models');
    assert.equal(request.headers.Authorization, 'Bearer account-token');
    return Response.json({ models: catalog });
  });
  assert.deepEqual(models, catalog.slice(0, 3).map(model => ({ id: model.slug, name: model.display_name })));
});

test('authorizes a local ChatGPT connection, rotates its token, reads completed guide, then revokes it', async () => {
  const fixture = chatGPTFixture();
  const hostId = 'urn:uuid:' + randomUUID();
  let issued;
  const config = {
    hostId, openBrowser: url => fixture.browser(url, fetch),
    onRegistration: id => { issued = id; }, fetcher: fixture.fetcher,
  };
  const profile = await authorize(config);
  assert.equal(issued, profile.clientId);
  assert.ok(planAllowed(profile));
  assert.equal(profile.email, 'fixture@example.test');
  const rotated = await refresh(profile, fixture.fetcher);
  assert.notEqual(profile.refreshToken, rotated.refreshToken);
  assert.equal(rotated.subject, profile.subject);
  const models = await listChatGPTModels(rotated.accessToken, fixture.fetcher);
  assert.deepEqual(models, [{ id: 'fixture-model', name: 'Fixture model' }]);
  const guide = await requestChatGPTPlan({
    token: rotated.accessToken, model: models[0].id, fetcher: fixture.fetcher,
    context: { evidence: [{ id: 'E1', path: 'omlx/engine_core.py', line: 575 }] },
  });
  assert.deepEqual(guide.architecture.sources, [{ path: 'omlx/engine_core.py', line: 575 }]);
  await revoke(rotated, fixture.fetcher);
  assert.ok(fixture.wasRevoked());
});

test('checks the signed nonce and separates identity from subscription permission', async () => {
  const attempt = fixture => authorize({
    hostId: 'urn:uuid:' + randomUUID(), openBrowser: url => fixture.browser(url, fetch), fetcher: fixture.fetcher,
  });
  await assert.rejects(attempt(chatGPTFixture({ badNonce: true })), { code: 'invalid_identity' });
  const identityOnly = await attempt(chatGPTFixture({ granted: false }));
  assert.equal(identityOnly.subject, 'fixture-user');
  assert.equal(planAllowed(identityOnly), false);
});

test('an SSE usage-limit response stops the inference with a specific error', async () => {
  const fetcher = async () => new Response(
    'data: {"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}}\r\n\r\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
  await assert.rejects(requestChatGPTPlan({
    token: 'fake', model: 'fixture-model', context: { evidence: [{ id: 'E1', path: 'file.py', line: 1 }] }, fetcher,
  }), { code: 'subscription_sharing_usage_limit_exceeded' });
});
