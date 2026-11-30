-- DEV-044: reconciliação que bloqueia. Evidência de cada execução e bloqueio de integridade por conta ou por workspace,
-- separado do bloqueio do facilitador. Só de inserção, salvo a marcação de liberação, feita pelo operador. Migração aditiva.

-- Motivo de recusa do PIX sob bloqueio de integridade.
ALTER TYPE "pix_payment_rejection" ADD VALUE 'INTEGRITY_HOLD';

-- CreateEnum
CREATE TYPE "reconciliation_purpose" AS ENUM ('CHECK', 'RELEASE');

-- CreateEnum
CREATE TYPE "integrity_hold_scope" AS ENUM ('ACCOUNT', 'WORKSPACE');

-- CreateEnum
CREATE TYPE "integrity_divergence" AS ENUM ('BALANCE_MISMATCH', 'UNBALANCED_OPERATION', 'WORKSPACE_TOTAL_NONZERO');

-- CreateTable
CREATE TABLE "reconciliation_run" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "purpose" "reconciliation_purpose" NOT NULL,
    "actor_type" "audit_actor_type" NOT NULL,
    "actor_identity_id" UUID,
    "consistent" BOOLEAN NOT NULL,
    "account_count" INTEGER NOT NULL,
    "operation_count" INTEGER NOT NULL,
    "divergences" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "reconciliation_run_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "integrity_hold" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "scope" "integrity_hold_scope" NOT NULL,
    "account_id" UUID,
    "reason" "integrity_divergence" NOT NULL,
    "origin_run_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "released_at" TIMESTAMPTZ(3),
    "release_run_id" UUID,
    "release_justification" VARCHAR(400),

    CONSTRAINT "integrity_hold_pkey" PRIMARY KEY ("id")
);

-- Alvo das chaves estrangeiras compostas: execução e bloqueio são sempre do mesmo workspace.
CREATE UNIQUE INDEX "reconciliation_run_workspace_id_id_key" ON "reconciliation_run"("workspace_id", "id");

-- CreateIndex
CREATE INDEX "reconciliation_run_workspace_id_created_at_id_idx" ON "reconciliation_run"("workspace_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "integrity_hold_workspace_id_created_at_id_idx" ON "integrity_hold"("workspace_id", "created_at" DESC, "id" DESC);

-- Um bloqueio ativo por escopo: repetir a reconciliação não duplica (ON CONFLICT decide sob concorrência).
CREATE UNIQUE INDEX "integrity_hold_one_active_account" ON "integrity_hold"("workspace_id", "account_id")
  WHERE "scope" = 'ACCOUNT' AND "released_at" IS NULL;
CREATE UNIQUE INDEX "integrity_hold_one_active_workspace" ON "integrity_hold"("workspace_id")
  WHERE "scope" = 'WORKSPACE' AND "released_at" IS NULL;

-- AddForeignKey
ALTER TABLE "reconciliation_run" ADD CONSTRAINT "reconciliation_run_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "reconciliation_run" ADD CONSTRAINT "reconciliation_run_actor_identity_id_fkey" FOREIGN KEY ("actor_identity_id") REFERENCES "user_identity"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "integrity_hold" ADD CONSTRAINT "integrity_hold_workspace_id_account_id_fkey" FOREIGN KEY ("workspace_id", "account_id") REFERENCES "account"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "integrity_hold" ADD CONSTRAINT "integrity_hold_workspace_id_origin_run_id_fkey" FOREIGN KEY ("workspace_id", "origin_run_id") REFERENCES "reconciliation_run"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "integrity_hold" ADD CONSTRAINT "integrity_hold_workspace_id_release_run_id_fkey" FOREIGN KEY ("workspace_id", "release_run_id") REFERENCES "reconciliation_run"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Execução: operador sem identidade ou identidade (facilitador); contagens não negativas; consistente se e só se não há divergências.
ALTER TABLE "reconciliation_run" ADD CONSTRAINT "reconciliation_run_shape"
  CHECK ("actor_type" IN ('OPERATOR', 'IDENTITY')
     AND ("actor_type" = 'IDENTITY') = ("actor_identity_id" IS NOT NULL)
     AND "account_count" >= 0
     AND "operation_count" >= 0
     AND jsonb_typeof("divergences") = 'array'
     AND "consistent" = (jsonb_array_length("divergences") = 0));

-- Bloqueio: conta só no escopo de conta; o congelamento do workspace vem do total diferente de zero (D18);
-- a liberação traz instante, execução e justificativa (10 a 200 caracteres, sem espaços nas pontas) juntos.
ALTER TABLE "integrity_hold" ADD CONSTRAINT "integrity_hold_shape"
  CHECK (("scope" = 'ACCOUNT') = ("account_id" IS NOT NULL)
     AND ("scope" = 'WORKSPACE') = ("reason" = 'WORKSPACE_TOTAL_NONZERO')
     AND ("released_at" IS NULL) = ("release_run_id" IS NULL)
     AND ("released_at" IS NULL) = ("release_justification" IS NULL)
     AND ("release_justification" IS NULL
          OR (char_length("release_justification") BETWEEN 10 AND 200 AND "release_justification" = btrim("release_justification")))
     AND ("released_at" IS NULL OR "released_at" >= "created_at"));

-- Evidência: nunca muda nem some, também para o dono.
CREATE FUNCTION "reject_reconciliation_run_change"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'evidência de reconciliação imutável' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "reconciliation_run_immutable"
  BEFORE UPDATE OR DELETE ON "reconciliation_run"
  FOR EACH ROW EXECUTE FUNCTION "reject_reconciliation_run_change"();

CREATE TRIGGER "reconciliation_run_no_truncate"
  BEFORE TRUNCATE ON "reconciliation_run"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_reconciliation_run_change"();

-- Bloqueio: nunca some. A única alteração é marcar a liberação uma vez, apontando para uma execução de liberação
-- posterior ao bloqueio que não registrou divergência no escopo liberado (o workspace exige execução consistente).
CREATE FUNCTION "check_integrity_hold_change"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'bloqueio de integridade não pode ser apagado' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."released_at" IS NOT NULL
     OR NEW."released_at" IS NULL
     OR (NEW."id", NEW."workspace_id", NEW."scope", NEW."account_id", NEW."reason", NEW."origin_run_id", NEW."created_at")
        IS DISTINCT FROM (OLD."id", OLD."workspace_id", OLD."scope", OLD."account_id", OLD."reason", OLD."origin_run_id", OLD."created_at") THEN
    RAISE EXCEPTION 'bloqueio de integridade só aceita a marcação de liberação, uma vez' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "reconciliation_run" r
     WHERE r."id" = NEW."release_run_id" AND r."workspace_id" = NEW."workspace_id" AND r."purpose" = 'RELEASE'
       AND r."created_at" >= OLD."created_at"
       AND (CASE WHEN NEW."scope" = 'WORKSPACE' THEN r."consistent"
                 ELSE NOT EXISTS (
                   SELECT 1 FROM jsonb_array_elements(r."divergences") d
                    WHERE d->>'accountId' = NEW."account_id"::text
                       OR (jsonb_typeof(d->'accountIds') = 'array' AND d->'accountIds' ? NEW."account_id"::text))
            END)
  ) THEN
    RAISE EXCEPTION 'liberação sem reconciliação consistente para o escopo' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "integrity_hold_release_only"
  BEFORE UPDATE OR DELETE ON "integrity_hold"
  FOR EACH ROW EXECUTE FUNCTION "check_integrity_hold_change"();

CREATE FUNCTION "reject_integrity_hold_truncate"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'bloqueio de integridade não pode ser apagado' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "integrity_hold_no_truncate"
  BEFORE TRUNCATE ON "integrity_hold"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_integrity_hold_truncate"();

-- Privilégios: a execução (facilitador e PaymentExecution) lê, grava evidência e cria bloqueios, sem escolher
-- identificador nem instante. Não libera: UPDATE só para o dono, usado pela linha de comando do operador.
REVOKE ALL ON TABLE "reconciliation_run" FROM PUBLIC;
REVOKE ALL ON TABLE "reconciliation_run" FROM "finbank_runtime";
GRANT SELECT ON TABLE "reconciliation_run" TO "finbank_runtime";
GRANT INSERT ("workspace_id", "purpose", "actor_type", "actor_identity_id", "consistent", "account_count", "operation_count", "divergences")
  ON TABLE "reconciliation_run" TO "finbank_runtime";

REVOKE ALL ON TABLE "integrity_hold" FROM PUBLIC;
REVOKE ALL ON TABLE "integrity_hold" FROM "finbank_runtime";
GRANT SELECT ON TABLE "integrity_hold" TO "finbank_runtime";
GRANT INSERT ("workspace_id", "scope", "account_id", "reason", "origin_run_id") ON TABLE "integrity_hold" TO "finbank_runtime";
