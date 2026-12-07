// Spans de domínio (DEV-047) sobre a API do OpenTelemetry, que é no-op sem o SDK. Domínio e aplicação não importam este
// arquivo (teste de arquitetura): só adaptadores, a fronteira HTTP e a guarda de acesso. Atributos só da lista do filtro.
import { type Attributes, type Span, SpanStatusCode, trace } from '@opentelemetry/api';

const tracer = trace.getTracer('finbank-v2-api');

export const SPAN_NAMES = ['access.authorize', 'auth.login', 'payment.execute', 'pix.confirm', 'reconciliation.run', 'integrity.release', 'brcode.generate', 'brcode.interpret', 'pix.automatic.request', 'pix.automatic.decide', 'pix.automatic.occurrence.adjust', 'pix.automatic.rescan', 'pix.automatic.cycle', 'pix.automatic.claim', 'pix.automatic.scheduler.pause', 'pix.automatic.execute', 'pix.automatic.occurrence.retry', 'outbox.deliver', 'notification.read', 'workspace.reset'] as const;
export type SpanName = (typeof SPAN_NAMES)[number];

/** Resultado de domínio como atributos `finbank.*`; nunca valores, textos livres ou dados pessoais. */
export interface SpanOutcome {
  readonly result?: string;
  readonly code?: string | null;
  readonly operationType?: string;
  readonly operationId?: string;
  readonly workspaceId?: string;
  readonly modality?: string;
  readonly count?: number;
  /** Correlação do pedido que originou o trabalho (varredura ou ciclo do worker), para ligar traces separados. */
  readonly correlationId?: string;
}

function attributesOf(outcome: SpanOutcome): Attributes {
  const entries: [string, string | number | undefined | null][] = [
    ['finbank.result', outcome.result],
    ['finbank.code', outcome.code],
    ['finbank.operation_type', outcome.operationType],
    ['finbank.operation_id', outcome.operationId],
    ['finbank.workspace_id', outcome.workspaceId],
    ['finbank.modality', outcome.modality],
    ['finbank.count', outcome.count],
    ['finbank.correlation_id', outcome.correlationId],
  ];
  return Object.fromEntries(entries.filter((entry): entry is [string, string | number] => entry[1] !== undefined && entry[1] !== null));
}

/** Marca o resultado no span informado (ou no ativo). */
export function markOutcome(outcome: SpanOutcome, span: Span | undefined = trace.getActiveSpan()): void {
  span?.setAttributes(attributesOf(outcome));
}

/** Span em volta de `work`. Erro vira status de erro com o código, se houver; a exceção segue para quem chamou. */
export async function inSpan<T>(name: SpanName, work: () => Promise<T>, codeOf: (error: unknown) => string | undefined = () => undefined): Promise<T> {
  return tracer.startActiveSpan(name, async (span) => {
    try {
      return await work();
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      markOutcome({ result: 'ERROR', code: codeOf(error) ?? null }, span);
      throw error;
    } finally {
      span.end();
    }
  });
}

/** Span ativo no momento (o de servidor, no começo da requisição), para anotar depois e para o log. */
export function activeSpan(): Span | undefined {
  return trace.getActiveSpan();
}

/** Identificadores do span para o log, só quando o trace é válido. */
export function traceIds(span: Span | undefined): { traceId?: string; spanId?: string } {
  const context = span?.spanContext();
  if (context === undefined || !trace.isSpanContextValid(context)) {
    return {};
  }
  return { traceId: context.traceId, spanId: context.spanId };
}
