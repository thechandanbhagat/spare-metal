import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { privateEntry } from '../../termux/preflight.js';
import { RequestError } from '../utils/errors.js';
import { atomicWrite } from './runtime-nginx.js';
import { TunnelConnector } from './tunnel-connector.js';
import { provisionTunnel } from './tunnel-provider.js';

// @group Validation : Allow one DNS label beneath the domain the owner configured in Termux
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function checkDomain(domain) {
  if (typeof domain !== 'string' || domain.length > 251 || !domain.includes('.') ||
      !domain.split('.').every(label => LABEL.test(label)) || !/[a-z]/.test(domain.split('.').at(-1))) {
    throw new RequestError(400, 'Use a DNS domain such as example.com, without a scheme or port.');
  }
}

async function privateDirectory(directory) {
  await mkdir(directory, { mode: 0o700, recursive: true });
  await privateEntry(directory, true);
}

// @group BusinessLogic > Synchronization : Serialize CLI setup and browser mutations across controller restarts
async function change(stateDir, work) {
  const digest = createHash('sha256').update(await realpath(stateDir)).digest('hex');
  const lock = createServer(socket => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      lock.once('error', reject);
      lock.listen('\0sparemetal-tunnel-' + digest, resolve);
    });
  } catch (error) {
    if (error.code === 'EADDRINUSE') throw new RequestError(409, 'Another tunnel change is in progress. Refresh and retry.');
    throw error;
  }
  try { return await work(); }
  finally { await new Promise(resolve => lock.close(resolve)); }
}

// @group BusinessLogic > Tunnels : Use owner-configured credentials and keep Cloudflare operations off normal deployment paths
export class NamedTunnels {
  constructor(config, { connector = new TunnelConnector(config), provision = provisionTunnel, home = homedir() } = {}) {
    this.config = config;
    this.connector = connector;
    this.provision = provision;
    this.root = join(config.stateDir, 'tunnels');
    this.settingsPath = join(this.root, 'settings.json');
    this.certPath = join(home, '.cloudflared', 'cert.pem');
  }

  async settings() {
    try {
      await privateEntry(this.root, true);
      await privateEntry(this.settingsPath);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const settings = JSON.parse(await readFile(this.settingsPath, 'utf8'));
    checkDomain(settings.domain);
    if (!/^[a-f0-9]{32}$/.test(settings.ownerKey)) throw new Error('Invalid tunnel owner key');
    return settings;
  }

  async configure(domain) {
    domain = domain?.trim().toLowerCase();
    checkDomain(domain);
    return change(this.config.stateDir, async () => {
      try { await privateEntry(this.certPath); }
      catch { throw new RequestError(400, 'Run cloudflared tunnel login in Termux and keep ~/.cloudflared/cert.pem owner-private (chmod 600).'); }
      await privateDirectory(this.root);
      const previous = await this.settings();
      if (previous?.domain === domain) return;
      if (previous) {
        const { running, wanted } = await this.connector.status();
        if (running || wanted) throw new RequestError(409, 'Stop the current tunnel before changing its domain.');
      }
      const ownerKey = previous?.ownerKey || randomBytes(16).toString('hex');
      await atomicWrite(this.settingsPath, JSON.stringify({ domain, ownerKey }) + '\n');
    });
  }

  async ownerKey() {
    const settings = await this.settings();
    if (!settings) throw new RequestError(409, 'Configure the domain in Termux first.');
    return settings.ownerKey;
  }

  async authorized(key) {
    if (typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key)) return false;
    const settings = await this.settings();
    return Boolean(settings && timingSafeEqual(Buffer.from(settings.ownerKey), Buffer.from(key)));
  }

  async view() {
    const settings = await this.settings();
    if (!settings) return { enabled: false };
    const { running, wanted, name, hostname } = await this.connector.status();
    const selected = LABEL.test(name || '') && hostname === name + '.' + settings.domain;
    return { enabled: true, domain: settings.domain, running, wanted: Boolean(wanted),
      name: selected ? name : null, hostname: selected ? hostname : null };
  }

  async start(name) {
    if (typeof name !== 'string' || !LABEL.test(name)) {
      throw new RequestError(400, 'Use a lowercase name of 1–63 letters, digits or internal hyphens.');
    }
    if (this.starting) {
      if (this.starting.name === name) return this.starting.operation;
      throw new RequestError(409, 'Another tunnel change is in progress. Refresh and retry.');
    }
    const operation = change(this.config.stateDir, async () => {
      const settings = await this.settings();
      if (!settings) throw new RequestError(409, 'Configure the domain in Termux first.');
      const hostname = name + '.' + settings.domain;
      if (hostname.length > 253) throw new RequestError(400, 'The full hostname is too long.');
      if (!['0.0.0.0', '127.0.0.1'].includes(this.config.listenHost)) {
        throw new RequestError(409, 'Configure the site to accept IPv4 loopback traffic before starting a tunnel.');
      }
      const current = await this.connector.status();
      if ((current.running || current.wanted) && current.hostname !== hostname) {
        throw new RequestError(409, 'Stop the current tunnel before starting a different name.');
      }
      if (current.running && current.wanted) return;
      const profiles = join(this.root, 'profiles');
      const zone = join(profiles, settings.domain);
      const directory = join(zone, name);
      for (const path of [profiles, zone, directory]) await privateDirectory(path);
      const profile = await this.provision({ name, hostname, directory, certPath: this.certPath });
      await this.connector.start(profile);
    });
    this.starting = { name, operation };
    try { return await operation; }
    finally { this.starting = null; }
  }

  async stop() {
    return change(this.config.stateDir, () => this.connector.stop());
  }
}
