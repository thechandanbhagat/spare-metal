import { spawn } from 'node:child_process';

// @group BusinessLogic > Preparation : Reap this build group if its controller exits before the job finishes
const [timeout, file, ...args] = process.argv.slice(2);
function cancel() { process.kill(-process.pid, 'SIGKILL'); }

if (!process.connected) cancel();
process.once('disconnect', cancel);
setTimeout(cancel, Number(timeout)).unref();
const child = spawn(file, args, { stdio: 'inherit' });
child.once('error', error => {
  process.stderr.write(`Could not start ${file} (${error.code})\n`);
  process.exit(1);
});
child.once('exit', code => process.exit(code ?? 1));
