// Preload de telemetria do worker (DEV-056): `node --import ./dist/telemetry-worker.js dist/worker.js`.
import { WORKER_SERVICE } from './observability/json-log.js';
import { startTelemetry } from './start-telemetry.js';

startTelemetry(WORKER_SERVICE);
