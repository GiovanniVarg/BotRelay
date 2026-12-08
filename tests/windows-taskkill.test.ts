import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmWindowsTaskkillDrain } from '../server/providers/process.js';

const ownedRoot = 101;
const ownedChild = 102;
const deniedLeaf = 103;
const success = (pid: number, parent = 99) => `SUCCESS: The process with PID ${pid} (child process of PID ${parent}) has been terminated.`;
const denied = (pid: number, parent: number, reason = 'Access is denied.') =>
  `ERROR: The process with PID ${pid} (child process of PID ${parent}) could not be terminated.\r\nReason: ${reason}\r\n`;
const receipt = {
  code: 255, killed: false, signal: null,
  stdout: [success(ownedChild, ownedRoot), success(ownedRoot)].join('\r\n'),
  stderr: denied(deniedLeaf, ownedRoot),
};
const absent = () => { throw Object.assign(new Error('Missing process'), { code: 'ESRCH' }); };

test('a failed taskkill can confirm an exited tree after the root exit notification', async () => {
  const probed: number[] = [];
  assert.equal(await confirmWindowsTaskkillDrain(receipt, ownedRoot, () => true, pid => {
    probed.push(pid);
    absent();
  }, 0), true);
  assert.deepEqual(new Set(probed), new Set([ownedRoot, ownedChild, deniedLeaf]));
});

test('taskkill can report an absent tree before Node delivers the owned root exit', async () => {
  let exitChecks = 0;
  const probes: number[] = [];
  assert.equal(await confirmWindowsTaskkillDrain({
    ...receipt, stderr: denied(deniedLeaf, ownedChild, 'The operation attempted is not supported.'),
  }, ownedRoot, () => ++exitChecks > 1, pid => {
    probes.push(pid);
    absent();
  }, 500), true);
  assert.equal(exitChecks, 2);
  for (const pid of [ownedRoot, ownedChild, deniedLeaf]) assert.equal(probes.filter(observed => observed === pid).length, 2);
});

test('a live denied leaf is rejected without waiting for a later absence', async () => {
  for (const rootExited of [false, true]) {
    let leafChecks = 0;
    let exitChecks = 0;
    assert.equal(await confirmWindowsTaskkillDrain(receipt, ownedRoot, () => {
      exitChecks++;
      return rootExited;
    }, pid => {
      if (pid === deniedLeaf && ++leafChecks === 1) return;
      absent();
    }, 500), false);
    assert.equal(leafChecks, 1);
    assert.equal(exitChecks, 0);
  }
});

test('process absence is rechecked while waiting for the owned root exit notification', async () => {
  let leafChecks = 0;
  let exitChecks = 0;
  assert.equal(await confirmWindowsTaskkillDrain(receipt, ownedRoot, () => ++exitChecks > 1, pid => {
    if (pid === deniedLeaf && ++leafChecks === 2) return;
    absent();
  }, 500), false);
  assert.equal(leafChecks, 2);
  assert.equal(exitChecks, 1);
});

test('an exited root never makes a live or protected tree member safe to ignore', async () => {
  for (const code of [null, 'EPERM', 'EACCES', 'UNKNOWN']) {
    assert.equal(await confirmWindowsTaskkillDrain(receipt, ownedRoot, () => true, pid => {
      if (pid !== deniedLeaf) absent();
      if (code) throw Object.assign(new Error('Unconfirmed process state'), { code });
    }, 0), false, code ?? 'live process');
  }
  assert.equal(await confirmWindowsTaskkillDrain(receipt, ownedRoot, () => false, absent, 0), false);
});

test('failed taskkill recovery requires a complete, connected receipt from a normally exited command', async () => {
  const badReceipts = [
    { code: 'ENOENT' },
    { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' },
    { killed: true },
    { signal: 'SIGTERM' as const },
    { stdout: success(ownedChild, ownedRoot) },
    { stdout: receipt.stdout + '\r\nAn unexpected diagnostic' },
    { stdout: receipt.stdout + '\r\n' + success(401, 402) },
    { stdout: receipt.stdout + '\r\n' + success(ownedChild, ownedRoot) },
    { stdout: receipt.stdout + '\r\n' + success(401, 402) + '\r\n' + success(402, 401) },
    { stdout: receipt.stdout + '\r\n' + success(401, deniedLeaf) },
    { stderr: denied(deniedLeaf, 401) },
    { stderr: denied(deniedLeaf, ownedRoot, 'Unrecognized failure.') },
    { stderr: denied(deniedLeaf, ownedRoot).split('\r\n')[0] },
    { stderr: denied(ownedChild, ownedRoot) },
    { stderr: '' },
  ];
  let probes = 0;
  for (const override of badReceipts) assert.equal(await confirmWindowsTaskkillDrain(
    { ...receipt, ...override }, ownedRoot, () => true, () => { probes++; absent(); }, 0,
  ), false, JSON.stringify(override));
  assert.equal(await confirmWindowsTaskkillDrain(receipt, 401, () => true, absent, 0), false);
  assert.equal(probes, 0);
});
