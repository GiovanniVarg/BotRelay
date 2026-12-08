import assert from 'node:assert/strict';
import { type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { link, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { KEV_DEFAULT_ENDPOINT, KEV_DEFAULT_MODEL } from '../shared/types.js';
import { Kev } from '../server/kev.js';
import { ManagedKevRuntime } from '../server/kev-runtime.js';

const config = { endpoint: KEV_DEFAULT_ENDPOINT, model: KEV_DEFAULT_MODEL };
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const refused = () => { throw Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' }); };
const response = (data: unknown, statusCode = 200) =>
  Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), { statusCode }) as unknown as IncomingMessage;
const ready = () => response({ data: [{ id: KEV_DEFAULT_MODEL }] });

class RuntimeFixture extends EventEmitter {
  pid = 1234;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdout = new PassThrough();
  stderr = new PassThrough();
  stops: NodeJS.Signals[] = [];
  ignoreStop = false;

  kill(signal: NodeJS.Signals) {
    this.stops.push(signal);
    if (!this.ignoreStop) {
      this.signalCode = signal;
      this.emit('close', null, signal);
    }
    return !this.ignoreStop;
  }

  announce() {
    this.stderr.write('srv server_on_listening: listen');
    this.stderr.write('ing on http://127.0.0.1:8009\r\n');
  }
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'relay-managed-kev-')));
  const dataDir = join(root, 'data');
  const install = join(root, 'install');
  const runtime = join(dataDir, 'kev', 'runtime', 'b12977');
  const model = join(dataDir, 'kev', 'models', 'Kev-0.8B-Q8_0.gguf');
  const scripts = join(install, 'scripts');
  await Promise.all([runtime, join(dataDir, 'kev', 'models'), scripts].map(path => mkdir(path, { recursive: true })));
  const files = { 'llama-server.exe': 'fixture-exe', 'llama-server-impl.dll': 'fixture-dll' };
  for (const [name, content] of Object.entries(files)) await writeFile(join(runtime, name), content);
  const modelContent = 'fixture-model';
  await writeFile(model, modelContent);
  const manifest = JSON.stringify({
    version: 1, runtimeRelease: 'b12977', modelFile: 'Kev-0.8B-Q8_0.gguf',
    modelSize: modelContent.length, modelSha256: sha256(modelContent),
    files: Object.entries(files).map(([name, content]) => ({ name, size: content.length, sha256: sha256(content) })),
  });
  await writeFile(join(scripts, 'kev-runtime-release.json'), manifest);
  const settings = {
    platform: 'win32' as const, arch: 'x64', manifestSha256: sha256(manifest),
    timings: { startup: 2_000, probe: 150, poll: 5, stop: 20, retry: 500 },
  };
  return { root, dataDir, install, runtime, model, settings, clean: () => rm(root, { recursive: true, force: true }) };
}

test('custom endpoint and model configurations never cause runtime probes or launches', async () => {
  const manager = new ManagedKevRuntime('unread-data', 'unread-install', {
    readModels: async () => assert.fail('unexpected probe'),
    launch: () => assert.fail('unexpected launch'),
  });
  try {
    const signal = new AbortController().signal;
    await manager.ensureReady({ ...config, endpoint: 'http://[::1]:8123' }, signal);
    await manager.ensureReady({ ...config, model: 'other-model' }, signal);
  } finally {
    await manager.close();
  }
});

test('the managed default never adopts a healthy unowned listener or sends it a private decision', async () => {
  let modelListProbes = 0;
  const manager = new ManagedKevRuntime('unread-data', 'unread-install', {
    platform: 'win32', arch: 'x64', readModels: async () => { modelListProbes++; return ready(); },
    launch: () => assert.fail('unexpected launch'),
  });
  const classifier = new Kev(() => ({}), { ensureReady: (config, signal) => manager.ensureReady(config, signal) });
  try {
    await assert.rejects(classifier.decide(new AbortController().signal, {
      state: { secret: 'synthetic private input' },
      questions: { route: { type: 'choice', instructions: 'Choose an option', criteria: { '0': 'Only option' } } },
    }), /listener Relay does not own/);
    assert.equal(modelListProbes, 1);
  } finally {
    classifier.close();
    await manager.close();
  }
});

test('an occupied port with the wrong model or a redirect never starts a process', async () => {
  for (const invalid of [() => response({ data: [{ id: 'different' }] }), () => response({}, 302)]) {
    const manager = new ManagedKevRuntime('unread-data', 'unread-install', {
      platform: 'win32', arch: 'x64', readModels: async () => invalid(),
      launch: () => assert.fail('unexpected launch'),
    });
    try {
      await assert.rejects(manager.ensureReady(config, new AbortController().signal), /occupied/);
    } finally {
      await manager.close();
    }
  }
});

test('parallel readiness requests share a fixed, credential-free owned child and settle independently', async () => {
  const f = await fixture();
  let launched = 0;
  let child: RuntimeFixture | undefined;
  let notifyLaunch!: () => void;
  const started = new Promise<void>(resolve => { notifyLaunch = resolve; });
  const manager = new ManagedKevRuntime(f.dataDir, f.install, {
    ...f.settings,
    readModels: async () => child ? ready() : refused(),
    launch: (file, args, cwd, env) => {
      assert.equal(file, join(f.runtime, 'llama-server.exe'));
      assert.equal(cwd, f.runtime);
      assert.deepEqual(args, ['--model', f.model, '--host', '127.0.0.1', '--port', '8009', '--alias', KEV_DEFAULT_MODEL,
        '-ngl', '0', '-c', '8192', '-np', '1', '--no-webui', '--no-slots', '--no-agent', '--cors-origins', 'localhost']);
      assert.ok(!Object.keys(env).some(key => /token|api.?key|proxy|NODE_OPTIONS/i.test(key)));
      assert.ok(env.Path?.startsWith(f.runtime + ';'));
      launched++;
      child = new RuntimeFixture();
      notifyLaunch();
      return child as unknown as ChildProcess;
    },
  });
  try {
    const first = new AbortController();
    const early = manager.ensureReady(config, first.signal);
    const following = manager.ensureReady(config, new AbortController().signal);
    void following.catch(() => {});
    await Promise.race([started, early.then(() => assert.fail('Readiness completed without a launch'))]);
    first.abort(new Error('Caller cancelled'));
    await assert.rejects(early, /Caller cancelled/);
    assert.equal(launched, 1);
    child!.announce();
    await following;
    await manager.ensureReady(config, new AbortController().signal);
    assert.equal(launched, 1);
    assert.deepEqual(child!.stops, []);
    await manager.close();
    await manager.close();
    assert.deepEqual(child!.stops, ['SIGTERM']);
  } finally {
    await manager.close();
    await f.clean();
  }
});

test('tampered DLL, extra runtime path and a linked model all fail before execution', async () => {
  for (const mutate of [
    async (f: Awaited<ReturnType<typeof fixture>>) => writeFile(join(f.runtime, 'llama-server-impl.dll'), 'fixture-bad'),
    async (f: Awaited<ReturnType<typeof fixture>>) => writeFile(join(f.runtime, 'extra.dll'), 'extra'),
    async (f: Awaited<ReturnType<typeof fixture>>) => link(f.model, join(f.root, 'second-name.gguf')),
  ]) {
    const f = await fixture();
    const manager = new ManagedKevRuntime(f.dataDir, f.install, {
      ...f.settings, readModels: async () => refused(), launch: () => assert.fail('unverified execution'),
    });
    try {
      await mutate(f);
      await assert.rejects(manager.ensureReady(config, new AbortController().signal), /pin|unexpected|linked/);
    } finally {
      await manager.close();
      await f.clean();
    }
  }
});

test('installed file metadata changes invalidate cached verification while the same child is running', async () => {
  const f = await fixture();
  let child: RuntimeFixture | undefined;
  const manager = new ManagedKevRuntime(f.dataDir, f.install, {
    ...f.settings, readModels: async () => child ? ready() : refused(),
    launch: () => {
      child = new RuntimeFixture();
      queueMicrotask(() => child!.announce());
      return child as unknown as ChildProcess;
    },
  });
  try {
    await manager.ensureReady(config, new AbortController().signal);
    await writeFile(f.model, 'fixture-wrong');
    await assert.rejects(manager.ensureReady(config, new AbortController().signal), /release pin/);
    assert.deepEqual(child!.stops, []);
  } finally {
    await manager.close();
    await f.clean();
  }
});

test('an unconfirmed shutdown retains ownership and close can retry without launching again', async () => {
  const f = await fixture();
  let child: RuntimeFixture | undefined;
  let starts = 0;
  const keepAlive = setInterval(() => {}, 1_000);
  const manager = new ManagedKevRuntime(f.dataDir, f.install, {
    ...f.settings, readModels: async () => child ? ready() : refused(),
    launch: () => {
      starts++;
      child = new RuntimeFixture();
      child.ignoreStop = true;
      queueMicrotask(() => child!.announce());
      return child as unknown as ChildProcess;
    },
  });
  try {
    await manager.ensureReady(config, new AbortController().signal);
    await assert.rejects(manager.close(), /shutdown could not be confirmed/);
    await assert.rejects(manager.ensureReady(config, new AbortController().signal), /closing/);
    child!.ignoreStop = false;
    await manager.close();
    assert.deepEqual(child!.stops, ['SIGTERM', 'SIGKILL', 'SIGTERM']);
    assert.equal(starts, 1);
  } finally {
    if (child) child.ignoreStop = false;
    await manager.close();
    clearInterval(keepAlive);
    await f.clean();
  }
});

test('model metadata without the owned listener announcement cannot make a startup ready', async () => {
  const f = await fixture();
  let child: RuntimeFixture | undefined;
  let started!: () => void;
  const launched = new Promise<void>(resolve => { started = resolve; });
  const manager = new ManagedKevRuntime(f.dataDir, f.install, {
    ...f.settings, readModels: async () => child ? ready() : refused(),
    launch: () => {
      child = new RuntimeFixture();
      started();
      return child as unknown as ChildProcess;
    },
  });
  try {
    const turn = manager.ensureReady(config, new AbortController().signal);
    let finished = false;
    void turn.then(() => { finished = true; }, () => {});
    await Promise.race([launched, turn.then(() => assert.fail('Readiness completed without a launch'))]);
    await pause(30);
    assert.equal(finished, false);
    child!.announce();
    await turn;
  } finally {
    await manager.close();
    await f.clean();
  }
});
