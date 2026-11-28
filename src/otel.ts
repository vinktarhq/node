import { validUserId } from './core/blocked.js';
import { currentClient } from './current.js';
import { attempt, safeString, show } from './core/guard.js';
import { activeSpan, HUB, idsOf, spanIn } from './otel-api.js';

/** A client, from the Node entry or the edge entry. */
export interface OtelClient {
  scope(): { userId: string | undefined; deviceId: string | undefined; sessionId: string | undefined };
}

/** Fits the OpenTelemetry SDK's `SpanProcessor`. */
export interface VinktarSpanProcessor {
  onStart(span: object, parentContext: unknown): void;
  onEnding(span: object): void;
  onEnd(span: object): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

/** Fits the OpenTelemetry SDK's `LogRecordProcessor`. */
export interface VinktarLogRecordProcessor {
  onEmit(record: object, context?: unknown): void;
  enabled(): boolean;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

type ScopeLike = ReturnType<OtelClient['scope']>;
type Client = OtelClient & { isActive(): boolean };

interface Target {
  readonly attributes?: Record<string, unknown>;
  readonly kind?: unknown;
  setAttribute(key: string, value: string): unknown;
}

/** A local root span and everything under it: one request, or one job. */
interface Unit {
  readonly traceId: string;
  /** Null for a server span: on a kept-alive connection the scope there can still be the previous request's. */
  start: ScopeLike | null;
  /** The scope entered under the root. `null` once two of them have equal claim to it. */
  owner: ScopeLike | null | undefined;
  from: ScopeLike | null;
  boundary: boolean;
  ended: boolean;
}

interface State {
  readonly unit: Unit;
  readonly root: boolean;
  readonly wrote: Record<string, string>;
  own: ScopeLike | null;
  done: boolean;
}

const SERVER = 1;
const KEYS = [
  ['vinktar.user_id', 'userId'],
  ['vinktar.device_id', 'deviceId'],
  ['vinktar.session_id', 'sessionId'],
] as const;

class Tracker {
  private readonly spans = new WeakMap<object, State>();
  /** The unit a scope was entered in, or the trace id there when its span is not recorded. */
  private readonly homes = new WeakMap<object, Unit | string>();

  entered(scope: ScopeLike, from: ScopeLike, boundary: boolean): void {
    const span = activeSpan();
    const unit = span === undefined ? undefined : this.spans.get(span)?.unit;
    this.homes.set(scope, unit ?? idsOf(span)?.traceId ?? '');
    if (unit === undefined || unit.ended) return;
    if (unit.owner === undefined || (boundary && (!unit.boundary || from === unit.owner))) {
      unit.owner = scope;
      unit.from = from;
      unit.boundary = boundary;
    } else if (boundary === unit.boundary && from === unit.from) {
      // Siblings, as in a batch with a scope per job: the root is no single one's.
      unit.owner = null;
    }
  }

  start(span: Target, parentContext: unknown, scope: ScopeLike): void {
    if (this.spans.has(span)) return;
    const parent = spanIn(parentContext);
    const inherited = parent === undefined ? undefined : this.spans.get(parent)?.unit;
    const unit = inherited ?? {
      traceId: idsOf(span)?.traceId ?? '',
      start: span.kind === SERVER ? null : scope,
      owner: undefined,
      from: null,
      boundary: false,
      ended: false,
    };
    const own = this.homes.get(scope) === unit ? scope : null;
    const state: State = { unit, root: inherited === undefined, wrote: {}, own, done: false };
    this.spans.set(span, state);
    if (own !== null) stamp(span, own, state.wrote);
  }

  end(span: Target, ended: boolean): void {
    const state = this.spans.get(span);
    if (state === undefined || state.done) return;
    state.done = true;
    const { unit } = state;
    const scope = state.own ?? unit.owner ?? unit.start;
    state.own = null;
    if (state.root) {
      unit.ended = true;
      unit.owner = unit.start = unit.from = null;
    }
    if (scope !== null) stamp(span, scope, state.wrote, ended);
  }

  emit(record: Target, context: unknown, scope: ScopeLike): void {
    const span = context === undefined ? activeSpan() : spanIn(context);
    const unit = span === undefined ? undefined : this.spans.get(span)?.unit;
    const home = this.homes.get(scope);
    if (unit !== undefined) {
      const owner = home === unit ? scope : (unit.owner ?? unit.start);
      if (owner !== null) stamp(record, owner, {});

      return;
    }
    const entered = typeof home === 'object' ? home.traceId : home;
    const traceId = idsOf(span)?.traceId;
    if (traceId === undefined || !entered || entered === traceId) stamp(record, scope, {});
  }
}

/** What the application put on the span or record itself is left alone. */
function stamp(target: Target, scope: ScopeLike, wrote: Record<string, string>, ended = false): void {
  const attributes = target.attributes;
  for (const [key, property] of KEYS) {
    const value = validUserId(scope[property]);
    const held = attributes?.[key];
    if (value === null || (held !== undefined && held !== wrote[key])) continue;
    // An ended span refuses setAttribute(). SDKs before 2.1 have no onEnding, so this is where they land.
    if (!ended) target.setAttribute(key, value);
    else if (attributes !== undefined) attributes[key] = value;
    wrote[key] = value;
  }
}

class Hub {
  private readonly trackers = new WeakMap<object, Tracker>();

  tracker(client: object): Tracker {
    let tracker = this.trackers.get(client);
    if (tracker === undefined) this.trackers.set(client, (tracker = new Tracker()));

    return tracker;
  }

  entered(client: object, scope: ScopeLike, from: ScopeLike, boundary: boolean): void {
    quietly(() => this.tracker(client).entered(scope, from, boundary));
  }
}

/** On `globalThis`, as the default client is, for a process that loads both builds of this package. */
function hub(): Hub {
  return ((globalThis as Record<symbol, unknown>)[HUB] ??= new Hub()) as Hub;
}

let warned = false;

function quietly(work: () => void): void {
  attempt(work, undefined, (error) => {
    if (warned) return;
    warned = true;
    console.warn('[vinktar] the OpenTelemetry processor failed and spans or logs went on without identity', safeString(error));
  });
}

function source(given: OtelClient | null | undefined, name: string): () => { tracker: Tracker; scope: ScopeLike } | null {
  quietly(() => {
    hub();
    if (given !== undefined && given !== null && typeof (given as Partial<Client>).isActive !== 'function') {
      console.warn(`[vinktar] ${name}() needs a client, not ${show(given)}; it will add nothing`);
    }
  });

  return () => {
    const client = (given ?? currentClient()) as Client | null;
    if (typeof client?.isActive !== 'function' || !client.isActive()) return null;

    return { tracker: hub().tracker(client), scope: client.scope() };
  };
}

/** Puts `vinktar.user_id`, `vinktar.device_id` and `vinktar.session_id` on spans. List it before the exporting processor. */
export function vinktarSpanProcessor(client?: OtelClient | null): VinktarSpanProcessor {
  const find = source(client, 'vinktarSpanProcessor');
  let tracker: Tracker | null = null;

  return {
    onStart: (span, parentContext) =>
      quietly(() => {
        const found = find();
        if (found === null) return;
        tracker = found.tracker;
        tracker.start(span as Target, parentContext, found.scope);
      }),
    onEnding: (span) => quietly(() => tracker?.end(span as Target, false)),
    onEnd: (span) => quietly(() => tracker?.end(span as Target, true)),
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
}

/** The same for log records. List it before the processor that exports. */
export function vinktarLogRecordProcessor(client?: OtelClient | null): VinktarLogRecordProcessor {
  const find = source(client, 'vinktarLogRecordProcessor');

  return {
    onEmit: (record, context) =>
      quietly(() => {
        const found = find();
        found?.tracker.emit(record as Target, context, found.scope);
      }),
    // Any processor without an answer keeps a logger on; this one has no say in it.
    enabled: () => false,
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
}
