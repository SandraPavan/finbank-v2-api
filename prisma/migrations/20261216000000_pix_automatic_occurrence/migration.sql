-- DEV-055: ocorrências da autorização de PIX Automático, uma por competência mensal. Migração aditiva.
-- Não movimenta saldo: nenhuma ligação com operações ou ledger. Nesta versão, o estado só alterna entre SCHEDULED e
-- DUE ou vai a CANCELLED; PROCESSING e os resultados dependem de uma migração futura que estenda o gatilho.

-- CreateEnum
CREATE TYPE "pix_automatic_occurrence_status" AS ENUM ('SCHEDULED', 'DUE', 'PROCESSING', 'COMPLETED', 'REJECTED', 'CANCELLED');

-- Alvo da chave estrangeira composta: a ocorrência é da autorização no mesmo workspace.
CREATE UNIQUE INDEX "pix_automatic_authorization_workspace_id_key"
  ON "pix_automatic_authorization"("workspace_id", "id");

-- CreateTable
CREATE TABLE "pix_automatic_occurrence" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "authorization_id" UUID NOT NULL,
    "competence" CHAR(7) NOT NULL,
    "due_date" DATE NOT NULL,
    "amount_cents" BIGINT NOT NULL,
    "status" "pix_automatic_occurrence_status" NOT NULL,
    "status_changed_by" "pix_automatic_actor",
    "created_clock_revision" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "status_changed_at" TIMESTAMPTZ(3),
    "amount_changed_at" TIMESTAMPTZ(3),

    CONSTRAINT "pix_automatic_occurrence_pkey" PRIMARY KEY ("id")
);

-- Uma única ocorrência por workspace, autorização e competência (baseline 04 §12; D39).
CREATE UNIQUE INDEX "pix_automatic_occurrence_competence_key"
  ON "pix_automatic_occurrence"("workspace_id", "authorization_id", "competence");

-- Lista por autorização e do workspace, por vencimento; elegibilidade na mudança do relógio.
CREATE INDEX "pix_automatic_occurrence_authorization_list_idx"
  ON "pix_automatic_occurrence"("workspace_id", "authorization_id", "due_date" DESC, "id" DESC);
CREATE INDEX "pix_automatic_occurrence_workspace_list_idx"
  ON "pix_automatic_occurrence"("workspace_id", "due_date" DESC, "id" DESC);
CREATE INDEX "pix_automatic_occurrence_status_idx"
  ON "pix_automatic_occurrence"("workspace_id", "status", "due_date");

-- AddForeignKey
ALTER TABLE "pix_automatic_occurrence" ADD CONSTRAINT "pix_automatic_occurrence_authorization_fkey"
  FOREIGN KEY ("workspace_id", "authorization_id") REFERENCES "pix_automatic_authorization"("workspace_id", "id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Forma: valor positivo; competência `YYYY-MM` igual ao mês do vencimento; quem mudou o estado combina com o estado.
ALTER TABLE "pix_automatic_occurrence" ADD CONSTRAINT "pix_automatic_occurrence_shape"
  CHECK ("amount_cents" > 0
     AND ("competence" COLLATE "C") ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
     AND "competence" = to_char("due_date", 'YYYY-MM')
     AND "created_clock_revision" >= 0
     AND ("status" NOT IN ('SCHEDULED', 'DUE') OR "status_changed_by" IS NULL OR "status_changed_by" = 'SYSTEM')
     AND ("status" <> 'CANCELLED' OR "status_changed_by" IN ('RECEIVER', 'PAYER')));

-- Nasce SCHEDULED ou DUE, com valor até o limite aprovado, só para autorização ACTIVE do mesmo workspace.
CREATE FUNCTION "check_pix_automatic_occurrence_creation"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."status" NOT IN ('SCHEDULED', 'DUE') OR NEW."status_changed_by" IS NOT NULL THEN
    RAISE EXCEPTION 'ocorrência nasce agendada ou vencida' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "pix_automatic_authorization" a
     WHERE a."id" = NEW."authorization_id" AND a."workspace_id" = NEW."workspace_id" AND a."status" = 'ACTIVE'
       AND NEW."amount_cents" <= a."approved_limit_cents"
  ) THEN
    RAISE EXCEPTION 'ocorrência exige autorização ativa e valor no limite' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "pix_automatic_occurrence_creation"
  BEFORE INSERT ON "pix_automatic_occurrence"
  FOR EACH ROW EXECUTE FUNCTION "check_pix_automatic_occurrence_creation"();

-- Ciclo de vida desta versão: SCHEDULED ↔ DUE e SCHEDULED | DUE → CANCELLED; valor só muda antes do processamento e
-- nunca acima do limite aprovado; autorização, competência e vencimento imutáveis; instantes pelo banco; sem remoção.
CREATE FUNCTION "check_pix_automatic_occurrence_change"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'ocorrência não é removida' USING ERRCODE = 'restrict_violation';
  END IF;
  IF ROW(NEW."id", NEW."workspace_id", NEW."authorization_id", NEW."competence", NEW."due_date", NEW."created_clock_revision", NEW."created_at")
     IS DISTINCT FROM
     ROW(OLD."id", OLD."workspace_id", OLD."authorization_id", OLD."competence", OLD."due_date", OLD."created_clock_revision", OLD."created_at") THEN
    RAISE EXCEPTION 'competência da ocorrência imutável' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" THEN
    IF NOT (OLD."status" IN ('SCHEDULED', 'DUE') AND NEW."status" IN ('SCHEDULED', 'DUE', 'CANCELLED')) THEN
      RAISE EXCEPTION 'transição de estado não permitida' USING ERRCODE = 'restrict_violation';
    END IF;
    NEW."status_changed_at" := clock_timestamp();
  END IF;
  IF NEW."amount_cents" IS DISTINCT FROM OLD."amount_cents" THEN
    IF OLD."status" NOT IN ('SCHEDULED', 'DUE') OR NEW."status" NOT IN ('SCHEDULED', 'DUE') OR NOT EXISTS (
      SELECT 1 FROM "pix_automatic_authorization" a
       WHERE a."id" = NEW."authorization_id" AND a."workspace_id" = NEW."workspace_id" AND NEW."amount_cents" <= a."approved_limit_cents"
    ) THEN
      RAISE EXCEPTION 'valor fora do limite ou depois do processamento' USING ERRCODE = 'restrict_violation';
    END IF;
    NEW."amount_changed_at" := clock_timestamp();
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "pix_automatic_occurrence_lifecycle"
  BEFORE UPDATE OR DELETE ON "pix_automatic_occurrence"
  FOR EACH ROW EXECUTE FUNCTION "check_pix_automatic_occurrence_change"();

CREATE FUNCTION "reject_pix_automatic_occurrence_truncate"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ocorrência não é removida' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "pix_automatic_occurrence_no_truncate"
  BEFORE TRUNCATE ON "pix_automatic_occurrence"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_pix_automatic_occurrence_truncate"();

-- Privilégios: a execução lê, insere sem escolher identificador nem instantes e muda só o estado, o valor e quem mudou.
REVOKE ALL ON TABLE "pix_automatic_occurrence" FROM PUBLIC;
REVOKE ALL ON TABLE "pix_automatic_occurrence" FROM "finbank_runtime";
GRANT SELECT ON TABLE "pix_automatic_occurrence" TO "finbank_runtime";
GRANT INSERT ("workspace_id", "authorization_id", "competence", "due_date", "amount_cents", "status", "created_clock_revision")
  ON TABLE "pix_automatic_occurrence" TO "finbank_runtime";
GRANT UPDATE ("status", "amount_cents", "status_changed_by") ON TABLE "pix_automatic_occurrence" TO "finbank_runtime";
