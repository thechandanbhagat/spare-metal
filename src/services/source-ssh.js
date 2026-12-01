// @group Configuration > Git : Restrict network Git operations to the registered GitHub deploy key and pinned host
export function isGitHubSource(repo) {
  return /^git@github\.com:[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+\.git$/.test(repo);
}

function shellArgument(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function remoteGitEnv(config) {
  if (!isGitHubSource(config.repo)) return {};
  // Git runs GIT_SSH_COMMAND through a shell. The -o value is also parsed by OpenSSH.
  const hosts = config.knownHostsPath.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%');
  const args = ['ssh', '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'IdentityAgent=none', '-o', 'StrictHostKeyChecking=yes', '-o', 'GlobalKnownHostsFile=/dev/null',
    '-o', 'UserKnownHostsFile="' + hosts + '"', '-i', config.sshKeyPath];
  return { GIT_SSH_COMMAND: args.map(shellArgument).join(' '), GIT_SSH_VARIANT: 'ssh',
    GIT_ALLOW_PROTOCOL: 'ssh', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
}
