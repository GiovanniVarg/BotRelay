import { Agent, request as httpRequest, type IncomingMessage } from 'node:http';
import { KEV_DEFAULT_ENDPOINT, KEV_DEFAULT_MODEL } from '../shared/types.js';
import type { TypeSafeAnswer, TypeSafeDecisionRequest, TypeSafeDecisionResult, TypeSafeQuestion } from '../shared/typesafe.js';
import { HttpError } from './security.js';

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 128 * 1024;
const MAX_IN_FLIGHT = 2;

export function kevEndpoint(value: unknown): string {
  const match = typeof value === 'string' && /^http:\/\/(127\.0\.0\.1|\[::1\]):(\d{1,5})\/?$/.exec(value);
  if (!match || match[0] !== value || Number(match[2]) < 1 || Number(match[2]) > 65535) {
    throw new HttpError(400, 'KEV endpoint must be an HTTP loopback origin on 127.0.0.1 or [::1] with an explicit port');
  }
  return 'http://' + match[1] + ':' + Number(match[2]);
}

export function kevModel(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(value) || /\s/.test(value)) {
    throw new HttpError(400, 'KEV model must be a model name between 1 and 120 characters');
  }
  return value;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidResponse();
  return value as Record<string, unknown>;
}

const invalidResponse = () => new HttpError(502, 'KEV returned an invalid decision');
function probability(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw invalidResponse();
  return value;
}

function answer(question: TypeSafeQuestion, value: unknown): TypeSafeAnswer {
  const body = object(value);
  if (question.type !== body.type) throw invalidResponse();
  if (question.type === 'noul') return { type: 'noul', noul: probability(body.noul) };
  if (question.type !== 'choice' || typeof body.choice !== 'string' || !Object.hasOwn(question.criteria, body.choice)) {
    throw invalidResponse();
  }
  const names = Object.keys(question.criteria);
  const raw = object(body.probabilities);
  if (Object.keys(raw).length !== names.length || names.some(name => !Object.hasOwn(raw, name))) throw invalidResponse();
  const entries = names.map(name => [name, probability(raw[name])] as const);
  const sum = entries.reduce((total, [, p]) => total + p, 0);
  // KEV's Python server rounds each probability to four decimal places.
  const roundingUnit = .0001;
  if (sum <= 0 || Math.abs(sum - 1) > names.length * roundingUnit / 2 + 1e-9) throw invalidResponse();
  const chosen = probability(raw[body.choice]);
  if (entries.some(([, p]) => p - chosen > roundingUnit + 1e-9)) throw invalidResponse();
  return {
    type: 'choice', choice: body.choice, confidence: probability(body.confidence),
    probabilities: Object.fromEntries(entries.map(([name, p]) => [name, p / sum])),
  };
}

function tokenCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000) throw invalidResponse();
  return value;
}

interface KevSettings { kevEndpoint?: string; kevModel?: string }
export interface KevConfig { endpoint: string; model: string }
export interface KevRuntime {
  ensureReady(config: KevConfig, signal: AbortSignal): Promise<void>;
  close(): void | Promise<void>;
}
interface KevOptions {
  timeoutMs?: number;
  ensureReady?: KevRuntime['ensureReady'];
}

export class Kev {
  private readonly shutdown = new AbortController();
  // Do not inherit the global HTTP agent or its environment proxy settings.
  private readonly agent = new Agent({ keepAlive: true, maxTotalSockets: MAX_IN_FLIGHT });
  private inFlight = 0;

  constructor(private readonly settings: () => KevSettings, private readonly options: KevOptions = {}) {}

  config(): KevConfig {
    const settings = this.settings();
    return { endpoint: kevEndpoint(settings.kevEndpoint ?? KEV_DEFAULT_ENDPOINT), model: kevModel(settings.kevModel ?? KEV_DEFAULT_MODEL) };
  }

  async test(signal?: AbortSignal) {
    const config = this.config();
    try {
      const value = object(await this.request(config, '/v1/models', signal));
      const matches = (entry: unknown, field: string) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
        const model = entry as Record<string, unknown>;
        return model[field] === config.model
          && (!Array.isArray(model.capabilities) || model.capabilities.includes('decisions'));
      };
      const available = Array.isArray(value.models) && value.models.some(entry => matches(entry, 'name'))
        || Array.isArray(value.data) && value.data.some(entry => matches(entry, 'id'));
      return { ...config, available };
    } catch (error) {
      if (signal?.aborted || this.shutdown.signal.aborted) throw error;
      return { ...config, available: false };
    }
  }

  async decide(signal: AbortSignal, request: TypeSafeDecisionRequest): Promise<TypeSafeDecisionResult> {
    const config = this.config();
    const questions = Object.entries(request.questions);
    if (!questions.length || questions.length > 20 || questions.some(([, question]) =>
      question.type !== 'noul' && (question.type !== 'choice' || Object.keys(question.criteria).length < 1 || Object.keys(question.criteria).length > 255))) {
      throw new HttpError(400, 'KEV requires bounded Choice or Noul questions');
    }
    const body = JSON.stringify({ model: config.model, state: request.state, questions: request.questions });
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) throw new HttpError(413, 'KEV decision input is too large');
    const result = object(await this.request(config, '/v1/systemone', signal, body));
    const current = this.config();
    if (current.endpoint !== config.endpoint || current.model !== config.model) throw new HttpError(409, 'KEV configuration changed during the decision');
    if (result.model !== config.model || result.truncated !== undefined && result.truncated !== false) throw invalidResponse();
    const raw = object(result.answers);
    if (Object.keys(raw).length !== questions.length || questions.some(([name]) => !Object.hasOwn(raw, name))) throw invalidResponse();
    const answers = Object.fromEntries(questions.map(([name, question]) => [name, answer(question, raw[name])]));
    const usage = object(result.usage);
    return { model: config.model, answers, usage: {
      inputTokens: tokenCount(usage.input_tokens), outputTokens: tokenCount(usage.output_tokens),
    } };
  }

  close() {
    this.shutdown.abort(new HttpError(503, 'Relay is closing'));
    this.agent.destroy();
  }

  private async ensureReady(config: KevConfig, signal: AbortSignal) {
    if (!this.options.ensureReady) return;
    let abort = () => {};
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      await Promise.race([this.options.ensureReady(config, signal), cancelled]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  private async request(config: KevConfig, path: '/v1/models' | '/v1/systemone', signal?: AbortSignal, body?: string): Promise<unknown> {
    if (this.inFlight >= MAX_IN_FLIGHT) throw new HttpError(429, 'KEV is busy');
    const deadline = AbortSignal.timeout(this.options.timeoutMs ?? 3000);
    const cancellation = AbortSignal.any([this.shutdown.signal, deadline, ...(signal ? [signal] : [])]);
    const url = new URL(config.endpoint + path);
    cancellation.throwIfAborted();
    this.inFlight++;
    try {
      await this.ensureReady(config, cancellation);
      cancellation.throwIfAborted();
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const outbound = httpRequest(url, {
          method: body === undefined ? 'GET' : 'POST',
          signal: cancellation,
          agent: this.agent,
          headers: body === undefined ? undefined : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        }, resolve);
        outbound.once('error', reject);
        outbound.end(body);
      });
      if (response.statusCode === undefined || response.statusCode < 200 || response.statusCode >= 300) {
        response.destroy();
        throw new HttpError(502, 'KEV rejected the request');
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.byteLength;
        if (size > MAX_RESPONSE_BYTES) throw new HttpError(502, 'KEV response is too large');
        chunks.push(chunk);
      }
      cancellation.throwIfAborted();
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    } catch (error) {
      signal?.throwIfAborted();
      this.shutdown.signal.throwIfAborted();
      if (deadline.aborted) throw new HttpError(504, 'KEV request timed out');
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, 'KEV could not be reached or returned unreadable data');
    } finally {
      this.inFlight--;
    }
  }
}
