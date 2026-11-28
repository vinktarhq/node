import { attempt } from './core/guard.js';

/** Where every copy of `@opentelemetry/api` 1.x in the process keeps its state, so nothing has to be imported. */
const API = Symbol.for('opentelemetry.js.api.1');
const SPAN = Symbol.for('OpenTelemetry Context Key SPAN');

/** Where the processors listen for the scopes every client in the process enters. */
export const HUB = Symbol.for('vinktar.otel');

interface ContextLike {
  getValue(key: symbol): unknown;
}

export interface SpanIds {
  readonly traceId: string;
  readonly spanId: string;
}

/** The span in an OpenTelemetry context, if there is one. */
export function spanIn(context: unknown): object | undefined {
  return attempt(() => {
    const span = (context as ContextLike | undefined)?.getValue(SPAN);

    return typeof span === 'object' && span !== null ? span : undefined;
  }, undefined);
}

export function activeSpan(): object | undefined {
  return attempt(() => {
    const api = (globalThis as Record<symbol, unknown>)[API] as { context?: { active(): unknown } } | undefined;

    return spanIn(api?.context?.active());
  }, undefined);
}

/** A span's ids in lowercase hex, or undefined when either is missing, malformed or all zeros. */
export function idsOf(span: object | undefined): SpanIds | undefined {
  return attempt(() => {
    const context = (span as { spanContext(): { traceId: unknown; spanId: unknown } } | undefined)?.spanContext();
    const traceId = hex(context?.traceId, 32);
    const spanId = hex(context?.spanId, 16);

    return traceId !== null && spanId !== null ? { traceId, spanId } : undefined;
  }, undefined);
}

function hex(value: unknown, length: number): string | null {
  return typeof value === 'string' && value.length === length && /^[0-9a-f]+$/i.test(value) && !/^0+$/.test(value) ? value.toLowerCase() : null;
}
