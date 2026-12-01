import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { privateEntry } from '../../termux/preflight.js';
import { RequestError } from '../utils/errors.js';
import { childEnvironment } from './runtime-command.js';

// @group Validation : Constrain provider requests to one name, one hostname and owner-private files
const execute = promisify(execFile);
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const CLOUDFLARE_ID = /^[a-f0-9]{32}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CERT_ERROR = 'Run cloudflared tunnel login in Termux for this domain and keep cert.pem owner-private.';
const CREDENTIAL_ERROR = 'The saved tunnel credentials are invalid, inaccessible or belong to another account.';
const ZONE_ERROR = 'Cloudflare could not verify the login zone. Check that the selected zone allows Zone Read or DNS Write.';

async function privateContents(path, message, optional = false) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const entry = await file.stat();
      if (!entry.isFile() || entry.uid !== process.getuid() || (entry.mode & 0o077) || entry.size > 65536) throw new Error();
      return await file.readFile('utf8');
    } finally { await file.close(); }
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw new RequestError(409, message);
  }
}

function originCertificate(contents) {
  try {
    const blocks = [...contents.matchAll(/-----BEGIN ARGO TUNNEL TOKEN-----\s+([A-Za-z0-9+/=\s]+?)\s+-----END ARGO TUNNEL TOKEN-----/g)];
    if (blocks.length !== 1) throw new Error();
    const cert = JSON.parse(Buffer.from(blocks[0][1], 'base64').toString('utf8'));
    if (!CLOUDFLARE_ID.test(cert.zoneID) || !CLOUDFLARE_ID.test(cert.accountID) ||
        typeof cert.apiToken !== 'string' || !/^[!-~]+$/.test(cert.apiToken) ||
        (cert.endpoint && cert.endpoint !== 'fed')) throw new Error();
    return cert;
  } catch { throw new RequestError(409, CERT_ERROR); }
}

async function credentialId(path, account) {
  const contents = await privateContents(path, CREDENTIAL_ERROR, true);
  if (contents === null) return null;
  try {
    const { AccountTag, TunnelID, TunnelSecret } = JSON.parse(contents);
    if (AccountTag !== account || typeof TunnelID !== 'string' || !UUID.test(TunnelID) ||
        typeof TunnelSecret !== 'string') throw new Error();
    const secret = Buffer.from(TunnelSecret, 'base64');
    if (secret.length < 32 || secret.toString('base64') !== TunnelSecret) throw new Error();
    return TunnelID;
  } catch { throw new RequestError(409, CREDENTIAL_ERROR); }
}

// @group Authorization : Verify the certificate zone before the CLI can create anything in it
async function readZoneResource(cert, suffix = '') {
  const endpoint = cert.endpoint === 'fed' ? 'https://api.fed.cloudflare.com' : 'https://api.cloudflare.com';
  const response = await fetch(endpoint + '/client/v4/zones/' + cert.zoneID + suffix, {
    headers: { Authorization: 'Bearer ' + cert.apiToken, Accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) { await response.body?.cancel(); throw new Error('Cloudflare API request failed'); }
  const body = await response.json();
  if (body.success !== true) throw new Error('Cloudflare API request failed');
  return body.result;
}

async function verifyZone(cert, hostname) {
  let zone;
  try {
    zone = await readZoneResource(cert);
    if (zone?.id !== cert.zoneID || (zone.account?.id !== undefined && zone.account.id !== cert.accountID) ||
        typeof zone.name !== 'string' || !zone.name.split('.').every(label => LABEL.test(label))) throw new Error();
  } catch { throw new RequestError(502, ZONE_ERROR); }
  if (!hostname.endsWith('.' + zone.name)) {
    throw new RequestError(409, 'The configured domain is outside the zone selected in cloudflared tunnel login.');
  }
}

// @group Utilities > Cloudflared : Keep provider output private and ignore operator CLI config and environment flags
async function cloudflared(certPath, directory, args, stage) {
  try {
    return await execute('cloudflared', ['tunnel', '--config=', '--origincert', certPath, ...args], {
      cwd: directory, env: childEnvironment(), timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    if (error.code === 'ENOENT') throw new RequestError(503, 'Install cloudflared in Termux before starting a tunnel.');
    if (error.killed) throw new RequestError(504, 'Cloudflare timed out. Retry to resume provisioning.');
    if (stage === 'DNS route' && /\b8105[34]\b|record with that host already exists/i.test(error.stderr || '')) {
      throw new RequestError(409, 'A DNS record already exists at this hostname. Choose another name.');
    }
    if (stage === 'tunnel creation' && /tunnel with (?:this|that) name already exists/i.test(error.stderr || '')) {
      throw new RequestError(409, 'This Cloudflare tunnel name is already in use. Choose another name.');
    }
    throw new RequestError(502, 'Cloudflare ' + stage + ' failed. Check the connection and Cloudflare login, then retry.');
  }
}

async function remoteId(certPath, directory, name) {
  const { stdout } = await cloudflared(certPath, directory, ['list', '--output', 'json', '--name', name], 'tunnel lookup');
  try {
    const entries = JSON.parse(stdout);
    // cloudflared serializes its nil result slice as null when the account has no matching tunnel.
    if (entries === null || (Array.isArray(entries) && !entries.length)) return null;
    if (!Array.isArray(entries) || entries.length !== 1 || entries[0].name !== name ||
        !UUID.test(entries[0].id)) throw new Error();
    return entries[0].id;
  } catch { throw new RequestError(502, 'Cloudflare returned an unexpected tunnel lookup result.'); }
}

// @group Validation > Routing : Independently verify an ambiguous DNS acknowledgement using the account's records
function dnsName(value) { return typeof value === 'string' ? value.toLowerCase().replace(/\.$/, '') : ''; }

async function routeDns(cert, certPath, directory, id, hostname) {
  let failure = new RequestError(502, 'Cloudflare did not confirm the requested DNS hostname. Check the route in Cloudflare.');
  let output;
  try {
    output = await cloudflared(certPath, directory, ['route', 'dns', '--overwrite-dns=false', id, hostname], 'DNS route');
  } catch (error) { failure = error; }
  if (output) {
    const summary = /(?:Added CNAME ([a-z0-9.-]+) which will route to this tunnel|([a-z0-9.-]+) (?:is already configured|updated) to route to your tunnel)/i
      .exec(output.stdout + '\n' + output.stderr);
    if (summary) {
      if (dnsName(summary[1] || summary[2]) !== hostname) throw failure;
      return;
    }
  }
  const query = new URLSearchParams({ type: 'CNAME', name: hostname });
  const records = await readZoneResource(cert, '/dns_records?' + query).catch(() => null);
  if (!Array.isArray(records) || records.length !== 1 || records[0]?.type !== 'CNAME' ||
      dnsName(records[0].name) !== hostname || dnsName(records[0].content) !== id + '.cfargotunnel.com' ||
      records[0].proxied !== true) throw failure;
}

// @group BusinessLogic > Provisioning : Resume from local credentials, and only add a route without DNS overwrite
export async function provisionTunnel({ name, hostname, directory, certPath }) {
  if (typeof name !== 'string' || !LABEL.test(name) || typeof hostname !== 'string' || hostname.length > 253 ||
      !hostname.startsWith(name + '.') || hostname.split('.').length < 3 ||
      !hostname.split('.').every(label => LABEL.test(label))) throw new RequestError(400, 'Invalid tunnel name or hostname.');
  if (typeof directory !== 'string' || !isAbsolute(directory) || typeof certPath !== 'string' || !isAbsolute(certPath)) {
    throw new RequestError(409, 'An absolute tunnel profile directory and certificate path are required.');
  }
  try { await privateEntry(directory, true); }
  catch { throw new RequestError(409, 'The tunnel profile directory must exist and be owner-private.'); }
  const cert = originCertificate(await privateContents(certPath, CERT_ERROR));
  const credentialsFile = join(directory, 'credentials.json');
  let owned = await credentialId(credentialsFile, cert.accountID);
  await verifyZone(cert, hostname);
  const remote = await remoteId(certPath, directory, name);
  if (remote !== owned) {
    throw new RequestError(409, 'The Cloudflare tunnel and local credentials do not match. Choose another name or restore this profile.');
  }
  if (!owned) {
    let failure;
    try { await cloudflared(certPath, directory, ['create', '--credentials-file', credentialsFile, name], 'tunnel creation'); }
    catch (error) { failure = error; }
    // A command's acknowledgement can be lost after Cloudflare created the tunnel and the CLI saved its secret.
    owned = await credentialId(credentialsFile, cert.accountID);
    if (!owned || owned !== await remoteId(certPath, directory, name)) {
      throw failure || new RequestError(502, 'Cloudflare has not confirmed the new tunnel and its local credentials. Retry to resume.');
    }
  }
  await routeDns(cert, certPath, directory, owned, hostname);
  return { name, id: owned, hostname, credentialsFile };
}
