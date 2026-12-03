// Ponto único de controle do que sai nos traces (DEV-047): atributos por lista de permissão, sem eventos (exceções trazem
// mensagem e pilha) e sem mensagem de status. URL, query, cabeçalhos, IP, user agent e SQL nunca passam.
import type { Context } from '@opentelemetry/api';
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace';

export const SPAN_ATTRIBUTES: ReadonlySet<string> = new Set([
  'http.request.method',
  'http.route',
  'http.response.status_code',
  'db.system.name',
  'db.system',
  'db.operation.name',
  'finbank.result',
  'finbank.code',
  'finbank.operation_type',
  'finbank.operation_id',
  'finbank.workspace_id',
  'finbank.modality',
  'finbank.count',
  'finbank.correlation_id',
]);

const SAFE_TEXT = /^[\p{L}\p{N} ._:/,(){}'-]{1,200}$/u;

function allowed(name: string, value: unknown): boolean {
  if (!SPAN_ATTRIBUTES.has(name)) {
    return false;
  }
  return (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean' || (typeof value === 'string' && SAFE_TEXT.test(value));
}

/** Cópia do span só com o permitido; o resto do contrato (`spanContext`, tempos, recurso) é preservado. */
export function filtered(span: ReadableSpan): ReadableSpan {
  const attributes = Object.fromEntries(Object.entries(span.attributes).filter(([name, value]) => allowed(name, value)));
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    status: { code: span.status.code },
    attributes,
    links: span.links.map((link) => ({ context: link.context })),
    events: [],
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount + span.events.length,
    droppedLinksCount: span.droppedLinksCount,
  };
}

/** Envolve o processador real: tudo que chega ao exporter passou pelo filtro. */
export class FilteringSpanProcessor implements SpanProcessor {
  constructor(private readonly delegate: SpanProcessor) {}

  onStart(span: Span, parentContext: Context): void {
    this.delegate.onStart(span, parentContext);
  }

  onEnd(span: ReadableSpan): void {
    this.delegate.onEnd(filtered(span));
  }

  forceFlush(): Promise<void> {
    return this.delegate.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.delegate.shutdown();
  }
}
