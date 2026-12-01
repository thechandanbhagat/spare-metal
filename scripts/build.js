import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';

// @group Validation > Build : Check every shipped JavaScript module with the running Node executable
for (const directory of ['src', 'scripts', 'termux', 'sample-app/src']) {
  const files = await readdir(directory, { recursive: true });
  for (const file of files.filter(name => name.endsWith('.js'))) {
    const result = spawnSync(process.execPath, ['--check', directory + '/' + file], { stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}
await import('node:sqlite');
await import('express');
console.log('Controller and sample JavaScript checked. Express and SQLite loaded.');
