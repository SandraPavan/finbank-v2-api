// Linha de comando do operador para reconciliar e liberar (DEV-044): processo real, dono do banco, PostgreSQL real.
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { type AuthHarness, authHarness } from '../authentication/support.js';
import { integrityKit, JUSTIFICATION } from './support.js';

const OUT = resolve('node_modules/.cache/finbank-integrity-cli-test');

interface Run {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

describe('linha de comando: reconciliar e liberar (PostgreSQL real)', () => {
  let h: AuthHarness;
  let kit: ReturnType<typeof integrityKit>;

  beforeAll(async () => {
    h = await authHarness();
    kit = integrityKit(h);
    rmSync(OUT, { recursive: true, force: true });
    await promisify(execFile)(resolve('node_modules/.bin/tsc'), ['-p', 'tsconfig.build.json', '--outDir', OUT]);
    mkdirSync(OUT, { recursive: true });
    writeFileSync(`${OUT}/package.json`, '{"type":"module"}');
  });

  afterAll(async () => {
    rmSync(OUT, { recursive: true, force: true });
    await h?.close();
  });

  function cli(args: string[]): Promise<Run> {
    return new Promise((done) => {
      const child = spawn(process.execPath, [`${OUT}/admin.js`, ...args], { env: { ...process.env, DATABASE_URL: inject('databaseUrl') } });
      let out = '';
      let err = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (err += d.toString()));
      child.on('close', (code) => done({ code, out, err }));
      child.stdin.end('');
    });
  }

  it('reconcilia, lista, recusa a liberação com divergência e libera depois de consistente, sem dados pessoais', async () => {
    const c = await kit.classroom();
    const alias = c.payer.person.alias ?? '';
    const clean = await cli(['reconcile', '--alias', alias]);
    expect([clean.code, clean.err]).toEqual([0, '']);
    expect(clean.out).toMatch(/^reconciliação [0-9a-f-]{36}: consistente\ncontas: 4; operações: \d+\nbloqueios criados: 0\n$/);

    await kit.shiftBalances([[c.payee.accountId, 7n]]);
    const found = await cli(['reconcile', '--alias', alias]);
    expect(found.code).toBe(0);
    expect(found.out).toContain(`- BALANCE_MISMATCH conta ${c.payee.accountId}: saldo 50.07, ledger 50.00, diferença 0.07`);
    expect(found.out).toContain('- WORKSPACE_TOTAL_NONZERO total 0.07');
    expect(found.out).toContain('bloqueios criados: 2');
    const listed = await cli(['integrity', 'list', '--alias', alias]);
    expect(listed.out.trim().split('\n')).toHaveLength(2);
    expect(listed.out).toMatch(/workspace congelado \(WORKSPACE_TOTAL_NONZERO\).*ativo/);

    const refused = await cli(['integrity', 'release', '--alias', alias, '--workspace', '--justification', JUSTIFICATION]);
    expect([refused.code, refused.out]).toEqual([3, '']);
    expect(refused.err).toBe('A nova reconciliação ainda mostra divergência no escopo; o bloqueio foi mantido.\n');
    expect(await kit.activeHolds(c.workspaceId)).toHaveLength(2);

    await kit.shiftBalances([[c.payee.accountId, -7n]]);
    const released = await cli(['integrity', 'release', '--alias', alias, '--workspace', '--justification', JUSTIFICATION]);
    expect([released.code, released.err]).toEqual([0, '']);
    expect(released.out).toMatch(/^bloqueio [0-9a-f-]{36} liberado \(reconciliação [0-9a-f-]{36}, consistente para o escopo\)/);
    const account = await cli(['integrity', 'release', '--alias', alias, '--account', c.payee.accountId, '--justification', JUSTIFICATION]);
    expect(account.code).toBe(0);
    expect(await kit.activeHolds(c.workspaceId)).toEqual([]);
    expect((await cli(['integrity', 'release', '--alias', alias, '--workspace', '--justification', JUSTIFICATION])).code).toBe(3);

    const audit = await h.db.client.auditRecord.findMany({ where: { workspaceId: c.workspaceId, operation: 'INTEGRITY_HOLD_RELEASE' } });
    expect(audit.map((a) => [a.actorType, a.result]).sort()).toEqual([['OPERATOR', 'CHANGED'], ['OPERATOR', 'CHANGED'], ['OPERATOR', 'UNCHANGED']]);
    for (const run of [clean, found, listed, refused, released, account]) {
      for (const secret of [c.payer.person.email, c.payee.person.email, c.payee.cpf ?? '-', c.key.value]) {
        expect(run.out + run.err).not.toContain(secret);
      }
    }
  });

  it.each([
    [['reconcile']],
    [['reconcile', '--alias', 'a', '--workspace']],
    [['integrity', 'release', '--alias', 'a', '--justification', JUSTIFICATION]],
    [['integrity', 'release', '--alias', 'a', '--workspace', '--account', 'x', '--justification', JUSTIFICATION]],
    [['integrity', 'release', '--alias', 'a', '--workspace']],
    [['integrity', 'list', '--alias', 'a', '--justification', JUSTIFICATION]],
    [['bootstrap', '--alias', 'a', '--email', 'a@b', '--workspace']],
  ])('recusa %j como uso inválido (saída 2), sem tocar o banco', async (args) => {
    const run = await cli(args);
    expect([run.code, run.out]).toEqual([2, '']);
    expect(run.err).toMatch(/^Comando inválido\.\nUso:/);
  });

  it('conta malformada, justificativa curta e turma inexistente: códigos de saída próprios, sem repetir o recebido', async () => {
    const malformed = await cli(['integrity', 'release', '--alias', 'turma-x', '--account', 'conta-ruim', '--justification', JUSTIFICATION]);
    expect([malformed.code, malformed.err]).toEqual([2, 'Entrada inválida.\n']);
    const short = await cli(['integrity', 'release', '--alias', 'turma-x', '--workspace', '--justification', 'curta']);
    expect(short.code).toBe(2);
    expect(short.err).not.toContain('curta');
    const missing = await cli(['reconcile', '--alias', 'turma-inexistente-dev044']);
    expect([missing.code, missing.err]).toEqual([3, 'Workspace não encontrado.\n']);
  });
});
