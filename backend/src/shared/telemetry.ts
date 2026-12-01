import { context, SpanStatusCode, trace, type Attributes, type Span } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { BatchSpanProcessor, ConsoleSpanExporter, SimpleSpanProcessor, type SpanProcessor } from '@opentelemetry/sdk-trace-base';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';

/**
 * Tracing (Phase 0). Spans follow the OpenTelemetry GenAI semantic
 * conventions, which are still at Development stability, so the version
 * followed is pinned here and stamped on every span:
 *
 *   invoke_workflow  one per pipeline run
 *   invoke_agent     one per pipeline stage (worker)
 *   chat             one per model call, with token usage
 *   execute_tool     one per external tool call (page fetch, news search)
 *
 * A tracer provider is always registered, so every span has a real trace id
 * that model-call and journal rows can store; spans leave the process only
 * when an exporter is configured:
 *   OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4318   OTLP over HTTP
 *   OTEL_TRACES_EXPORTER=console                         print spans
 */

export const GENAI_SEMCONV_VERSION = '1.45.0'; // @opentelemetry/semantic-conventions installed
const SERVICE_NAME = 'leadflow-backend';

let provider: NodeTracerProvider | null = null;

export const initTelemetry = () => {
  if (provider) return;
  const processors: SpanProcessor[] = [];
  if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) processors.push(new BatchSpanProcessor(new OTLPTraceExporter()));
  if (process.env.OTEL_TRACES_EXPORTER === 'console') processors.push(new SimpleSpanProcessor(new ConsoleSpanExporter()));
  provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ 'service.name': SERVICE_NAME }),
    spanProcessors: processors,
  });
  provider.register();
};

export const shutdownTelemetry = async () => {
  await provider?.shutdown().catch(() => {});
  provider = null;
};

const tracer = () => trace.getTracer('leadflow', GENAI_SEMCONV_VERSION);

export type SpanKindName = 'invoke_workflow' | 'invoke_agent' | 'chat' | 'embeddings' | 'execute_tool';

/**
 * Run `fn` inside a span named "<operation> <target>", with GenAI
 * attributes. Errors mark the span and are rethrown.
 */
export const withSpan = async <T>(operation: SpanKindName, target: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> => {
  initTelemetry();
  return tracer().startActiveSpan(`${operation} ${target}`, { attributes: { 'gen_ai.operation.name': operation, 'leadflow.semconv': GENAI_SEMCONV_VERSION, ...attributes } }, async (span) => {
    try {
      const result = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err: any) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: String(err?.message || err).slice(0, 200) });
      throw err;
    } finally {
      span.end();
    }
  });
};

/** The current trace and span ids, for linking stored rows to traces. */
export const currentTraceIds = (): { traceId: string | null; spanId: string | null } => {
  const span = trace.getSpan(context.active());
  const ctx = span?.spanContext();
  return ctx && trace.isSpanContextValid(ctx) ? { traceId: ctx.traceId, spanId: ctx.spanId } : { traceId: null, spanId: null };
};
