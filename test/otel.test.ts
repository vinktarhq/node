import { context, SpanKind, trace, TraceFlags, type Span } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor, type LogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AlwaysOffSampler, InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace-node';
import { Agent, createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Vinktar } from '../src/client.js';
import { edgePlatform } from '../src/edge.js';
import { vinktarRequest } from '../src/frameworks/express.js';
import * as sdk from '../src/index.js';
import { vinktarLogRecordProcessor, vinktarSpanProcessor } from '../src/otel.js';
import { makeHarness, tick, type Harness } from './harness.js';

const API = Symbol.for('opentelemetry.js.api.1');
const registry = globalThis as unknown as Record<symbol, unknown>;
const closers: Array<() => unknown> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

function make(options: Record<string, unknown> = {}): { client: Vinktar; harness: Harness } {
  const harness = makeHarness();
  const client = new Vinktar(
    { writeKey: 'vnk_sk_otel', fetch: harness.fetch, logger: () => {}, autoFlush: false, handleSignals: false, breadcrumbs: false, dedupe: false, flushIntervalMs: 60_000, ...options },
    sdk.nodePlatform,
  );
  closers.push(() => client.close());

  return { client, harness };
}

/** The real SDK with this processor in front, as an application would set it up. */
function tracing(processor: SpanProcessor, off = false): { exporter: InMemorySpanExporter; span(name: string): ReadableSpan } {
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({ spanProcessors: [processor, new SimpleSpanProcessor(exporter)], ...(off ? { sampler: new AlwaysOffSampler() } : {}) });
  provider.register();
  closers.push(async () => {
    await provider.shutdown();
    trace.disable();
    context.disable();
  });

  return { exporter, span: (name) => exporter.getFinishedSpans().find((span) => span.name === name)! };
}

function logging(processor: LogRecordProcessor): { exporter: InMemoryLogRecordExporter; emit(body: string): void } {
  const exporter = new InMemoryLogRecordExporter();
  const provider = new LoggerProvider({ processors: [processor, new SimpleLogRecordProcessor({ exporter })] });
  closers.push(() => provider.shutdown());

  return { exporter, emit: (body) => provider.getLogger('test').emit({ body }) };
}

const tracer = { startActiveSpan: <T>(name: string, kind: SpanKind, work: (span: Span) => T): T => trace.getTracer('test').startActiveSpan(name, { kind }, work) };

/** A server under a SERVER span per request, the way the HTTP instrumentation does it: started before the handler, ended from the socket. */
async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<(path: string) => Promise<void>> {
  const server = createServer((req, res) => {
    const span = trace.getTracer('http').startSpan(req.url!, { kind: SpanKind.SERVER, root: true });
    res.on('close', () => span.end());
    context.with(trace.setSpan(context.active(), span), () => handler(req, res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  closers.push(() => {
    agent.destroy();
    server.close();
  });

  return (path) =>
    new Promise((resolve, reject) => {
      const req = httpRequest({ port: (server.address() as AddressInfo).port, host: '127.0.0.1', path, method: 'POST', agent }, (res) => {
        res.resume();
        res.on('end', () => setTimeout(resolve, 10));
      });
      req.on('error', reject);
      req.end('body');
    });
}

const identity = (item: { attributes: object }): Record<string, unknown> =>
  Object.fromEntries(Object.entries(item.attributes).filter(([key]) => key.startsWith('vinktar.')));

describe('the span processor, with the real SDK', () => {
  it('stamps the user, device and session of the scope the span is in', () => {
    const { client } = make();
    const { span } = tracing(vinktarSpanProcessor(client));
    client.withScope((scope) => {
      scope.setUser('user_1');
      scope.deviceId = 'device-1';
      scope.sessionId = 'session-1';
      tracer.startActiveSpan('work', SpanKind.INTERNAL, (s) => s.end());
    });
    expect(identity(span('work'))).toEqual({ 'vinktar.user_id': 'user_1', 'vinktar.device_id': 'device-1', 'vinktar.session_id': 'session-1' });
  });

  it('puts a user set after the server span started on that span and on those that were open', async () => {
    const { client } = make();
    const { span } = tracing(vinktarSpanProcessor(client));
    const middleware = vinktarRequest({ client });
    const get = await serve((req, res) =>
      tracer.startActiveSpan('outer', SpanKind.INTERNAL, (outer) =>
        middleware(req as never, res, () => {
          tracer.startActiveSpan('authenticate', SpanKind.INTERNAL, (auth) => {
            setTimeout(() => {
              client.identify('user_late', { plan: 'pro' });
              auth.end();
              tracer.startActiveSpan('query', SpanKind.CLIENT, (query) => query.end());
              outer.end();
              res.end();
            }, 5);
          });
        }),
      ),
    );
    await get('/orders');
    for (const name of ['/orders', 'outer', 'authenticate', 'query']) {
      expect(identity(span(name)), name).toEqual({ 'vinktar.user_id': 'user_late' });
    }
  });

  it('never carries one request into the next on a kept-alive connection', async () => {
    const { client } = make();
    const { exporter } = tracing(vinktarSpanProcessor(client));
    const logs = logging(vinktarLogRecordProcessor(client));
    const get = await serve((req, res) => {
      logs.emit(`incoming ${req.url}`);
      tracer.startActiveSpan(`before ${req.url}`, SpanKind.INTERNAL, (span) => span.end());
      if (req.url !== '/public') {
        client.enterScope();
        if (req.url !== '/guest') client.scope().setUser(`user_${req.url!.slice(1)}`);
      }
      req.resume();
      req.on('end', () => res.end());
    });
    for (const path of ['/a', '/b', '/guest', '/a', '/public']) await get(path);
    const seen = exporter.getFinishedSpans().map((span) => [span.name, span.attributes['vinktar.user_id']]);
    expect(seen.filter(([name]) => name!.toString().startsWith('/'))).toEqual([['/a', 'user_a'], ['/b', 'user_b'], ['/guest', undefined], ['/a', 'user_a'], ['/public', undefined]]);
    expect(seen.filter(([name, user]) => name!.toString().startsWith('before') && user !== undefined)).toEqual([]);
    expect(logs.exporter.getFinishedLogRecords().map(identity)).toEqual([{}, {}, {}, {}, {}]);
  });

  it('does not trust the scope a server span starts in', () => {
    const { client } = make();
    const { span } = tracing(vinktarSpanProcessor(client));
    let stale: ReturnType<Vinktar['scope']> | undefined;
    tracer.startActiveSpan('first', SpanKind.SERVER, (first) => {
      client.isolate((scope) => {
        scope.setUser('user_1');
        stale = scope;
      });
      first.end();
    });
    client.within(stale!, () =>
      tracer.startActiveSpan('second', SpanKind.SERVER, (second) => {
        tracer.startActiveSpan('child', SpanKind.INTERNAL, (child) => child.end());
        second.end();
      }),
    );
    expect([identity(span('first')), identity(span('second')), identity(span('child'))]).toEqual([{ 'vinktar.user_id': 'user_1' }, {}, {}]);
  });

  it('keeps concurrent requests apart', async () => {
    const { client } = make();
    const { exporter } = tracing(vinktarSpanProcessor(client));
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        tracer.startActiveSpan(`request ${i}`, SpanKind.SERVER, async (span) => {
          await client.isolate(async (scope) => {
            await tick(i % 5);
            scope.setUser(`user_${i}`);
            await tick(i % 3);
            tracer.startActiveSpan(`child ${i}`, SpanKind.INTERNAL, (child) => child.end());
          });
          span.end();
        }),
      ),
    );
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(100);
    for (const span of spans) expect(span.attributes['vinktar.user_id']).toBe(`user_${span.name.split(' ')[1]}`);
  });

  it('keeps what withScope sets inside out of the request span', () => {
    const { client } = make();
    const { span } = tracing(vinktarSpanProcessor(client));
    tracer.startActiveSpan('request', SpanKind.SERVER, (request) => {
      client.isolate((scope) => {
        scope.setUser('sender');
        for (const recipient of ['r1', 'r2']) {
          client.withScope((inner) => {
            inner.setUser(recipient);
            tracer.startActiveSpan(recipient, SpanKind.INTERNAL, (s) => s.end());
          });
        }
      });
      request.end();
    });
    expect(span('request').attributes['vinktar.user_id']).toBe('sender');
    expect(span('r1').attributes['vinktar.user_id']).toBe('r1');
    expect(span('r2').attributes['vinktar.user_id']).toBe('r2');
  });

  it('gives a batch span to none of the jobs run under it', () => {
    const { client } = make();
    const { span } = tracing(vinktarSpanProcessor(client));
    tracer.startActiveSpan('batch', SpanKind.CONSUMER, (batch) => {
      for (const user of ['user_1', 'user_2', 'user_3']) {
        client.isolate((scope) => {
          scope.setUser(user);
          tracer.startActiveSpan(`job ${user}`, SpanKind.INTERNAL, (s) => s.end());
        });
      }
      batch.end();
    });
    expect(identity(span('batch'))).toEqual({});
    expect(span('job user_2').attributes['vinktar.user_id']).toBe('user_2');
  });

  it('follows the inner of two nested request scopes', () => {
    const { client } = make();
    const { span } = tracing(vinktarSpanProcessor(client));
    tracer.startActiveSpan('request', SpanKind.SERVER, (request) => {
      client.isolate(() => client.isolate((inner) => inner.setUser('user_inner')));
      request.end();
    });
    expect(span('request').attributes['vinktar.user_id']).toBe('user_inner');
  });

  it('leaves what the application set itself', () => {
    const { client } = make();
    const { span } = tracing(vinktarSpanProcessor(client));
    client.withScope((scope) => {
      scope.setUser('from_scope');
      trace.getTracer('t').startSpan('explicit', { attributes: { 'vinktar.user_id': 'from_app' } }).end();
    });
    expect(span('explicit').attributes['vinktar.user_id']).toBe('from_app');
  });

  it('reaches the request span on an SDK without onEnding', () => {
    const { client } = make();
    const { onStart, onEnd, forceFlush, shutdown } = vinktarSpanProcessor(client);
    const { span } = tracing({ onStart, onEnd, forceFlush, shutdown });
    tracer.startActiveSpan('request', SpanKind.SERVER, (request) => {
      client.isolate((scope) => scope.setUser('user_late'));
      request.end();
    });
    expect(span('request').attributes['vinktar.user_id']).toBe('user_late');
  });

  it('keeps no scope alive once the request is over, though the span waits to be exported', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const { client } = make();
    const { exporter } = tracing(vinktarSpanProcessor(client));
    const refs: Array<WeakRef<object>> = [];
    for (let i = 0; i < 200; i += 1) {
      tracer.startActiveSpan('request', SpanKind.SERVER, (request) => {
        client.isolate((scope) => {
          scope.setUser(`user_${i}`);
          refs.push(new WeakRef(scope));
          tracer.startActiveSpan('child', SpanKind.INTERNAL, (child) => child.end());
        });
        request.end();
      });
    }
    await tick(10);
    gc();
    await tick(10);
    gc();
    expect(exporter.getFinishedSpans()).toHaveLength(400);
    expect(refs.filter((ref) => ref.deref() !== undefined).length).toBeLessThan(5);
  });

  it('changes no sampling decision and sends nothing', async () => {
    const { client, harness } = make();
    const { exporter } = tracing(vinktarSpanProcessor(client), true);
    client.withScope((scope) => {
      scope.setUser('user_1');
      tracer.startActiveSpan('dropped', SpanKind.INTERNAL, (span) => {
        expect(span.isRecording()).toBe(false);
        span.end();
      });
    });
    const processor = vinktarSpanProcessor(client);
    await Promise.all([processor.forceFlush(), processor.shutdown()]);
    expect(exporter.getFinishedSpans()).toEqual([]);
    await client.flush();
    expect(harness.requests).toEqual([]);
  });
});

describe('the log record processor, with the real SDK', () => {
  it('stamps the scope a record is emitted in, with and without a span', () => {
    const { client } = make();
    tracing(vinktarSpanProcessor(client));
    const { exporter, emit } = logging(vinktarLogRecordProcessor(client));
    client.withScope((scope) => {
      scope.setUser('user_1');
      scope.deviceId = 'device-1';
      emit('no span');
      tracer.startActiveSpan('work', SpanKind.INTERNAL, (span) => {
        emit('in a span');
        span.end();
      });
    });
    emit('outside');
    const stamped = { 'vinktar.user_id': 'user_1', 'vinktar.device_id': 'device-1' };
    expect(exporter.getFinishedLogRecords().map(identity)).toEqual([stamped, stamped, {}]);
  });

  it("stamps the request's user on a record emitted after its scope was left", () => {
    const { client } = make();
    tracing(vinktarSpanProcessor(client));
    const { exporter, emit } = logging(vinktarLogRecordProcessor(client));
    tracer.startActiveSpan('request', SpanKind.SERVER, (request) => {
      client.isolate((scope) => scope.setUser('user_1'));
      emit('request completed');
      request.end();
    });
    expect(identity(exporter.getFinishedLogRecords()[0]!)).toEqual({ 'vinktar.user_id': 'user_1' });
  });

  it('does not carry an unsampled request into the next', () => {
    const { client } = make();
    tracing(vinktarSpanProcessor(client), true);
    const { exporter, emit } = logging(vinktarLogRecordProcessor(client));
    let stale: ReturnType<Vinktar['scope']> | undefined;
    tracer.startActiveSpan('first', SpanKind.SERVER, () =>
      client.isolate((scope) => {
        scope.setUser('user_1');
        stale = scope;
        emit('first');
      }),
    );
    tracer.startActiveSpan('second', SpanKind.SERVER, () => client.within(stale!, () => emit('second')));
    expect(exporter.getFinishedLogRecords().map(identity)).toEqual([{ 'vinktar.user_id': 'user_1' }, {}]);
  });

  it('does not decide whether a logger is enabled', () => {
    const { client } = make();
    const provider = new LoggerProvider({
      processors: [
        vinktarLogRecordProcessor(client),
        { onEmit: () => {}, enabled: () => false, forceFlush: () => Promise.resolve(), shutdown: () => Promise.resolve() },
      ],
    });
    expect(provider.getLogger('test').enabled()).toBe(false);
  });
});

describe('finding the client', () => {
  it('uses the one init() makes, whenever that is, and does nothing before it or after close()', async () => {
    const harness = makeHarness();
    const { exporter } = tracing(vinktarSpanProcessor());
    const run = (): void => tracer.startActiveSpan('work', SpanKind.INTERNAL, (span) => span.end());
    run();
    sdk.init({ writeKey: 'vnk_sk_otel', fetch: harness.fetch, logger: () => {}, autoFlush: false, handleSignals: false, breadcrumbs: false });
    sdk.withScope((scope) => {
      scope.setUser('user_1');
      run();
    });
    await sdk.close();
    run();
    expect(exporter.getFinishedSpans().map((span) => span.attributes['vinktar.user_id'])).toEqual([undefined, 'user_1', undefined]);
  });

  it('works with the edge client', () => {
    const client = new Vinktar({ writeKey: 'vnk_sk_otel', logger: () => {}, breadcrumbs: false }, edgePlatform);
    closers.push(() => client.close());
    const { span } = tracing(vinktarSpanProcessor(client));
    client.withScope((scope) => {
      scope.setUser('edge_user');
      tracer.startActiveSpan('work', SpanKind.INTERNAL, (s) => s.end());
    });
    expect(span('work').attributes['vinktar.user_id']).toBe('edge_user');
  });

  it('adds nothing for a client that is switched off', () => {
    const { client } = make({ enabled: false });
    const { span } = tracing(vinktarSpanProcessor(client));
    client.withScope((scope) => {
      scope.setUser('user_1');
      tracer.startActiveSpan('work', SpanKind.INTERNAL, (s) => s.end());
    });
    expect(identity(span('work'))).toEqual({});
  });
});

describe('trace_id and span_id on errors', () => {
  it('names the active span, and nothing when there is none', async () => {
    const { client, harness } = make();
    tracing(vinktarSpanProcessor(client));
    const ids = tracer.startActiveSpan('work', SpanKind.INTERNAL, (span) => {
      client.captureException(new Error('in a span'));
      span.end();

      return span.spanContext();
    });
    client.captureMessage('outside');
    await client.flush();
    const [inside, outside] = harness.errors() as [Record<string, unknown>, Record<string, unknown>];
    expect([inside['trace_id'], inside['span_id']]).toEqual([ids.traceId, ids.spanId]);
    expect('trace_id' in outside || 'span_id' in outside).toBe(false);
  });

  it('needs no processor, and lowercases what it finds', async () => {
    const { client, harness } = make();
    const span = trace.wrapSpanContext({ traceId: 'ABCDEF0123456789ABCDEF0123456789', spanId: 'ABCDEF0123456789', traceFlags: TraceFlags.NONE });
    registry[API] = { version: '1.9.0', context: { active: () => ({ getValue: () => span }) } };
    closers.push(() => delete registry[API]);
    client.captureException(new Error('boom'));
    await client.flush();
    expect(harness.errors()[0]).toMatchObject({ trace_id: 'abcdef0123456789abcdef0123456789', span_id: 'abcdef0123456789' });
  });
});

describe('hostile input', () => {
  const boom = (): never => {
    throw new Error('hostile value was read');
  };
  const proxy = new Proxy(() => {}, { get: boom, has: boom, ownKeys: boom, set: boom, apply: boom, getPrototypeOf: boom, getOwnPropertyDescriptor: boom }) as unknown;
  const active = (span: unknown): unknown => ({ context: { active: () => ({ getValue: () => span }) } });
  const ids = (traceId: unknown, spanId: unknown): unknown => active({ spanContext: () => ({ traceId, spanId }) });

  it.each([
    ['null', null],
    ['a number', 42],
    ['a proxy that throws', proxy],
    ['no context manager', {}],
    ['a manager that throws', { context: { active: boom } }],
    ['a context that is a promise', { context: { active: () => Promise.resolve({}) } }],
    ['a context without getValue', { context: { active: () => ({}) } }],
    ['a span that is a string', active('span')],
    ['a span that throws', active({ spanContext: boom })],
    ['a span that is a proxy', active(new Proxy({}, { get: boom }))],
    ['all zeros', ids('0'.repeat(32), '0'.repeat(16))],
    ['a short id', ids('abc', 'abc')],
    ['not hex', ids('g'.repeat(32), 'g'.repeat(16))],
    ['a trailing newline', ids(`${'a'.repeat(31)}\n`, 'a'.repeat(16))],
    ['ids that are numbers', ids(1, 2)],
    ['only one id', ids('a'.repeat(32), undefined)],
    ['ids that are huge', ids('a'.repeat(5 * 1024 * 1024), 'a'.repeat(16))],
  ])('still sends the error, without ids, when the OpenTelemetry global is %s', async (_name, value) => {
    const { client, harness } = make();
    registry[API] = value;
    closers.push(() => delete registry[API]);
    expect(client.captureException(new Error('boom'))).not.toBe('');
    client.withScope((scope) => scope.setUser('user_1'));
    await client.flush();
    expect(harness.errors()).toHaveLength(1);
    expect('trace_id' in harness.errors()[0]! || 'span_id' in harness.errors()[0]!).toBe(false);
  });

  it.each([['null', null], ['a number', 42], ['a proxy that throws', proxy], ['a hub that throws', { entered: boom }]])('keeps scopes working when the processors\' own global is %s', (_name, value) => {
    const { client } = make();
    const key = Symbol.for('vinktar.otel');
    const before = registry[key];
    registry[key] = value;
    closers.push(() => (registry[key] = before));
    expect(client.withScope(() => 'ran')).toBe('ran');
    expect(client.isolate(() => 'ran')).toBe('ran');
    expect(client.enterScope()).toBeInstanceOf(sdk.Scope);
  });

  it('survives a global that cannot be read', async () => {
    const { client, harness } = make();
    Object.defineProperty(registry, API, { configurable: true, get: boom });
    closers.push(() => delete registry[API]);
    client.captureException(new Error('boom'));
    await client.flush();
    expect(harness.errors()).toHaveLength(1);
  });

  const values: unknown[] = [undefined, null, 42, 'text', {}, [], proxy, Object.freeze({ attributes: Object.freeze({}), setAttribute: boom }), { attributes: {}, setAttribute: 1 }, Object.create(null)];

  it('never throws, whatever a processor is made from or handed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    closers.push(() => warn.mockRestore());
    const { client } = make();
    for (const given of [...values, client]) {
      const spans = vinktarSpanProcessor(given as never);
      const logs = vinktarLogRecordProcessor(given as never);
      for (const value of values) {
        for (const second of values) {
          client.withScope((scope) => {
            (scope as { userId: unknown }).userId = 'user_1';
            (scope as { deviceId: unknown }).deviceId = value;
            spans.onStart(value as never, second);
            spans.onEnding(value as never);
            spans.onEnd(value as never);
            logs.onEmit(value as never, second);
          });
        }
      }
      expect(await Promise.all([spans.forceFlush(), spans.shutdown(), logs.forceFlush(), logs.shutdown()])).toEqual([undefined, undefined, undefined, undefined]);
    }
  });

  it('stamps only ids the server would take', () => {
    const { client } = make();
    const { exporter } = tracing(vinktarSpanProcessor(client));
    for (const id of ['', '  ', 'x'.repeat(5 * 1024 * 1024), 'undefined', {}, () => 1, proxy]) {
      client.withScope((scope) => {
        (scope as { userId: unknown }).userId = id;
        tracer.startActiveSpan('work', SpanKind.INTERNAL, (span) => span.end());
      });
    }
    expect(exporter.getFinishedSpans().map(identity)).toEqual([{}, {}, {}, {}, {}, {}, {}]);
  });

  it('lets what withScope throws through, with the watcher in place', () => {
    const { client } = make();
    tracing(vinktarSpanProcessor(client));
    const thrown = new Error("the application's own");
    expect(() =>
      tracer.startActiveSpan('work', SpanKind.INTERNAL, () =>
        client.withScope(() => {
          throw thrown;
        }),
      ),
    ).toThrow(thrown);
  });
});
