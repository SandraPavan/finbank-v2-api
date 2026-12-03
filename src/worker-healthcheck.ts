// Healthcheck do container do worker (DEV-056): sem HTTP; sai com 0 só se o batimento do laço for recente.
import { heartbeatAlive } from './pix-automatic/worker/heartbeat.js';

process.exitCode = heartbeatAlive() ? 0 : 1;
