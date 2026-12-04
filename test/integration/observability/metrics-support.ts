// Receptor OTLP/HTTP (JSON) de métricas para os testes de processo (DEV-063): guarda os corpos e os pontos já
// interpretados (serviço, nome, atributos e valor do último envio), ou simula falha (500) e lentidão (nunca responde).
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

interface OtlpValue {
  readonly stringValue?: string;
  readonly intValue?: string | number;
}
interface OtlpAttribute {
  readonly key: string;
  readonly value: OtlpValue;
}
interface OtlpPoint {
  readonly attributes?: readonly OtlpAttribute[];
  readonly asInt?: string | number;
  readonly asDouble?: number;
  readonly count?: string | number;
}
interface OtlpMetric {
  readonly name: string;
  readonly sum?: { readonly dataPoints?: readonly OtlpPoint[] };
  readonly gauge?: { readonly dataPoints?: readonly OtlpPoint[] };
  readonly histogram?: { readonly dataPoints?: readonly OtlpPoint[] };
}
interface OtlpBody {
  readonly resourceMetrics?: readonly { readonly resource?: { readonly attributes?: readonly OtlpAttribute[] }; readonly scopeMetrics?: readonly { readonly metrics?: readonly OtlpMetric[] }[] }[];
}

export interface MetricPoint {
  readonly service: string;
  readonly resource: Readonly<Record<string, string>>;
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  /** Soma ou gauge: valor; histograma: quantidade de medições. */
  readonly value: number;
}

const attributesOf = (list: readonly OtlpAttribute[] | undefined): Record<string, string> =>
  Object.fromEntries((list ?? []).map((a) => [a.key, String(a.value.stringValue ?? a.value.intValue ?? '')]));

export class MetricsReceiver {
  readonly bodies: string[] = [];
  readonly paths: string[] = [];
  /** Pontos do envio mais recente de cada serviço (as somas são cumulativas). */
  latest = new Map<string, MetricPoint[]>();
  mode: 'ok' | 'error' | 'hang' = 'ok';
  private server: Server | undefined;

  async start(): Promise<string> {
    this.server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      request.on('end', () => {
        if (this.mode === 'hang') {
          return;
        }
        if (this.mode === 'error') {
          response.writeHead(500).end();
          return;
        }
        this.bodies.push(body);
        this.paths.push(request.url ?? '');
        const parsed = JSON.parse(body) as OtlpBody;
        for (const resource of parsed.resourceMetrics ?? []) {
          const resourceAttributes = attributesOf(resource.resource?.attributes);
          const service = resourceAttributes['service.name'] ?? '';
          const points: MetricPoint[] = [];
          for (const scope of resource.scopeMetrics ?? []) {
            for (const metric of scope.metrics ?? []) {
              for (const point of metric.sum?.dataPoints ?? metric.gauge?.dataPoints ?? []) {
                points.push({ service, resource: resourceAttributes, name: metric.name, attributes: attributesOf(point.attributes), value: Number(point.asInt ?? point.asDouble ?? 0) });
              }
              for (const point of metric.histogram?.dataPoints ?? []) {
                points.push({ service, resource: resourceAttributes, name: metric.name, attributes: attributesOf(point.attributes), value: Number(point.count ?? 0) });
              }
            }
          }
          this.latest.set(service, points);
        }
        response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((done) => this.server?.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Valor do ponto do serviço com exatamente estes atributos (0 se ausente). */
  value(service: string, name: string, attributes: Readonly<Record<string, string>> = {}): number {
    const expected = JSON.stringify(Object.entries(attributes).sort());
    return (this.latest.get(service) ?? []).find((p) => p.name === name && JSON.stringify(Object.entries(p.attributes).sort()) === expected)?.value ?? 0;
  }

  points(service: string, name?: string): MetricPoint[] {
    return (this.latest.get(service) ?? []).filter((p) => name === undefined || p.name === name);
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((done) => this.server?.close(() => done()));
  }
}

/** Atributos aceitos em qualquer métrica exportada (a lista de `src/observability/metrics.ts`). */
export const ALLOWED_METRIC_ATTRIBUTES = new Set([
  'http.request.method', 'http.route', 'http.response.status_class', 'finbank.failure_class', 'finbank.result', 'finbank.reason', 'finbank.modality',
  'finbank.operation_type', 'finbank.kind', 'finbank.queue',
]);
