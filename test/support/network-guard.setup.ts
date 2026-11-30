// Carregado por setupFiles nas três suítes da API (unidade, integração e contrato): instala a guarda de rede.
// Separado da biblioteca para que importar as funções num teste não instale a guarda por conta própria.
import { installNetworkGuard } from './network-guard.js';

installNetworkGuard();
