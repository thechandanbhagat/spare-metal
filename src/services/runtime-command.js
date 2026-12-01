import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const JOB = fileURLToPath(new URL('./runtime-job.js', import.meta.url));

// @group Configuration : Build a minimal environment for trusted child processes
export function childEnvironment() {
  const environment = {};
  const keys = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'PREFIX', 'LD_LIBRARY_PATH', 'SSL_CERT_FILE'];
  if (process.env.PREFIX) {
    // Termux uses its preload library to resolve Linux shebangs in npm executables.
    keys.push('LD_PRELOAD', 'ANDROID_ROOT', 'ANDROID_DATA', 'ANDROID_ART_ROOT', 'ANDROID_I18N_ROOT', 'ANDROID_TZDATA_ROOT');
  }
  for (const key of keys) {
    if (process.env[key]) environment[key] = process.env[key];
  }
  return environment;
}

// @group ErrorHandling : Keep command failures concise and remove common credential formats
export function redactDiagnostic(value) {
  return value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[a-z][\w+.-]*:\/\/[^\s/@]+@/gi, '[redacted]@')
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[redacted]')
    .replace(/((?:token|password|authorization|credential|secret)[\w.-]*\s*[=:]\s*)[^\s&]+/gi, '$1[redacted]')
    .replace(/\b(?:gh[pousr]_|github_pat_|npm_)[A-Za-z0-9_]+/g, '[redacted]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim().slice(-600);
}

// @group Utilities > Commands : Bound execution time, retained output and the entire job process group
export function command(file, args, { cwd, timeout, label = file, trackOwner = false, commandEnv }) {
  return new Promise((resolve, reject) => {
    const executable = trackOwner ? process.execPath : file;
    const parameters = trackOwner ? [JOB, String(timeout), file, ...args] : args;
    const child = spawn(executable, parameters, {
      cwd, detached: true, stdio: trackOwner ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
      env: { ...childEnvironment(), GIT_TERMINAL_PROMPT: '0', ...commandEnv },
    });
    let stdout = '';
    let stderr = '';
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') reject(error); }
      }
    }, timeout);
    child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-8192); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
    child.once('error', error => {
      clearTimeout(timer);
      reject(new Error(`${label} could not start (${error.code})`));
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (expired) return reject(new Error(`${label} timed out after ${timeout} ms`));
      if (code === 0) return resolve(stdout.trim());
      const detail = redactDiagnostic(stderr || stdout);
      const failure = new Error(`${label} failed (${signal || code})${detail ? ': ' + detail : ''}`);
      failure.exitCode = code;
      reject(failure);
    });
  });
}
