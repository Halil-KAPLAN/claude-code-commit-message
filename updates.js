// Fast retry for extension updates stuck on a slow Marketplace CDN connection.
const vscode = require('vscode');
const https = require('https');
const dns = require('dns');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream');

const GALLERY = 'https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery';
const VSIX_ASSET = 'Microsoft.VisualStudio.Services.VSIXPackage';
const MIN_SPEED = 100 * 1024; // bytes/s; below this a connection counts as stalled
const WINDOW = 5000;
const MAX_TRIES = 8;

// The log of the process that installs extensions here: the remote server or the local shared process.
function installerLog(logUri) {
  let dir = logUri.fsPath;
  for (let i = 0; i < 5; i++) {
    for (const name of ['remoteagent.log', 'sharedprocess.log']) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) return file;
    }
    dir = path.dirname(dir);
  }
  return null;
}

// Extensions whose install started in this session and has not finished or failed.
function pendingInstalls(logFile) {
  const state = new Map();
  for (const line of fs.readFileSync(logFile, 'utf8').split('\n')) {
    let m;
    if ((m = /\[info\] Installing extension: (\S+)/.exec(line))) state.set(m[1].toLowerCase(), true);
    else if ((m = /Extension installed successfully: (\S+)/.exec(line))) state.set(m[1].toLowerCase(), false);
    else if ((m = /\[error\] Error while installing the extension (\S+)/.exec(line))) state.set(m[1].toLowerCase(), false);
  }
  return [...state].filter(([, pending]) => pending).map(([id]) => id);
}

function installedMetadata(extensionsDir, id) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(extensionsDir, 'extensions.json'), 'utf8'));
    return list.find((e) => e.identifier.id.toLowerCase() === id) || null;
  } catch {
    return null;
  }
}

function targetPlatform() {
  return `${process.platform}-${process.arch === 'arm' ? 'armhf' : process.arch}`;
}

// "^1.94.0", ">=1.90.0", "*" against the running VS Code version.
function engineOk(range) {
  const want = /(\d+)\.(\d+)\.(\d+)/.exec(range || '');
  if (!want) return true;
  const have = vscode.version.split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i++) {
    if (have[i] !== Number(want[i + 1])) return have[i] > Number(want[i + 1]);
  }
  return true;
}

function postJson(url, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json;api-version=7.2-preview.1' },
        timeout: 20000,
      },
      (res) => {
        let data = '';
        res.on('data', (d) => (data += d));
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`Marketplace returned HTTP ${res.statusCode}`));
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Marketplace query timed out')));
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

// The newest version VS Code itself would pick: this platform, compatible engine, pre-release only if opted in.
async function latestVersion(id, preRelease) {
  const flags = 0x1 | 0x2 | 0x10 | 0x80; // versions, files, version properties, asset URI
  const res = await postJson(GALLERY, { filters: [{ criteria: [{ filterType: 7, value: id }] }], flags });
  const ext = res.results && res.results[0].extensions[0];
  if (!ext) throw new Error(`${id} was not found on the Marketplace.`);
  const platform = targetPlatform();
  for (const v of ext.versions) {
    if (v.targetPlatform && v.targetPlatform !== platform) continue;
    const prop = (key) => ((v.properties || []).find((p) => p.key === key) || {}).value;
    if (!preRelease && prop('Microsoft.VisualStudio.Code.PreRelease') === 'true') continue;
    if (!engineOk(prop('Microsoft.VisualStudio.Code.Engine'))) continue;
    const file = (v.files || []).find((f) => f.assetType === VSIX_ASSET);
    return { name: ext.displayName || id, version: v.version, url: file ? file.source : `${v.assetUri}/${VSIX_ASSET}` };
  }
  throw new Error(`No compatible version of ${id} was found for ${platform}.`);
}

// One connection; resolves when it ends, stalls or fails. Retries resume from what is on disk.
function fetchOnce(url, file, opts) {
  const { start, avoid, watchdog, onBytes, token } = opts;
  return new Promise((resolve) => {
    let ip = null;
    let timer = null;
    const done = (result) => {
      clearInterval(timer);
      resolve({ ip, ...result });
    };
    const req = https.get(
      url,
      {
        // A fresh connection every time, steered away from edges that already stalled.
        agent: false,
        headers: start ? { Range: `bytes=${start}-` } : {},
        lookup: (host, lookupOpts, cb) =>
          dns.lookup(host, { all: true }, (err, list) => {
            if (err) return cb(err);
            const pick = list.find((a) => !avoid.has(a.address)) || list[0];
            ip = pick.address;
            if (lookupOpts && lookupOpts.all) cb(null, [pick]);
            else cb(null, pick.address, pick.family);
          }),
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return done({ redirect: new URL(res.headers.location, url).href });
        }
        if (res.statusCode !== 200 && res.statusCode !== 206) {
          res.resume();
          return done({ error: new Error(`HTTP ${res.statusCode}`), fatal: res.statusCode < 500 });
        }
        const resumed = res.statusCode === 206;
        const total = resumed
          ? Number(String(res.headers['content-range']).split('/')[1])
          : Number(res.headers['content-length']);
        let got = resumed ? start : 0;
        let stalled = false;
        const samples = [];
        res.on('data', (d) => {
          got += d.length;
          onBytes(got, total);
        });
        if (watchdog) {
          timer = setInterval(() => {
            samples.push(got);
            const span = WINDOW / 1000;
            if (samples.length > span && got - samples[samples.length - 1 - span] < MIN_SPEED * span) {
              stalled = true;
              req.destroy();
            }
          }, 1000);
        }
        pipeline(res, fs.createWriteStream(file, { flags: resumed ? 'a' : 'w' }), (err) =>
          done({ total, stalled, error: stalled ? null : err }),
        );
      },
    );
    req.on('error', (error) => done({ error }));
    token.onCancellationRequested(() => req.destroy(new Error('Cancelled')));
  });
}

async function download(url, file, progress, token) {
  const avoid = new Set();
  let last = { at: Date.now(), bytes: 0 };
  let speed = 0;
  let reported = 0;
  let redirects = 0;
  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    const start = fs.existsSync(file) ? fs.statSync(file).size : 0;
    const r = await fetchOnce(url, file, {
      start,
      avoid,
      watchdog: attempt < MAX_TRIES,
      token,
      onBytes: (got, total) => {
        const now = Date.now();
        if (now - last.at >= 1000) {
          speed = (got - last.bytes) / ((now - last.at) / 1000);
          last = { at: now, bytes: got };
        }
        if (now - reported >= 500) {
          reported = now;
          progress(got, total, speed, attempt);
        }
      },
    });
    if (token.isCancellationRequested) throw new vscode.CancellationError();
    if (r.redirect) {
      if (++redirects > 5) throw new Error('Too many redirects.');
      url = r.redirect;
      attempt--;
      continue;
    }
    if (r.fatal) throw r.error;
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (!r.stalled && !r.error && r.total && size === r.total) return;
    if (r.ip && (r.stalled || r.error)) avoid.add(r.ip);
    last = { at: Date.now(), bytes: size };
  }
  throw new Error(`The download kept stalling after ${MAX_TRIES} connections.`);
}

function isZip(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, 4, 0);
    return head.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  } finally {
    fs.closeSync(fd);
  }
}

const MB = (n) => (n / 1048576).toFixed(1);

async function update(id, extensionsDir, progress, token) {
  const meta = installedMetadata(extensionsDir, id);
  const target = await latestVersion(id, !!(meta && meta.metadata && meta.metadata.preRelease));
  if (meta && meta.version === target.version) return { ...target, skipped: true };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsix-'));
  const file = path.join(dir, `${id}-${target.version}.vsix`);
  try {
    await download(
      target.url,
      file,
      (got, total, speed, attempt) =>
        progress(
          `${target.name} v${target.version}: ${MB(got)} / ${MB(total)} MB · ${MB(speed)} MB/s` +
            (attempt > 1 ? ` (connection ${attempt})` : ''),
        ),
      token,
    );
    if (!isZip(file)) throw new Error('The downloaded file is not a VSIX package.');
    progress(`Installing ${target.name} v${target.version}…`);
    await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file));
    return target;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function fastUpdate(ctx) {
  if (!/Visual Studio Code/.test(vscode.env.appName)) {
    return void vscode.window.showInformationMessage('Retrying extension downloads needs the VS Code Marketplace.');
  }
  const where = vscode.env.remoteName ? `the ${vscode.env.remoteName.toUpperCase()} extension server` : 'this VS Code';
  const log = installerLog(ctx.logUri);
  const pending = log ? pendingInstalls(log) : [];
  if (!pending.length) {
    return void vscode.window.showInformationMessage(`No extension download is in progress in ${where}.`);
  }
  const picks = await vscode.window.showQuickPick(
    pending.map((id) => ({ label: id, picked: true })),
    {
      canPickMany: true,
      title: 'Retry Stuck Extension Downloads',
      placeHolder: 'Downloads these again over a fresh connection, skipping CDN servers that stall',
    },
  );
  if (!picks || !picks.length) return;

  const extensionsDir = path.dirname(ctx.extensionPath);
  const updated = [];
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Extension update', cancellable: true },
    async (p, token) => {
      for (const { label: id } of picks) {
        if (token.isCancellationRequested) return;
        try {
          const r = await update(id, extensionsDir, (message) => p.report({ message }), token);
          if (r.skipped) vscode.window.showInformationMessage(`${r.name} is already at v${r.version}.`);
          else updated.push(`${r.name} v${r.version}`);
        } catch (e) {
          if (e instanceof vscode.CancellationError || token.isCancellationRequested) return;
          vscode.window.showErrorMessage(`Could not update ${id}: ${e.message}`);
        }
      }
    },
  );
  if (!updated.length) return;
  const restart = 'Restart Extensions';
  const pick = await vscode.window.showInformationMessage(
    `Installed ${updated.join(', ')}. Restart extensions to use the new version.`,
    restart,
  );
  if (pick === restart) vscode.commands.executeCommand('workbench.action.restartExtensionHost');
}

module.exports = { fastUpdate, pendingInstalls, latestVersion, download };
