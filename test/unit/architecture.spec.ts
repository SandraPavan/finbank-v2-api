// Regras de dependência e de escritor único de saldos, verificadas no código-fonte.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', '..', 'src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === 'generated' ? [] : sourceFiles(path);
    }
    return path.endsWith('.ts') ? [path] : [];
  });
}

const files = sourceFiles(SRC).map((path) => ({
  path: relative(SRC, path).split(sep).join('/'),
  text: readFileSync(path, 'utf8'),
}));

function imports(text: string): string[] {
  return [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1] ?? '');
}

// Modelos e tabelas financeiras (nomes Prisma e SQL).
const FINANCIAL_WRITE =
  /\.(account|ledgerEntry|paymentOperation)\s*\.\s*(create|createMany|update|updateMany|upsert|delete|deleteMany)\b|\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE)\s+"?(account|ledger_entry|payment_operation)\b/i;

describe('arquitetura do PaymentExecution', () => {
  it('encontra os arquivos do módulo (sanidade do teste)', () => {
    expect(files.some((f) => f.path.startsWith('payment-execution/domain/'))).toBe(true);
    expect(files.some((f) => f.path.startsWith('payment-execution/adapters/'))).toBe(true);
  });

  it('domínio e aplicação não importam NestJS, Prisma, HTTP nem infraestrutura', () => {
    const inner = files.filter(
      (f) => f.path.startsWith('payment-execution/domain/') || f.path.startsWith('payment-execution/application/'),
    );
    expect(inner.length).toBeGreaterThan(0);
    for (const file of inner) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/^@nestjs|^@prisma|generated|persistence|adapters|express/);
      }
    }
  });

  it('o domínio não depende da aplicação', () => {
    for (const file of files.filter((f) => f.path.startsWith('payment-execution/domain/'))) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/application/);
      }
    }
  });

  it('somente o adaptador do PaymentExecution escreve em contas, operações ou ledger', () => {
    const writers = files.filter((f) => FINANCIAL_WRITE.test(f.text)).map((f) => f.path);
    expect(writers).toEqual(['payment-execution/adapters/prisma-payment-execution.store.ts']);
  });

  it('o módulo não declara controller (nenhuma rota financeira exposta)', () => {
    const moduleFile = files.find((f) => f.path === 'payment-execution/payment-execution.module.ts');
    expect(moduleFile?.text).not.toMatch(/controllers\s*:/);
    expect(files.some((f) => f.path.startsWith('payment-execution/') && /@Controller\(/.test(f.text))).toBe(false);
  });
});

describe('arquitetura da reconciliação', () => {
  const module = files.filter((f) => f.path.startsWith('reconciliation/'));

  it('encontra os arquivos do módulo (sanidade do teste)', () => {
    expect(module.some((f) => f.path.startsWith('reconciliation/domain/'))).toBe(true);
    expect(module.some((f) => f.path.startsWith('reconciliation/adapters/'))).toBe(true);
  });

  it('domínio e aplicação não importam NestJS, Prisma, HTTP nem infraestrutura', () => {
    const inner = module.filter(
      (f) => f.path.startsWith('reconciliation/domain/') || f.path.startsWith('reconciliation/application/'),
    );
    expect(inner.length).toBeGreaterThan(0);
    for (const file of inner) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/^@nestjs|^@prisma|generated|persistence|adapters|express/);
      }
    }
  });

  it('não depende do PaymentExecution', () => {
    for (const file of module) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/payment-execution/);
      }
    }
  });

  it('a leitura é somente leitura', () => {
    const adapter = module.find((f) => f.path === 'reconciliation/adapters/prisma-reconciliation.reader.ts');
    expect(adapter?.text).toMatch(/SET TRANSACTION READ ONLY/);
    expect(adapter?.text).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/);
  });

  it('o bloqueio de integridade grava só evidência, bloqueio e auditoria; nunca saldo, lançamento ou operação', () => {
    const writes = module.filter((f) => /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE)\b/.test(f.text));
    expect(writes.map((f) => f.path)).toEqual(['reconciliation/adapters/prisma-integrity.store.ts']);
    const store = writes[0]?.text ?? '';
    const targets = [...store.matchAll(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE)\s+"(\w+)"/g)].map((m) => m[1]);
    expect([...new Set(targets)].sort()).toEqual(['integrity_hold', 'reconciliation_run']);
    expect(store).not.toMatch(/DELETE|TRUNCATE/);
  });

  it('só a pasta http declara controller, e nenhuma rota libera bloqueio', () => {
    const controllers = module.filter((f) => /@Controller\(/.test(f.text));
    expect(controllers.map((f) => f.path)).toEqual(['reconciliation/http/integrity.controller.ts']);
    const routes = controllers[0]?.text ?? '';
    expect(routes).not.toMatch(/release|liberar|unblock|@(Put|Patch|Delete)\(/i);
    expect(routes).not.toMatch(/prisma|generated|persistence|adapters/);
  });
});

describe('arquitetura da identidade', () => {
  const module = files.filter((f) => f.path.startsWith('identity/'));

  it('domínio e aplicação não importam NestJS, Prisma, HTTP nem infraestrutura', () => {
    const inner = module.filter((f) => /^identity\/(domain|application)\//.test(f.path));
    expect(inner.length).toBeGreaterThan(0);
    for (const file of inner) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/^@nestjs|^@prisma|generated|persistence|adapters|express/);
      }
      if (file.path.startsWith('identity/domain/')) {
        expect(imports(file.text).join(' '), file.path).not.toMatch(/application/);
      }
    }
  });

  it('não depende dos módulos financeiros nem dos modos educacionais', () => {
    for (const file of module) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/payment-execution|reconciliation|education/);
      }
    }
  });

  it('só lê e não declara controller', () => {
    const adapters = module.filter((f) => f.path.startsWith('identity/adapters/'));
    expect(adapters).toHaveLength(2);
    for (const adapter of adapters) {
      expect(adapter.text, adapter.path).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b|\.(create|update|upsert|delete)/);
    }
    expect(module.some((f) => /@Controller\(|controllers\s*:/.test(f.text))).toBe(false);
  });
});

describe('arquitetura da autenticação', () => {
  const module = files.filter((f) => f.path.startsWith('authentication/'));

  it('domínio e aplicação não importam NestJS, Prisma, HTTP, criptografia nem infraestrutura', () => {
    const inner = module.filter((f) => /^authentication\/(domain|application)\//.test(f.path));
    expect(inner.length).toBeGreaterThan(0);
    for (const file of inner) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/^@nestjs|^@prisma|^node:|generated|persistence|adapters|express|http/);
      }
      if (file.path.startsWith('authentication/domain/')) {
        expect(imports(file.text).join(' '), file.path).not.toMatch(/application/);
      }
    }
  });

  it('não depende dos módulos financeiros nem dos modos educacionais, e não registra logs', () => {
    for (const file of module) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/payment-execution|reconciliation|education/);
      }
      expect(file.text, file.path).not.toMatch(/console\.|Logger/);
    }
  });

  it('só a pasta http declara controller, que não acessa persistência', () => {
    const controllers = module.filter((f) => /@Controller\(/.test(f.text));
    expect(controllers.map((f) => f.path)).toEqual(['authentication/http/authentication.controller.ts']);
    for (const file of module.filter((f) => f.path.startsWith('authentication/http/'))) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/prisma|generated|persistence/);
      }
    }
  });

  it('as rotas só usam login e troca de senha com limite de tentativas', () => {
    const controller = module.find((f) => f.path === 'authentication/http/authentication.controller.ts');
    expect(controller?.text).not.toMatch(/this\.auth\.(login|changePassword)/);
  });

  it('nenhum módulo habilita CORS', () => {
    for (const file of files) {
      expect(file.text, file.path).not.toMatch(/enableCors|cors\s*:/);
    }
  });
});

describe('arquitetura da autorização', () => {
  const module = files.filter((f) => f.path.startsWith('access/'));

  it('não acessa persistência, módulos financeiros ou modos educacionais, e não registra logs', () => {
    expect(module.length).toBeGreaterThan(0);
    for (const file of module) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/prisma|generated|persistence|payment-execution|reconciliation|education/);
      }
      expect(file.text, file.path).not.toMatch(/console\.|Logger/);
    }
  });

  it('nenhum outro módulo depende dela, salvo a raiz e as rotas de administração, da configuração educacional, da inscrição, do onboarding, do relógio, da preparação, das chaves, dos pagamentos PIX, do PIX Automático, do BR Code, da reconciliação e do reinício de turma', () => {
    const users = files.filter((f) => !f.path.startsWith('access/') && imports(f.text).some((s) => /\/access\//.test(s)));
    expect(users.map((f) => f.path).sort()).toEqual([
      'administration/http/facilitator-customers.controller.ts',
      'app.module.ts',
      'bank-account/http/bank-account.controller.ts',
      'bank-account/http/customer-account.controller.ts',
      'br-code/http/br-code.controller.ts',
      'education/http/educational-config.controller.ts',
      'enrollment/http/enrollment.controller.ts',
      'notifications/http/notification.controller.ts',
      'onboarding/http/onboarding-administration.controller.ts',
      'onboarding/http/onboarding.controller.ts',
      'pix-automatic/http/pix-automatic-authorization.controller.ts',
      'pix-automatic/http/pix-automatic-occurrence.controller.ts',
      'pix-key/http/facilitator-pix-key.controller.ts',
      'pix-key/http/pix-key.controller.ts',
      'pix-payment/http/pix-payment.controller.ts',
      'reconciliation/http/integrity.controller.ts',
      'simulation-clock/http/simulation-clock.controller.ts',
      'workspace-preparation/http/workspace-preparation.controller.ts',
      'workspace-reset/http/workspace-reset.controller.ts',
    ]);
  });

  it('o controller não lê o identificador do caminho', () => {
    const controllers = module.filter((f) => /@Controller\(/.test(f.text));
    expect(controllers).toHaveLength(1);
    expect(controllers[0]?.text).not.toMatch(/@Param\(|@Req\(|\.params/);
  });
});

describe('arquitetura da administração', () => {
  const module = files.filter((f) => f.path.startsWith('administration/'));

  it('domínio e aplicação não importam NestJS, Prisma, HTTP, Node nem infraestrutura', () => {
    const inner = module.filter((f) => /^administration\/(domain|application)\//.test(f.path));
    expect(inner.length).toBeGreaterThan(0);
    for (const file of inner) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/^@nestjs|^@prisma|^node:|generated|persistence|adapters|express|http|cli/);
      }
    }
  });

  it('não depende dos módulos financeiros nem dos modos educacionais, e não registra logs', () => {
    for (const file of module) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/payment-execution|reconciliation|education/);
      }
      expect(file.text, file.path).not.toMatch(/console\.|Logger/);
    }
  });

  it('as operações do operador só são usadas pela linha de comando', () => {
    const users = files.filter((f) => imports(f.text).some((s) => /operator\.service|prisma-operator\.store|\/cli\//.test(s)));
    expect(users.map((f) => f.path).sort()).toEqual(['admin.ts', 'administration/cli/run-command.ts', 'reconciliation/cli/run-integrity-command.ts']);
    expect(files.filter((f) => imports(f.text).some((s) => /\/admin\.js$/.test(s)))).toEqual([]);
    const cli = files.filter((f) => f.path === 'admin.ts' || f.path.startsWith('administration/cli/') || f.path.startsWith('reconciliation/cli/'));
    for (const file of cli) {
      expect(file.text, file.path).not.toMatch(/@nestjs|NestFactory|listen\(|node:http/);
    }
  });

  it('nada fora da linha de comando insere vínculo administrativo ou workspace (a preparação usa só a função dedicada); identidade e senha só ela, a aprovação do onboarding e a preparação', () => {
    const admin = files.filter((f) => /INSERT INTO "(workspace_membership|workspace)"/.test(f.text));
    expect(admin.map((f) => f.path)).toEqual(['administration/adapters/prisma-operator.store.ts']);
    const prepared = files.filter((f) => /create_prepared_workspace/.test(f.text));
    expect(prepared.map((f) => f.path)).toEqual(['workspace-preparation/adapters/prisma-workspace-preparation.store.ts']);
    const identities = files.filter((f) => /INSERT INTO "(user_identity|password_credential)"/.test(f.text));
    expect(identities.map((f) => f.path).sort()).toEqual([
      'administration/adapters/prisma-operator.store.ts',
      'onboarding/adapters/prisma-onboarding.store.ts',
      'workspace-preparation/adapters/prisma-workspace-preparation.store.ts',
    ]);
  });
});

describe('arquitetura dos modos educacionais', () => {
  const module = files.filter((f) => f.path.startsWith('education/'));
  const domain = module.filter((f) => !f.path.slice('education/'.length).includes('/') && f.path !== 'education/education.module.ts');

  it('o domínio é puro: além de si mesmo, só importa o tipo de acesso confirmado e o hash do Node', () => {
    expect(domain.map((f) => f.path).sort()).toEqual(['education/defect-catalog.ts', 'education/educational-mode.ts', 'education/educational-policy.ts']);
    for (const file of domain) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).toMatch(/^\.\/[a-z-]+\.js$|^\.\.\/identity\/domain\/workspace-access\.js$|^node:crypto$/);
      }
      expect(file.text, file.path).not.toMatch(/console\.|Logger|process\.env|Math\.random|Date\.now/);
    }
  });

  it('a aplicação não importa NestJS, Prisma, HTTP nem adaptadores', () => {
    for (const file of module.filter((f) => f.path.startsWith('education/application/'))) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/^@nestjs|^@prisma|^node:|generated|persistence|adapters|http/);
      }
    }
  });

  it('só a raiz o compõe; os demais módulos só podem importar a porta de consulta', () => {
    const outside = files.filter((f) => !f.path.startsWith('education/'));
    const composers = outside.filter((f) => imports(f.text).some((s) => /\/education\/education\.module\.js$/.test(s)));
    expect(composers.map((f) => f.path)).toEqual(['app.module.ts']);
    // O worker (processo sem NestJS) compõe a mesma porta à mão (DEV-081): porta, armazenamento da configuração e catálogo.
    const worker = outside.find((f) => f.path === 'worker.ts');
    expect(imports(worker?.text ?? '').filter((s) => /\/education\//.test(s)).sort()).toEqual([
      './education/adapters/prisma-educational-config.store.js',
      './education/application/defect-switch.js',
      './education/defect-catalog.js',
    ]);
    expect(worker?.text).toMatch(/new ConfiguredDefectSwitch\(\{ store: new PrismaEducationalConfigStore\(prisma\.client\), catalog: DEFECT_CATALOG, environment: config\.environment \}\)/);
    for (const file of outside.filter((f) => f.path !== 'app.module.ts' && f.path !== 'worker.ts')) {
      for (const spec of imports(file.text).filter((s) => /\/education\//.test(s))) {
        expect(spec, file.path).toMatch(/\/education\/application\/defect-switch\.js$/);
      }
    }
    for (const file of module) {
      expect(imports(file.text).join(' '), file.path).not.toMatch(/payment-execution|reconciliation|administration|authentication/);
    }
  });

  it('PaymentExecution (ledger e saldos) e reconciliação nunca dependem dos modos educacionais', () => {
    const financial = files.filter((f) => f.path.startsWith('payment-execution/') || f.path.startsWith('reconciliation/'));
    expect(financial.length).toBeGreaterThan(0);
    for (const file of financial) {
      expect(imports(file.text).join(' '), file.path).not.toMatch(/education/);
      expect(file.text, file.path).not.toMatch(/DEFECT_SWITCH|DefectSwitch/);
    }
  });

  it('a porta de consulta não importa NestJS, Prisma nem adaptadores, e não registra logs', () => {
    const port = module.find((f) => f.path === 'education/application/defect-switch.ts');
    expect(port).toBeDefined();
    for (const spec of imports(port!.text)) {
      expect(spec).toMatch(/^\.\.\/[a-z-]+\.js$|^\.\/educational-config\.service\.js$/);
    }
    expect(port!.text).not.toMatch(/console\.|Logger|logger|span|trace/i);
  });

  it('o catálogo fictício dos testes nunca chega ao código de produção', () => {
    for (const file of files) {
      expect(file.text, file.path).not.toMatch(/FICTITIOUS|fixture-catalog|FIXTURE_CATALOG/);
    }
  });
});

describe('arquitetura do relógio simulado', () => {
  const module = files.filter((f) => f.path.startsWith('simulation-clock/'));

  it('o domínio é puro e não lê o relógio real nem o fuso do processo', () => {
    const domain = module.filter((f) => f.path.startsWith('simulation-clock/domain/'));
    expect(domain.map((f) => f.path).sort()).toEqual(['simulation-clock/domain/business-date.ts', 'simulation-clock/domain/calendar-period.ts']);
    for (const file of domain) {
      // O período só valida datas pelo módulo de data de negócio.
      expect(imports(file.text), file.path).toEqual(file.path.endsWith('calendar-period.ts') ? ['./business-date.js'] : []);
      expect(file.text, file.path).not.toMatch(/new Date|Date\.now|Intl\.|process\.env|console\.|Logger/);
    }
  });

  it('a aplicação não importa NestJS, Prisma, HTTP nem adaptadores, e não lê o relógio real', () => {
    const application = module.filter((f) => f.path.startsWith('simulation-clock/application/'));
    expect(application.length).toBeGreaterThan(0);
    for (const file of application) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/^@nestjs|^@prisma|^node:|generated|persistence|adapters|http/);
      }
      expect(file.text, file.path).not.toMatch(/new Date|Date\.now/);
    }
  });

  it('não depende dos módulos financeiros, educacionais ou de autenticação, nem escreve saldos', () => {
    const composition = 'simulation-clock/simulation-clock.module.ts';
    for (const file of module) {
      // A composição entrega ao caso de uso a consulta da geração do PIX Automático (DEV-081): só a porta e essa consulta.
      const deps = imports(file.text).filter((s) => file.path !== composition || !/^\.\.\/education\/application\/defect-switch\.js$|^\.\.\/pix-automatic\/application\/occurrence-planning\.js$/.test(s));
      expect(deps.join(' '), file.path).not.toMatch(/payment-execution|reconciliation|education|administration|authentication|pix-automatic\/application/);
      expect(file.text, file.path).not.toMatch(FINANCIAL_WRITE);
    }
    const application = module.filter((f) => f.path.startsWith('simulation-clock/application/'));
    for (const file of application) {
      expect(file.text, file.path).not.toMatch(/DEFECT_SWITCH|DefectSwitch|d-[0-9a-f]{16}/);
    }
  });

  it('autenticação, sessões e credenciais não dependem do relógio simulado; filtros de consulta usam só o período de calendário', () => {
    const users = files.filter((f) => !f.path.startsWith('simulation-clock/') && imports(f.text).some((s) => /simulation-clock/.test(s)));
    expect(users.map((f) => f.path).sort()).toEqual([
      'app.module.ts', 'bank-account/domain/statement.ts', 'http/openapi.ts', 'onboarding/onboarding.module.ts',
      'payment-execution/adapters/prisma-account-ledger.reader.ts', 'persistence/calendar-period-sql.ts', 'persistence/clock-locks.ts',
      'pix-automatic/adapters/prisma-pix-automatic-authorization.store.ts', 'pix-automatic/adapters/prisma-pix-automatic-occurrence.store.ts',
      'pix-automatic/adapters/transaction-checks.ts', 'pix-automatic/application/occurrence-planning.ts', 'pix-automatic/application/pix-automatic-authorization.service.ts',
      'pix-automatic/application/pix-automatic-occurrence.service.ts', 'pix-automatic/domain/authorization.ts', 'pix-automatic/domain/execution.ts',
      'pix-automatic/domain/occurrence.ts', 'pix-payment/domain/pix-payment.ts',
    ]);
    for (const user of users.filter((f) => /statement|pix-payment|pix-automatic|ledger\.reader|calendar-period-sql|clock-locks/.test(f.path))) {
      expect(imports(user.text).filter((s) => s.includes('simulation-clock')).every((s) => /domain\/(calendar-period|business-date)\.js$/.test(s)), user.path).toBe(true);
    }
  });
});

describe('arquitetura da inscrição', () => {
  const module = files.filter((f) => f.path.startsWith('enrollment/'));

  it('o domínio só importa a modalidade e o hash e a aleatoriedade do Node', () => {
    const domain = module.filter((f) => f.path.startsWith('enrollment/domain/'));
    expect(domain.map((f) => f.path)).toEqual(['enrollment/domain/enrollment-code.ts']);
    for (const file of domain) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).toMatch(/^node:crypto$|^\.\.\/\.\.\/identity\/domain\/workspace-modality\.js$/);
      }
      expect(file.text, file.path).not.toMatch(/Math\.random|console\.|Logger|process\.env/);
    }
  });

  it('a aplicação não importa NestJS, Prisma, HTTP, Node nem adaptadores', () => {
    const application = module.filter((f) => f.path.startsWith('enrollment/application/'));
    expect(application.length).toBeGreaterThan(0);
    for (const file of application) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).not.toMatch(/^@nestjs|^@prisma|^node:|generated|persistence|adapters|http/);
      }
    }
  });

  it('não depende dos módulos financeiros, educacionais, de autenticação ou do relógio, nem registra logs', () => {
    for (const file of module) {
      expect(imports(file.text).join(' '), file.path).not.toMatch(/payment-execution|reconciliation|education|administration|authentication|simulation-clock/);
      expect(file.text, file.path).not.toMatch(FINANCIAL_WRITE);
      expect(file.text, file.path).not.toMatch(/console\.|Logger/);
    }
  });

  it('só a raiz e a composição do onboarding o usam', () => {
    const users = files.filter((f) => !f.path.startsWith('enrollment/') && imports(f.text).some((s) => /\/enrollment\//.test(s)));
    expect(users.map((f) => f.path).sort()).toEqual(['app.module.ts', 'onboarding/onboarding.module.ts']);
  });
});

describe('arquitetura do onboarding', () => {
  const module = files.filter((f) => f.path.startsWith('onboarding/'));

  it('o domínio é puro: só valida formatos, sem relógio real, fuso, rede ou logs', () => {
    const domain = module.filter((f) => f.path.startsWith('onboarding/domain/'));
    expect(domain.map((f) => f.path).sort()).toEqual([
      'onboarding/domain/approval-policy.ts',
      'onboarding/domain/onboarding-request.ts',
      'onboarding/domain/status-credential.ts',
    ]);
    for (const file of domain) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).toMatch(/^\.\.\/\.\.\/identity\/domain\/email\.js$|^\.\.\/\.\.\/authentication\/domain\/password-policy\.js$|^node:crypto$/);
      }
      expect(file.text, file.path).not.toMatch(/new Date|Date\.now|Intl\.|process\.env|console\.|Logger/);
    }
  });

  it('a aplicação depende só de portas, do tipo de acesso confirmado e da consulta educacional, sem NestJS, Prisma, Node, HTTP ou outros módulos', () => {
    const application = module.filter((f) => f.path.startsWith('onboarding/application/'));
    expect(application.length).toBeGreaterThan(0);
    for (const file of application) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).toMatch(/^\.\.\/domain\/|^\.\.\/\.\.\/identity\/domain\/workspace-access\.js$|^\.\.\/\.\.\/education\/application\/defect-switch\.js$/);
      }
      // A consulta entra só como tipo: a composição injeta a implementação.
      expect(file.text, file.path).not.toMatch(/import \{[^}]*\} from '\.\.\/\.\.\/education\//);
    }
  });

  it('não escreve saldos, contas, workspaces nem vínculos administrativos, nem registra logs; só a raiz o compõe', () => {
    for (const file of module) {
      // A conta do cliente é aberta pelo adaptador do PaymentExecution, na transação da aprovação; a variante educacional
      // da aprovação automática credita pelo mesmo adaptador, nessa transação.
      const deps = imports(file.text).filter((s) => !(file.path === 'onboarding/adapters/prisma-onboarding.store.ts' && s === '../../payment-execution/adapters/prisma-payment-execution.store.js'));
      const outside = deps.filter((s) => !/\/education\/application\/defect-switch\.js$/.test(s));
      expect(outside.join(' '), file.path).not.toMatch(/\/(payment-execution|reconciliation|education|administration)\//);
      expect(file.text, file.path).not.toMatch(FINANCIAL_WRITE);
      expect(file.text, file.path).not.toMatch(/INSERT INTO "(workspace|workspace_membership|account)"/);
      expect(file.text, file.path).not.toMatch(/console\.|Logger/);
    }
    const users = files.filter((f) => !f.path.startsWith('onboarding/') && imports(f.text).some((s) => /\/onboarding\//.test(s)));
    expect(users.map((f) => f.path)).toEqual(['app.module.ts']);
  });
});

describe('abertura de conta do cliente', () => {
  it('fora do próprio módulo, só abertura de conta, mudança de estado, contrapartida, crédito e transferência do PaymentExecution são usados', () => {
    const users = files.filter((f) => !f.path.startsWith('payment-execution/') && imports(f.text).some((s) => /payment-execution\/adapters/.test(s)));
    expect(users.map((f) => f.path).sort()).toEqual([
      'bank-account/adapters/prisma-account-statement.reader.ts',
      'bank-account/adapters/prisma-bank-account.store.ts',
      'bank-account/adapters/prisma-educational-credit.store.ts',
      'onboarding/adapters/prisma-onboarding.store.ts',
      'pix-automatic/adapters/prisma-pix-automatic-execution.store.ts',
      'pix-payment/adapters/prisma-pix-payment.store.ts',
      'workspace-preparation/adapters/prisma-workspace-preparation.store.ts',
    ]);
    const uses = users.flatMap((f) => [...f.text.matchAll(/import \{([^}]+)\} from '[^']*payment-execution\/adapters[^']*'/g)].map((m) => m[1]?.trim()));
    expect(uses.flatMap((u) => (u ?? '').split(',').map((x) => x.trim())).sort()).toEqual([
      'changeAccountStatus', 'creditWithin', 'creditWithin', 'creditWithin', 'ensureContraAccount', 'ensureContraAccount', 'ensureContraAccount', 'openCustomerAccount', 'openCustomerAccount',
      'operationExistsWithin', 'readAccountEntries', 'readCustomerAccount', 'readCustomerAccount', 'transferWithin', 'transferWithin',
    ]);
  });
});

describe('arquitetura da conta do cliente', () => {
  const module = files.filter((f) => f.path.startsWith('bank-account/'));

  it('domínio e aplicação não importam NestJS, Prisma, Node, HTTP nem adaptadores', () => {
    const inner = module.filter((f) => /^bank-account\/(domain|application)\//.test(f.path));
    expect(inner.length).toBeGreaterThan(0);
    for (const file of inner) {
      for (const spec of imports(file.text)) {
        // Mesma camada (`./x.js` ou `./x.service.js`), domínio do módulo, o tipo de acesso confirmado e a porta de consulta educacional.
        expect(spec, file.path).toMatch(/^\.\.\/domain\/|^\.\/[a-z-]+(\.[a-z]+)?\.js$|^\.\.\/\.\.\/identity\/domain\/workspace-access\.js$|^\.\.\/\.\.\/simulation-clock\/domain\/calendar-period\.js$|^\.\.\/\.\.\/education\/application\/defect-switch\.js$/);
      }
    }
  });

  it('não escreve saldos nem contas diretamente, não registra logs; só a raiz o compõe', () => {
    for (const file of module) {
      expect(file.text, file.path).not.toMatch(FINANCIAL_WRITE);
      expect(file.text, file.path).not.toMatch(/console\.|Logger|balance_cents|balanceCents/);
    }
    const users = files.filter((f) => !f.path.startsWith('bank-account/') && imports(f.text).some((s) => /\/bank-account\//.test(s)));
    expect(users.map((f) => f.path)).toEqual(['app.module.ts']);
  });
});

describe('arquitetura das chaves PIX', () => {
  const module = files.filter((f) => f.path.startsWith('pix-key/'));

  it('domínio e aplicação não importam NestJS, Prisma, HTTP nem adaptadores', () => {
    const inner = module.filter((f) => /^pix-key\/(domain|application)\//.test(f.path));
    expect(inner.length).toBeGreaterThan(1);
    for (const file of inner) {
      for (const spec of imports(file.text)) {
        // Mesma camada, domínio do módulo, o tipo de acesso confirmado e o hash do Node para a impressão digital do pedido.
        expect(spec, file.path).toMatch(/^\.\.\/domain\/|^\.\/[a-z-]+(\.[a-z]+)?\.js$|^\.\.\/\.\.\/identity\/domain\/(workspace-access|email)\.js$|^node:crypto$/);
      }
    }
  });

  it('não toca saldos, contas, operações nem ledger, e não registra logs', () => {
    for (const file of module) {
      expect(file.text, file.path).not.toMatch(FINANCIAL_WRITE);
      expect(file.text, file.path).not.toMatch(/console\.|Logger|balance_cents|balanceCents|ledger_entry|payment_operation|payment-execution/);
    }
  });

  it('só a raiz compõe o módulo; o contrato HTTP lê apenas as constantes do domínio', () => {
    const users = files.filter((f) => !f.path.startsWith('pix-key/') && imports(f.text).some((s) => /\/pix-key\//.test(s)));
    expect(users.map((f) => f.path).sort()).toEqual(['app.module.ts', 'br-code/adapters/prisma-br-code.store.ts', 'br-code/application/br-code.service.ts', 'br-code/domain/br-code.ts', 'http/openapi.ts', 'pix-automatic/domain/authorization.ts', 'pix-payment/adapters/prisma-pix-payment.store.ts', 'pix-payment/application/pix-payment.service.ts', 'pix-payment/domain/pix-payment.ts']);
    // Fora da raiz, só o domínio das chaves (tipos e normalização).
    for (const user of users.filter((f) => f.path !== 'app.module.ts')) {
      expect(imports(user.text).filter((s) => s.includes('pix-key')), user.path).toEqual([user.path.startsWith('http/') ? '../pix-key/domain/pix-key.js' : '../../pix-key/domain/pix-key.js']);
    }
  });
});

describe('arquitetura do pagamento PIX', () => {
  const module = files.filter((f) => f.path.startsWith('pix-payment/'));

  it('domínio e aplicação não importam NestJS, Prisma, HTTP nem adaptadores', () => {
    const inner = module.filter((f) => /^pix-payment\/(domain|application)\//.test(f.path));
    expect(inner.length).toBeGreaterThan(1);
    for (const file of inner) {
      for (const spec of imports(file.text)) {
        // Desde a DEV-049, a aplicação interpreta o BR Code pelo codec puro (só o domínio do BR Code); também a porta de consulta educacional.
        expect(spec, file.path).toMatch(/^\.\.\/domain\/|^\.\/[a-z-]+(\.[a-z]+)?\.js$|^\.\.\/\.\.\/identity\/domain\/workspace-access\.js$|^\.\.\/\.\.\/pix-key\/domain\/pix-key\.js$|^\.\.\/\.\.\/simulation-clock\/domain\/calendar-period\.js$|^\.\.\/\.\.\/br-code\/domain\/br-code\.js$|^node:crypto$|^\.\.\/\.\.\/education\/application\/defect-switch\.js$/);
      }
    }
  });

  it('movimenta só pelo PaymentExecution (transferWithin), sem escrever saldo, operação ou ledger, e sem logs', () => {
    for (const file of module) {
      expect(file.text, file.path).not.toMatch(FINANCIAL_WRITE);
      expect(file.text, file.path).not.toMatch(/console\.|Logger|balance_cents|balanceCents/);
    }
    const adapter = module.find((f) => f.path === 'pix-payment/adapters/prisma-pix-payment.store.ts');
    const fromCore = imports(adapter?.text ?? '').filter((s) => s.includes('payment-execution'));
    expect(fromCore.sort()).toEqual(['../../payment-execution/adapters/prisma-payment-execution.store.js', '../../payment-execution/domain/errors.js']);
    expect(adapter?.text).toMatch(/import \{ transferWithin \} from '\.\.\/\.\.\/payment-execution\/adapters\/prisma-payment-execution\.store\.js'/);
  });

  it('só a raiz compõe o módulo; o contrato HTTP lê apenas as constantes do domínio; o BR Code reusa a resolução da prévia', () => {
    const users = files.filter((f) => !f.path.startsWith('pix-payment/') && imports(f.text).some((s) => /\/pix-payment\//.test(s)));
    expect(users.map((f) => f.path).sort()).toEqual([
      'app.module.ts', 'br-code/application/br-code.service.ts', 'br-code/br-code.module.ts', 'br-code/domain/br-code.ts', 'http/openapi.ts',
      'notifications/application/notification.service.ts',
      'pix-automatic/application/pix-automatic-authorization.service.ts', 'pix-automatic/application/pix-automatic-occurrence.service.ts',
      'pix-automatic/domain/authorization.ts', 'pix-automatic/domain/occurrence.ts',
    ]);
    // O PIX Automático (DEV-054, DEV-055) usa só o formato de valor e a apresentação mascarada das partes.
    const automatic = ['pix-automatic/application/pix-automatic-authorization.service.ts', 'pix-automatic/application/pix-automatic-occurrence.service.ts', 'pix-automatic/domain/authorization.ts', 'pix-automatic/domain/occurrence.ts'];
    for (const path of automatic) {
      expect(imports(files.find((f) => f.path === path)?.text ?? '').filter((s) => s.includes('pix-payment')), path).toEqual(['../../pix-payment/domain/pix-payment.js']);
    }
    const brCode = (path: string) => imports(files.find((f) => f.path === path)?.text ?? '').filter((s) => s.includes('pix-payment')).sort();
    expect(brCode('br-code/domain/br-code.ts')).toEqual(['../../pix-payment/domain/pix-payment.js']);
    expect(brCode('br-code/application/br-code.service.ts')).toEqual(['../../pix-payment/application/pix-payment.service.js', '../../pix-payment/domain/pix-payment.js']);
    expect(brCode('br-code/br-code.module.ts')).toEqual(['../pix-payment/adapters/prisma-pix-payment.store.js']);
    expect(files.find((f) => f.path === 'br-code/application/br-code.service.ts')?.text).toMatch(/import type \{ PreviewResult, RecipientData \} from '\.\.\/\.\.\/pix-payment\/application\/pix-payment\.service\.js'/);
  });
});

describe('arquitetura do PIX Automático (DEV-054 a DEV-057)', () => {
  const module = files.filter((f) => f.path.startsWith('pix-automatic/'));

  it('encontra os arquivos do módulo (sanidade do teste)', () => {
    expect(module.map((f) => f.path).sort()).toEqual([
      'pix-automatic/adapters/cycle-requests.ts',
      'pix-automatic/adapters/prisma-pix-automatic-authorization.store.ts',
      'pix-automatic/adapters/prisma-pix-automatic-execution.store.ts',
      'pix-automatic/adapters/prisma-pix-automatic-occurrence.store.ts',
      'pix-automatic/adapters/prisma-pix-automatic-processing.store.ts',
      'pix-automatic/adapters/prisma-worker-backlog.reader.ts',
      'pix-automatic/adapters/transaction-checks.ts',
      'pix-automatic/application/occurrence-planning.ts',
      'pix-automatic/application/pix-automatic-authorization.service.ts',
      'pix-automatic/application/pix-automatic-occurrence.service.ts',
      'pix-automatic/application/pix-automatic-processing.service.ts',
      'pix-automatic/domain/authorization.ts',
      'pix-automatic/domain/execution.ts',
      'pix-automatic/domain/occurrence.ts',
      'pix-automatic/domain/processing.ts',
      'pix-automatic/domain/recovery.ts',
      'pix-automatic/http/pix-automatic-authorization.controller.ts',
      'pix-automatic/http/pix-automatic-occurrence.controller.ts',
      'pix-automatic/pix-automatic.module.ts',
      'pix-automatic/worker/heartbeat.ts',
      'pix-automatic/worker/run-worker.ts',
    ]);
  });

  it('domínio e aplicação não importam NestJS, Prisma, HTTP nem adaptadores, e não leem o relógio real', () => {
    for (const file of module.filter((f) => /^pix-automatic\/(domain|application)\//.test(f.path))) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).toMatch(
          /^\.\.\/domain\/|^\.\/pix-automatic-(authorization|occurrence)\.service\.js$|^\.\/occurrence-planning\.js$|^\.\.\/\.\.\/education\/application\/defect-switch\.js$|^\.\/(authorization|occurrence)\.js$|^\.\.\/\.\.\/identity\/domain\/workspace-access\.js$|^\.\.\/\.\.\/pix-key\/domain\/pix-key\.js$|^\.\.\/\.\.\/pix-payment\/domain\/pix-payment\.js$|^\.\.\/\.\.\/simulation-clock\/domain\/business-date\.js$|^\.\.\/\.\.\/shared\/failure-class\.js$|^node:crypto$/,
        );
      }
      expect(file.text, file.path).not.toMatch(/new Date\(\)|Date\.now|console\.|Logger/);
    }
  });

  it('nenhuma escrita direta em conta, operação ou ledger; só o executor (DEV-057) usa o PaymentExecution, e só transferWithin e seus erros', () => {
    const executor = 'pix-automatic/adapters/prisma-pix-automatic-execution.store.ts';
    for (const file of module) {
      expect(file.text, file.path).not.toMatch(FINANCIAL_WRITE);
      expect(file.text, file.path).not.toMatch(/balance_cents|balanceCents|ledger_entry|payment_operation/);
      // Só a porta de consulta, como tipo, na aplicação; a composição injeta (DEV-081).
      const outside = imports(file.text).filter((s) => !/education\/application\/defect-switch\.js$/.test(s));
      expect(outside.join(' '), file.path).not.toMatch(/reconciliation|education|authentication|administration/);
      if (imports(file.text).length !== outside.length) {
        expect(/^pix-automatic\/(application\/|pix-automatic\.module\.ts$)/.test(file.path), file.path).toBe(true);
        if (file.path.startsWith('pix-automatic/application/')) {
          expect(file.text, file.path).toMatch(/import type \{ DefectSwitch \} from '\.\.\/\.\.\/education\/application\/defect-switch\.js'/);
        }
      }
      const core = imports(file.text).filter((s) => s.includes('payment-execution'));
      expect(core.sort(), file.path).toEqual(file.path === executor ? ['../../payment-execution/adapters/prisma-payment-execution.store.js', '../../payment-execution/domain/errors.js'] : []);
    }
    const text = module.find((f) => f.path === executor)?.text ?? '';
    // DEV-058: a consulta somente leitura da operação derivada detecta estado incoerente antes do núcleo.
    expect(text).toMatch(/import \{ operationExistsWithin, transferWithin \} from '\.\.\/\.\.\/payment-execution\/adapters\/prisma-payment-execution\.store\.js'/);
    expect(text).toMatch(/import \{ PaymentExecutionError \} from '\.\.\/\.\.\/payment-execution\/domain\/errors\.js'/);
  });

  it('execução (DEV-057): ordem de travas igual à do cancelamento, fencing antes do núcleo, recusa desfeita pelo savepoint', () => {
    const adapter = module.find((f) => f.path.endsWith('prisma-pix-automatic-execution.store.ts'))?.text ?? '';
    const commit = adapter.slice(adapter.indexOf('private async commit('), adapter.indexOf('private async reject('));
    const order = ['lockWorkspaceUse(', 'lockClockShared(', 'todayIn(', 'FOR SHARE OF a', 'FOR UPDATE`;', '"lease_expires_at" > clock_timestamp()', 'decideExecution(', 'operationExistsWithin(', 'SAVEPOINT pix_automatic_execution', 'transferWithin(', 'ROLLBACK TO SAVEPOINT pix_automatic_execution', "'COMPLETED'"];
    const positions = order.map((marker) => commit.indexOf(marker));
    expect(positions.every((p) => p > 0), positions.join(',')).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(commit).toMatch(/"fencing_token" = \$\{claim\.fencingToken\}/);
    expect(commit).toMatch(/const operationKey = executionOperationKey\(claim\.occurrenceId\)/);
    expect(commit).toMatch(/set_config\('lock_timeout'/);
    expect(commit).not.toMatch(/modality/);
    expect(adapter).not.toMatch(/console\.|Logger|randomUUID|Math\.random/);
  });

  it('só a raiz compõe o módulo; o relógio usa apenas a expiração e a sincronização dos adaptadores; o contrato HTTP lê só constantes do domínio', () => {
    const users = files.filter((f) => !f.path.startsWith('pix-automatic/') && imports(f.text).some((s) => /\/pix-automatic\//.test(s)));
    expect(users.map((f) => f.path).sort()).toEqual(['app.module.ts', 'config/worker-config.ts', 'http/openapi.ts', 'simulation-clock/adapters/prisma-simulation-clock.store.ts', 'simulation-clock/simulation-clock.module.ts', 'worker-healthcheck.ts', 'worker.ts']);
    // A composição do relógio usa só a consulta da geração (DEV-081).
    expect(imports(files.find((f) => f.path === 'simulation-clock/simulation-clock.module.ts')?.text ?? '').filter((s) => s.includes('pix-automatic'))).toEqual(['../pix-automatic/application/occurrence-planning.js']);
    // A configuração do worker só lê o tipo da política de recuperação (DEV-058, D58).
    expect(imports(files.find((f) => f.path === 'config/worker-config.ts')?.text ?? '').filter((s) => s.includes('pix-automatic'))).toEqual(['../pix-automatic/domain/recovery.js']);
    const clock = files.find((f) => f.path === 'simulation-clock/adapters/prisma-simulation-clock.store.ts')?.text ?? '';
    expect(clock).toMatch(/import \{ expireAuthorizationsWithin \} from '\.\.\/\.\.\/pix-automatic\/adapters\/prisma-pix-automatic-authorization\.store\.js'/);
    expect(clock).toMatch(/import \{ syncOccurrencesWithin \} from '\.\.\/\.\.\/pix-automatic\/adapters\/prisma-pix-automatic-occurrence\.store\.js'/);
    expect(imports(files.find((f) => f.path === 'http/openapi.ts')?.text ?? '').filter((s) => s.includes('pix-automatic'))).toEqual(['../pix-automatic/domain/authorization.js', '../pix-automatic/domain/execution.js', '../pix-automatic/domain/occurrence.js', '../pix-automatic/domain/recovery.js']);
  });

  it('worker (DEV-056): laço sem NestJS, Prisma nem HTTP; entrada com composição manual dos mesmos adaptadores, sem porta', () => {
    for (const file of module.filter((f) => f.path.startsWith('pix-automatic/worker/'))) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).toMatch(/^node:(crypto|fs|os|path|timers\/promises)$|^\.\.\/application\/pix-automatic-processing\.service\.js$|^\.\.\/\.\.\/observability\/(log|metrics)\.js$/);
      }
    }
    const worker = files.find((f) => f.path === 'worker.ts')?.text ?? '';
    expect(imports(worker).filter((s) => /@nestjs|express|node:http|http\//.test(s))).toEqual([]);
    expect(worker).not.toMatch(/\.listen\(|createServer/);
    expect(worker).toMatch(/new PrismaPixAutomaticProcessingStore\(/);
    expect(worker).toMatch(/new PrismaPixAutomaticExecutor\(prisma\.client, config\.recovery\)/);
    expect(worker).toMatch(/windowSeconds: config\.recovery\.windowSeconds/);
    expect(worker).toMatch(/process\.once\('SIGTERM'/);
    // O processamento usa a mesma sincronização da varredura e do relógio (sem duplicar regra).
    const processing = module.find((f) => f.path.endsWith('prisma-pix-automatic-processing.store.ts'))?.text ?? '';
    expect(processing).toMatch(/import \{ syncOccurrencesWithin \} from '\.\/prisma-pix-automatic-occurrence\.store\.js'/);
  });

  it('reivindicação (DEV-056): uso do workspace, pausa e relógio antes das linhas; SKIP LOCKED; nova reivindicação só se livre', () => {
    const adapter = module.find((f) => f.path.endsWith('prisma-pix-automatic-processing.store.ts'))?.text ?? '';
    const processable = adapter.slice(adapter.indexOf('async function processableIn('));
    expect(processable.indexOf('lockWorkspaceUse(')).toBeLessThan(processable.indexOf('lockPauseShared('));
    const claim = adapter.slice(adapter.indexOf('  claim(workspaceId'));
    expect(claim.indexOf('processableIn(')).toBeLessThan(claim.indexOf('lockClockShared('));
    expect(claim.indexOf('lockClockShared(')).toBeLessThan(claim.indexOf('FOR UPDATE OF o SKIP LOCKED'));
    expect(claim).toMatch(/WHERE "pix_automatic_claim"\."released_at" IS NOT NULL OR "pix_automatic_claim"\."lease_expires_at" <= clock_timestamp\(\)/);
    const release = adapter.slice(adapter.indexOf('async release('), adapter.indexOf('async renew('));
    expect(release).toMatch(/"fencing_token" = \$\{claim\.fencingToken\} AND "released_at" IS NULL/);
    const pause = adapter.slice(adapter.indexOf('  setPaused('));
    expect(pause.indexOf('facilitatorIn(')).toBeLessThan(pause.indexOf('lockPauseExclusive('));
    // O lease segue o tempo real do banco, nunca a data simulada.
    expect(adapter).not.toMatch(/lease_expires_at"?\s*[<>=]+\s*\$\{|business_date/);
  });

  it('a trava do relógio vem antes das linhas: compartilhada nas decisões e na solicitação, exclusiva na mudança do relógio', () => {
    const adapter = module.find((f) => f.path.endsWith('prisma-pix-automatic-authorization.store.ts'))?.text ?? '';
    for (const method of ['createIn', 'decideIn']) {
      const body = adapter.slice(adapter.indexOf(`private ${method}(`));
      expect(body.indexOf('lockClockShared('), method).toBeGreaterThan(0);
      expect(body.indexOf('lockClockShared('), method).toBeLessThan(body.search(/FOR (UPDATE|SHARE)/));
    }
    const clock = files.find((f) => f.path === 'simulation-clock/adapters/prisma-simulation-clock.store.ts')?.text ?? '';
    expect(clock.indexOf('lockClockExclusive(')).toBeGreaterThan(0);
    expect(clock.indexOf('lockClockExclusive(')).toBeLessThan(clock.indexOf('expireAuthorizationsWithin(tx'));
  });

  it('ocorrências (DEV-055): trava do relógio antes das linhas no ajuste e na varredura; no relógio, gerar antes de expirar (D46)', () => {
    const adapter = module.find((f) => f.path.endsWith('prisma-pix-automatic-occurrence.store.ts'))?.text ?? '';
    const adjust = adapter.slice(adapter.indexOf('private adjustIn('));
    expect(adjust.indexOf('lockClockShared(')).toBeGreaterThan(0);
    expect(adjust.indexOf('lockClockShared(')).toBeLessThan(adjust.search(/FOR UPDATE/));
    const rescan = adapter.slice(adapter.indexOf('private rescanIn('));
    expect(rescan.indexOf('lockClockShared(')).toBeGreaterThan(0);
    expect(rescan.indexOf('lockClockShared(')).toBeLessThan(rescan.indexOf('syncOccurrencesWithin('));
    const clock = files.find((f) => f.path === 'simulation-clock/adapters/prisma-simulation-clock.store.ts')?.text ?? '';
    expect(clock.indexOf('lockClockExclusive(')).toBeLessThan(clock.indexOf('syncOccurrencesWithin(tx'));
    expect(clock.indexOf('syncOccurrencesWithin(tx')).toBeLessThan(clock.indexOf('expireAuthorizationsWithin(tx'));
    // Nenhum caminho até PROCESSING; resultados (COMPLETED, REJECTED) só pelo executor da DEV-057.
    for (const file of module.filter((f) => f.path.includes('/adapters/'))) {
      expect(file.text, file.path).not.toMatch(/'PROCESSING'/);
      if (!file.path.endsWith('prisma-pix-automatic-execution.store.ts')) {
        expect(file.text, file.path).not.toMatch(/'COMPLETED'|"status" = 'REJECTED'.*occurrence/);
      }
    }
  });
});

describe('arquitetura do BR Code', () => {
  const module = files.filter((f) => f.path.startsWith('br-code/'));

  it('domínio puro: só as chaves e o formato de valor; aplicação só portas, tipos de acesso e da prévia', () => {
    expect(module.length).toBe(5);
    for (const file of module.filter((f) => f.path.startsWith('br-code/domain/'))) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).toMatch(/^\.\.\/\.\.\/pix-key\/domain\/pix-key\.js$|^\.\.\/\.\.\/pix-payment\/domain\/pix-payment\.js$/);
      }
    }
    for (const file of module.filter((f) => f.path.startsWith('br-code/application/'))) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).toMatch(/^\.\.\/domain\/|^\.\.\/\.\.\/identity\/domain\/workspace-access\.js$|^\.\.\/\.\.\/pix-key\/domain\/pix-key\.js$|^\.\.\/\.\.\/pix-payment\/(domain\/pix-payment|application\/pix-payment\.service)\.js$|^\.\.\/\.\.\/education\/application\/defect-switch\.js$/);
      }
    }
  });

  it('porta de consulta educacional só na aplicação, no adaptador HTTP (status da resposta) e na composição do módulo', () => {
    const users = module.filter((f) => imports(f.text).some((s) => /\/education\//.test(s))).map((f) => f.path).sort();
    expect(users).toEqual(['br-code/application/br-code.service.ts', 'br-code/br-code.module.ts', 'br-code/http/br-code.controller.ts']);
    for (const file of module) {
      for (const spec of imports(file.text).filter((s) => /\/education\//.test(s))) {
        expect(spec, file.path).toMatch(/\/education\/application\/defect-switch\.js$/);
      }
    }
  });

  it('somente leitura e sem rede: nenhuma escrita em tabela, saldo ou ledger, nenhuma chamada externa nem log', () => {
    for (const file of module) {
      expect(file.text, file.path).not.toMatch(FINANCIAL_WRITE);
      expect(file.text, file.path).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b|\$executeRaw|\.(create|update|upsert|delete)(Many)?\(|\$transaction/);
      expect(file.text, file.path).not.toMatch(/console\.|Logger|fetch\(|node:(http|https|net|dns|tls)|new URL\(|payment-execution/);
    }
  });

  it('só a raiz compõe o módulo; o pagamento PIX usa apenas o codec do domínio (DEV-049)', () => {
    const users = files.filter((f) => !f.path.startsWith('br-code/') && imports(f.text).some((s) => /\/br-code\//.test(s)));
    expect(users.map((f) => f.path).sort()).toEqual(['app.module.ts', 'pix-payment/application/pix-payment.service.ts', 'pix-payment/http/pix-payment.controller.ts']);
    for (const user of users.filter((f) => f.path.startsWith('pix-payment/'))) {
      expect(imports(user.text).filter((s) => s.includes('br-code')), user.path).toEqual(['../../br-code/domain/br-code.js']);
    }
  });
});

describe('arquitetura dos logs (DEV-046)', () => {
  it('nenhum arquivo usa console nem o Logger do NestJS: os logs passam pelo log estruturado', () => {
    expect(files.filter((f) => /console\.|\bLogger\b/.test(f.text)).map((f) => f.path)).toEqual([]);
  });

  it('só o adaptador escreve na saída padrão, além da linha de comando do operador (interface, não log)', () => {
    const writers = files.filter((f) => /process\.(stdout|stderr)/.test(f.text)).map((f) => f.path).sort();
    expect(writers).toEqual(['admin.ts', 'observability/json-log.ts']);
  });

  it('só a raiz, a fronteira HTTP, a guarda de acesso e o health usam o log; os módulos de domínio, não', () => {
    const users = files
      .filter((f) => !f.path.startsWith('observability/') && imports(f.text).some((s) => /\/observability\/(log|json-log|nest-log|observability\.module)\.js$/.test(s)))
      .map((f) => f.path)
      .sort();
    expect(users).toEqual([
      'app.module.ts', 'config/app-config.ts', 'config/worker-config.ts', 'health/health.service.ts', 'http/access-log.ts', 'http/configure-http.ts',
      'http/problem.filter.ts', 'main.ts', 'pix-automatic/worker/run-worker.ts', 'start-telemetry.ts', 'telemetry-worker.ts', 'telemetry.ts', 'worker.ts',
    ]);
  });

  it('spans (DEV-047): domínio e aplicação nunca usam a telemetria; só adaptadores, rotas, a guarda e o preload', () => {
    const users = files.filter((f) => imports(f.text).some((s) => /\/observability\/tracing\.js$|^@opentelemetry\//.test(s)) && !f.path.startsWith('observability/')).map((f) => f.path).sort();
    expect(users).toEqual([
      'access/http/access.guard.ts', 'authentication/http/authentication.controller.ts', 'br-code/http/br-code.controller.ts', 'http/access-log.ts',
      'notifications/adapters/prisma-notification.store.ts', 'notifications/adapters/prisma-outbox-delivery.store.ts',
      'payment-execution/adapters/prisma-payment-execution.store.ts', 'pix-automatic/adapters/prisma-pix-automatic-authorization.store.ts',
      'pix-automatic/adapters/prisma-pix-automatic-execution.store.ts', 'pix-automatic/adapters/prisma-pix-automatic-occurrence.store.ts',
      'pix-automatic/adapters/prisma-pix-automatic-processing.store.ts',
      'pix-payment/adapters/prisma-pix-payment.store.ts', 'reconciliation/adapters/prisma-integrity.store.ts', 'start-telemetry.ts',
      'workspace-reset/adapters/prisma-workspace-reset.store.ts',
    ]);
    expect(users.filter((p) => /\/(domain|application)\//.test(p))).toEqual([]);
  });

  it('só o preload inicia o SDK, registra instrumentações e cria exporter', () => {
    const sdk = files.filter((f) => imports(f.text).some((s) => /^@opentelemetry\/(sdk-|exporter-|instrumentation|context-async-hooks|resources|core)/.test(s))).map((f) => f.path).sort();
    expect(sdk).toEqual(['observability/attribute-filter.ts', 'start-telemetry.ts']);
  });

  it('métricas (DEV-063): domínio e aplicação nunca medem; só adaptadores, a fronteira HTTP, o laço do worker e o preload', () => {
    const users = files.filter((f) => imports(f.text).some((s) => /\/observability\/metrics\.js$/.test(s))).map((f) => f.path).sort();
    expect(users).toEqual([
      'bank-account/adapters/prisma-educational-credit.store.ts', 'http/access-log.ts', 'notifications/adapters/prisma-outbox-delivery.store.ts',
      'pix-automatic/adapters/prisma-pix-automatic-execution.store.ts', 'pix-automatic/adapters/prisma-worker-backlog.reader.ts',
      'pix-automatic/worker/run-worker.ts', 'pix-payment/adapters/prisma-pix-payment.store.ts', 'start-telemetry.ts', 'worker.ts',
      'workspace-preparation/adapters/prisma-workspace-preparation.store.ts', 'workspace-reset/adapters/prisma-workspace-reset.store.ts',
    ]);
    // O núcleo financeiro só é observado pelos chamadores, nunca instrumentado nem alterado.
    expect(users.filter((p) => /\/(domain|application)\/|payment-execution\//.test(p))).toEqual([]);
  });

  it('a anotação de resultado só é usada pelos controllers (pasta http) e pela guarda de acesso', () => {
    const users = files.filter((f) => imports(f.text).some((s) => /\/access-log\.js$/.test(s))).map((f) => f.path).sort();
    expect(users.every((p) => p.startsWith('http/') || /\/http\//.test(p))).toBe(true);
  });

  it('o log estruturado não depende de módulos da aplicação', () => {
    for (const file of files.filter((f) => f.path.startsWith('observability/'))) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).toMatch(/^\.\/|^@nestjs\/common$|^@opentelemetry\/(api|sdk-trace)$/);
      }
    }
  });
});

describe('arquitetura das notificações e da outbox (DEV-059)', () => {
  const module = files.filter((f) => f.path.startsWith('notifications/'));

  it('encontra os arquivos do módulo (sanidade do teste)', () => {
    expect(module.map((f) => f.path).sort()).toEqual([
      'notifications/adapters/insert-outbox-event.ts',
      'notifications/adapters/prisma-notification.store.ts',
      'notifications/adapters/prisma-outbox-delivery.store.ts',
      'notifications/application/notification.service.ts',
      'notifications/application/outbox-delivery.service.ts',
      'notifications/domain/delivery.ts',
      'notifications/domain/events.ts',
      'notifications/http/notification.controller.ts',
      'notifications/notifications.module.ts',
    ]);
  });

  it('domínio e aplicação sem NestJS, Prisma, HTTP, adaptadores ou relógio real', () => {
    for (const file of module.filter((f) => /^notifications\/(domain|application)\//.test(f.path))) {
      for (const spec of imports(file.text)) {
        expect(spec, file.path).toMatch(/^\.\.\/domain\/|^\.\/[a-z-]+\.js$|^\.\.\/\.\.\/shared\/failure-class\.js$|^\.\.\/\.\.\/identity\/domain\/workspace-access\.js$|^\.\.\/\.\.\/pix-payment\/domain\/pix-payment\.js$/);
      }
      expect(file.text, file.path).not.toMatch(/new Date\(\)|Date\.now|console\.|Logger/);
    }
  });

  it('nada no módulo escreve saldo, ledger, operação ou estado de domínio; evento nunca vira comando de pagamento', () => {
    for (const file of module) {
      expect(file.text, file.path).not.toMatch(FINANCIAL_WRITE);
      expect(file.text, file.path).not.toMatch(/balance_cents|ledger_entry|payment_operation|UPDATE "pix_automatic|INSERT INTO "pix_automatic/);
      expect(imports(file.text).join(' '), file.path).not.toMatch(/payment-execution|pix-automatic|reconciliation|education/);
    }
    // Na tabela de eventos, a entrega só muda o estado da entrega.
    const delivery = module.find((f) => f.path.endsWith('prisma-outbox-delivery.store.ts'))?.text ?? '';
    expect([...delivery.matchAll(/UPDATE "([a-z_]+)"/g)].map((m) => m[1])).toEqual(['outbox_event', 'outbox_event', 'outbox_event']);
    expect(delivery).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(delivery).toMatch(/ON CONFLICT \("event_id", "identity_id"\) DO NOTHING/);
  });

  it('só os adaptadores do PIX Automático gravam eventos, e só por insertOutboxEvent; só a raiz e o worker compõem o módulo', () => {
    const users = files.filter((f) => !f.path.startsWith('notifications/') && imports(f.text).some((s) => /\/notifications\//.test(s)));
    expect(users.map((f) => f.path).sort()).toEqual([
      'app.module.ts', 'config/worker-config.ts', 'http/openapi.ts',
      'pix-automatic/adapters/prisma-pix-automatic-authorization.store.ts', 'pix-automatic/adapters/prisma-pix-automatic-execution.store.ts',
      'pix-automatic/adapters/prisma-pix-automatic-occurrence.store.ts', 'worker.ts',
    ]);
    for (const user of users.filter((f) => f.path.startsWith('pix-automatic/'))) {
      expect(imports(user.text).filter((s) => s.includes('notifications')).sort(), user.path).toEqual(
        user.path.endsWith('execution.store.ts')
          ? ['../../notifications/adapters/insert-outbox-event.js', '../../notifications/domain/events.js']
          : ['../../notifications/adapters/insert-outbox-event.js'],
      );
    }
    expect(files.filter((f) => /INSERT INTO "outbox_event"/.test(f.text)).map((f) => f.path)).toEqual(['notifications/adapters/insert-outbox-event.ts']);
    expect(files.filter((f) => /INSERT INTO "notification"/.test(f.text)).map((f) => f.path)).toEqual(['notifications/adapters/prisma-outbox-delivery.store.ts']);
  });

  it('suspensão técnica (D63): o registro da falha no executor não grava evento', () => {
    const executor = files.find((f) => f.path === 'pix-automatic/adapters/prisma-pix-automatic-execution.store.ts')?.text ?? '';
    const recordFailure = executor.slice(executor.indexOf('private async recordFailure('), executor.indexOf('private async guard<'));
    expect(recordFailure.length).toBeGreaterThan(0);
    expect(recordFailure).not.toMatch(/insertOutboxEvent/);
    const processing = files.find((f) => f.path === 'pix-automatic/adapters/prisma-pix-automatic-processing.store.ts')?.text ?? '';
    expect(processing).not.toMatch(/insertOutboxEvent/);
  });

  it('a classificação de falhas é compartilhada, sem dependências', () => {
    const shared = files.find((f) => f.path === 'shared/failure-class.ts')?.text ?? '';
    expect(imports(shared)).toEqual([]);
  });
});
