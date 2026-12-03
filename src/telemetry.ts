// Preload de telemetria da API (DEV-047): `node --import ./dist/telemetry.js dist/main.js`. A rota declarada entra no
// span de servidor pela guarda de acesso.
import { SERVICE } from './observability/json-log.js';
import { startTelemetry } from './start-telemetry.js';

startTelemetry(SERVICE);
