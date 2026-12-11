const { randomUUID } = require('node:crypto');
const { mkdir, readdir, readFile, rename, rmdir, stat, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { authorize, refresh, revoke, planAllowed, ChatGPTError } = require('./chatgpt-auth');

const PROFILE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const metadata = profile => ({
  clientId: profile.clientId, subject: profile.subject, email: profile.email, scopes: [],
});

class ChatGPTSessions {
  constructor({ storage, secrets }) {
    this.storage = storage;
    this.secrets = secrets;
  }

  directory(id) {
    if (!PROFILE.test(id)) throw new ChatGPTError('missing_profile', '找不到这个 ChatGPT 连接。');
    return path.join(this.storage, id);
  }

  async read(id) {
    this.directory(id);
    const record = await this.secrets.get('projectLens.chatgpt.' + id);
    return record ? JSON.parse(record) : null;
  }

  async save(id, profile) {
    const directory = this.directory(id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await this.secrets.store('projectLens.chatgpt.' + id, JSON.stringify(profile));
    await writeFile(path.join(directory, 'profile'), '', { mode: 0o600 });
  }

  async lock(key, operation) {
    await mkdir(this.storage, { recursive: true, mode: 0o700 });
    const lock = path.join(this.storage, key + '.lock');
    const deadline = Date.now() + 18000;
    for (;;) {
      try {
        await mkdir(lock, { mode: 0o700 });
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const info = await stat(lock).catch(() => null);
        if (info && Date.now() - info.mtimeMs > 300000) await rmdir(lock).catch(() => {});
        if (Date.now() > deadline) throw new ChatGPTError('session_busy', '另一窗口正在更新这个 ChatGPT 连接。请稍后再试。');
        await delay(130);
      }
    }
    try {
      return await operation();
    } finally {
      await rmdir(lock).catch(() => {});
    }
  }

  async hostId() {
    return this.lock('host', async () => {
      const file = path.join(this.storage, 'host-id');
      const current = await readFile(file, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      if (current.startsWith('urn:uuid:') && PROFILE.test(current.slice(9))) return current;
      const id = 'urn:uuid:' + randomUUID();
      await writeFile(file, id, { mode: 0o600 });
      return id;
    });
  }

  async profiles() {
    const slots = await readdir(this.storage).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const results = await Promise.all(slots.filter(id => PROFILE.test(id)).map(async id => {
      const info = await this.read(id);
      return info ? { id, email: info.email, sharing: planAllowed(info), signedIn: !!info.accessToken } : null;
    }));
    return results.filter(Boolean);
  }

  async lastModel() {
    try {
      const config = JSON.parse(await readFile(path.join(this.storage, 'last-model.json'), 'utf8'));
      if (PROFILE.test(config?.profileId) && typeof config.id === 'string' && config.id &&
          typeof config.name === 'string' && config.name) return config;
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
  }

  async rememberModel({ profileId, id, name }, onlyIfMissing = false) {
    this.directory(profileId);
    // Existing workspaces seed the preference on upgrade. An explicit newer choice wins.
    if (onlyIfMissing && await this.lastModel()) return;
    await this.lock('last-model', async () => {
      if (onlyIfMissing && await this.lastModel()) return;
      const file = path.join(this.storage, 'last-model.json');
      await writeFile(file + '.tmp', JSON.stringify({ profileId, id, name }), { mode: 0o600 });
      await rename(file + '.tmp', file);
    });
  }

  async signIn({ profileId, openBrowser, onCallback, signal }) {
    const hostId = await this.hostId();
    const id = profileId || randomUUID();
    this.directory(id);
    return this.lock(id, async () => {
      const profile = await this.read(id);
      const session = await authorize({
        hostId, profile, openBrowser, onCallback, signal,
        reconsent: !!profile?.accessToken && !planAllowed(profile),
        onRegistration: clientId => this.save(id, { clientId, scopes: [] }),
      });
      await this.save(id, session);
      return { id, email: session.email, sharing: planAllowed(session), signedIn: true };
    });
  }

  async access(id) {
    this.directory(id);
    const session = await this.read(id);
    if (!planAllowed(session)) throw new ChatGPTError('reauthorize', '请选择 ChatGPT 账户并授权使用订阅。');
    if (Date.now() + 45000 < session.expiresAt ||
        (Date.now() < session.expiresAt && Date.now() < session.refreshAt)) return session.accessToken;
    return this.lock(id, async () => {
      const latest = await this.read(id);
      if (!planAllowed(latest)) throw new ChatGPTError('reauthorize', '请重新连接 ChatGPT 账户。');
      if (Date.now() + 45000 < latest.expiresAt ||
          (Date.now() < latest.expiresAt && Date.now() < latest.refreshAt)) return latest.accessToken;
      try {
        const renewed = await refresh(latest);
        await this.save(id, renewed);
        if (!planAllowed(renewed)) throw new ChatGPTError('reauthorize', 'ChatGPT 订阅使用权限已改变。请重新授权。');
        return renewed.accessToken;
      } catch (error) {
        if (['invalid_grant', 'invalid_client'].includes(error.code)) await this.save(id, metadata(latest));
        throw error;
      }
    });
  }

  async signOut(id) {
    this.directory(id);
    return this.lock(id, async () => {
      const profile = await this.read(id);
      if (!profile) return true;
      let confirmed = false;
      try {
        await revoke(profile);
        confirmed = true;
      } catch {
        try {
          await delay(400);
          await revoke(profile);
          confirmed = true;
        } catch { /* clear the local session even if revocation could not be confirmed */ }
      }
      await this.save(id, metadata(profile));
      return confirmed;
    });
  }
}

module.exports = { ChatGPTSessions };
