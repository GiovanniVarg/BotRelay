import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { Kev, kevEndpoint } from '../server/kev.js';
import { accountUsageKey } from '../server/provider-usage.js';
import { chooseRoute, type RouteInput } from '../server/router.js';
import type { RoutingSnapshot } from '../server/routing-insights.js';
import { normalizeCodexAllowance } from '../shared/provider-allowance.js';
import type { ProviderState } from '../shared/types.js';
import type { TypeSafeDecisionRequest } from '../shared/typesafe.js';

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

const request: TypeSafeDecisionRequest = {
  state: { request: 'Review a document' },
  questions: { fit: { type: 'noul', instructions: 'Is any reviewer available?' } },
};

test('KEV sends a compact eligible catalog and preserves available numeric observations', async () => {
  const state = (id: 'openai' | 'claude', accountId: string): ProviderState => ({
    id, accountId, installed: true, authenticated: true, authMode: 'subscription',
    accountLabel: 'Fixture', plan: 'Fixture', billing: { mode: id === 'openai' ? 'included' : 'metered', confirmed: true, automaticRouting: true, allowanceNote: '' },
    models: [
      { id: 'small', name: 'Small model', description: 'Short simple answers and routine requests.', verified: false },
      { id: 'reasoner', name: 'Reasoning model', description: 'Complex programming, debugging and security-sensitive implementation.', verified: false },
      { id: 'disabled', name: 'Disabled model', verified: false },
    ],
    modelPreferences: { defaultModel: 'small', allowedModels: ['small', 'reasoner'] },
  });
  const states = [state('openai', '62018d42-6737-480a-9851-a05b44e0a874'), state('claude', 'da11132c-115b-4a91-a1e4-de14f644100e')];
  const accountKey = accountUsageKey(states[0]);
  assert.ok(accountKey);
  const observation: RoutingSnapshot['models'][number] = {
    provider: 'openai', model: 'small', taskKind: 'coding', accountKey,
    samples: 3, completed: 2, failed: 1, completionRate: 2 / 3, helpful: 1, unhelpful: 0,
    meanLatencyMs: 1012, inputTokens: 41, outputTokens: 0, usageReportedSamples: 0, inputReportedSamples: 2, outputReportedSamples: 0,
    firstObservedAt: '2026-11-01T00:00:00Z', lastObservedAt: '2026-11-02T00:00:00Z',
  };
  const input: RouteInput = {
    content: 'Implement a TypeScript approval feature.', mode: 'auto', model: '', states,
    settings: { maxRunSeconds: 30, maxModelCalls: 1, openaiDefaultModel: '' },
    signal: new AbortController().signal, remainingSeconds: () => 30,
    call: async () => { assert.fail('No hosted classifier'); },
  };
  const capture = async (classifier: 'kev' | 'typesafe', routing?: RoutingSnapshot) => {
    let payload: TypeSafeDecisionRequest | undefined;
    const route = await chooseRoute({
      ...input, routing, settings: { ...input.settings, routingClassifier: classifier },
      decide: async (_signal, decision) => {
        payload = decision;
        return { model: classifier, answers: { route: { type: 'choice', choice: '3', confidence: 1, probabilities: { '3': 1 } } }, usage: { inputTokens: 5, outputTokens: 0 } };
      },
    });
    assert.ok(payload);
    assert.equal(route.accountId, states[1].accountId);
    assert.equal(route.model, 'reasoner');
    return payload;
  };
  const emptyKev = await capture('kev');
  const emptyJev = await capture('typesafe');
  assert.ok(Buffer.byteLength(JSON.stringify(emptyKev)) < Buffer.byteLength(JSON.stringify(emptyJev)) / 2);
  assert.doesNotMatch(JSON.stringify(emptyKev), /"observations"|"reportedAllowance"|disabled/);
  assert.match(emptyKev.questions.route.instructions, /missing|unreported/i);
  assert.match(emptyKev.questions.route.instructions, /metered/i);
  const choice = emptyKev.questions.route;
  assert.equal(choice.type, 'choice');
  assert.deepEqual(Object.keys(choice.criteria), ['0', '1', '2', '3']);
  assert.equal(JSON.parse(choice.criteria['3']!).accountId, states[1].accountId);
  assert.equal(JSON.parse(choice.criteria['3']!).billing, 'metered');

  const routing: RoutingSnapshot = {
    models: [observation], availability: [], reportedAllowance: [], recent: [],
    usage: { runs: [], sessions: [], dispatches: [], remainingAllowance: null, resetAt: null, costNote: '' },
    allowanceSource: 'user-declared-or-unknown', price: null,
  };
  states[0].allowance = normalizeCodexAllowance({
    ordinaryUsageAllowed: true,
    rateLimitsByLimitId: { fixture: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 600 } } },
  }, accountKey);
  type DecisionEvidence = { observations: Record<string, unknown>; reportedAllowance: Record<string, unknown> };
  const withKev = (await capture('kev', routing)).state as DecisionEvidence;
  const withJev = (await capture('typesafe', routing)).state as DecisionEvidence;
  assert.deepEqual(withKev.observations, { '0': withJev.observations['0'] });
  assert.deepEqual(withJev.observations['1'], { status: 'unknown', samples: 0 });
  assert.deepEqual(withKev.reportedAllowance, { [states[0].accountId!]: withJev.reportedAllowance[states[0].accountId!] });
  assert.deepEqual(withJev.reportedAllowance[states[1].accountId!], { status: 'unknown' });
});

test('KEV only permits explicit loopback origins and rejects alternate address spellings', () => {
  assert.equal(kevEndpoint('http://127.0.0.1:8008'), 'http://127.0.0.1:8008');
  assert.equal(kevEndpoint('http://[::1]:8009/'), 'http://[::1]:8009');
  for (const endpoint of ['https://127.0.0.1:8009', 'http://localhost:8009', 'http://127.1:8009',
    'http://127.0.0.1:8009/p', 'http://127.0.0.1:8009/?a', 'http://127.0.0.1:8009/#x',
    'http://user:password@127.0.0.1:8009', 'http://192.168.1.1:8009', 'http://[::ffff:127.0.0.1]:8009',
    'http://127.0.0.1:99999', 'http://127.0.0.1:0', 'http://127.0.0.1:8009/./']) {
    assert.throws(() => kevEndpoint(endpoint), /loopback/i);
  }
});

test('KEV catalog tests only the configured alias, normalizes rounded choices, and refuses invalid decisions', async () => {
  let response: unknown;
  const received: unknown[] = [];
  const server = createServer(async (incoming, outgoing) => {
    assert.equal(incoming.headers.authorization, undefined);
    outgoing.setHeader('Content-Type', 'application/json');
    if (incoming.url === '/v1/models') {
      outgoing.end(JSON.stringify({ data: [{ id: 'other' }, { id: 'kev-latest', capabilities: ['decisions'] }] }));
      return;
    }
    assert.equal(incoming.url, '/v1/systemone');
    const chunks: Uint8Array[] = [];
    for await (const chunk of incoming) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    outgoing.end(JSON.stringify(response));
  });
  const origin = await listen(server);
  try {
    const kev = new Kev(() => ({ kevEndpoint: origin }));
    assert.deepEqual(await kev.test(), { endpoint: origin, model: 'kev-latest', available: true });
    const criteria = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ['option-' + i, 'candidate']));
    const probabilities = Object.fromEntries(Object.keys(criteria).map((key, index) => [key, index === 0 ? .013 : .01]));
    const choice = { type: 'choice', choice: 'option-0', confidence: .1, probabilities };
    const answers = { fit: { type: 'noul', noul: .9 }, route: choice };
    const valid = { model: 'kev-latest', answers, usage: { input_tokens: 80, output_tokens: 0 } };
    const typed: TypeSafeDecisionRequest = { ...request, questions: {
      ...request.questions, route: { type: 'choice', instructions: 'Pick a candidate', criteria },
    } };
    response = valid;
    const result = await kev.decide(new AbortController().signal, typed);
    assert.deepEqual(received, [{ model: 'kev-latest', ...typed }]);
    assert.deepEqual(result.answers.fit, { type: 'noul', noul: .9 });
    assert.equal(result.usage.outputTokens, 0);
    const route = result.answers.route;
    assert.equal(route?.type, 'choice');
    assert.ok(Math.abs(Object.values(route.probabilities).reduce((sum, value) => sum + value, 0) - 1) < 1e-10);
    await assert.rejects(kev.decide(new AbortController().signal, { ...typed, state: 'x'.repeat(65536) }), /too large/i);
    assert.equal(received.length, 1);
    for (const invalid of [
      { ...valid, truncated: true },
      { ...valid, model: 'other' },
      { ...valid, answers: { ...answers, route: { ...choice, choice: 'disabled' } } },
      { ...valid, answers: { ...answers, route: { ...choice, probabilities: { ...probabilities, 'option-0': .5 } } } },
    ]) {
      response = invalid;
      await assert.rejects(kev.decide(new AbortController().signal, typed));
    }
    assert.equal((await new Kev(() => ({ kevEndpoint: origin, kevModel: 'missing' })).test()).available, false);
  } finally {
    await close(server);
  }
});

test('KEV does not follow redirects and bounds slow and oversized responses', async () => {
  let requests = 0;
  const destination = createServer((_incoming, outgoing) => { requests++; outgoing.end(); });
  const destinationOrigin = await listen(destination);
  let mode = 'redirect';
  const sidecar = createServer((_incoming, outgoing) => {
    if (mode === 'redirect') {
      outgoing.writeHead(307, { Location: destinationOrigin + '/redirected' }).end();
    } else if (mode === 'large') {
      outgoing.end('x'.repeat(132000));
    } else {
      outgoing.writeHead(200).flushHeaders();
      outgoing.write('{');
    }
  });
  const origin = await listen(sidecar);
  try {
    const kev = new Kev(() => ({ kevEndpoint: origin }), { timeoutMs: 500 });
    await assert.rejects(kev.decide(new AbortController().signal, request));
    assert.equal(requests, 0);
    mode = 'large';
    await assert.rejects(kev.decide(new AbortController().signal, request), /too large/i);
    mode = 'slow';
    await assert.rejects(new Kev(() => ({ kevEndpoint: origin }), { timeoutMs: 60 }).decide(new AbortController().signal, request), /timed out|cancelled/i);
    const cancelled = new AbortController();
    const pending = kev.decide(cancelled.signal, request);
    cancelled.abort(new Error('operator cancelled'));
    await assert.rejects(pending, /operator cancelled/i);
  } finally {
    await Promise.all([close(sidecar), close(destination)]);
  }
});

test('KEV only starts managed readiness on explicit tests or decisions and bounds readiness by the request deadline', async () => {
  let started = 0;
  let readiness: AbortSignal | undefined;
  const kev = new Kev(() => ({}), { timeoutMs: 30, ensureReady: async (_config, signal) => {
    started++;
    readiness = signal;
    await new Promise<void>(() => {});
  } });
  assert.deepEqual(kev.config(), { endpoint: 'http://127.0.0.1:8009', model: 'kev-latest' });
  assert.equal(started, 0);
  // Keep the event loop alive even when the timeout signal is the only active operation.
  const keepAlive = setTimeout(() => {}, 150);
  try {
    assert.equal((await kev.test()).available, false);
    assert.equal(readiness?.aborted, true);
    await assert.rejects(kev.decide(new AbortController().signal, request), /timed out/i);
    assert.equal(started, 2);
  } finally {
    clearTimeout(keepAlive);
    kev.close();
  }
});
