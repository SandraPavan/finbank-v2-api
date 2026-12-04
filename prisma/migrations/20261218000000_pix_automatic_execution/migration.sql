-- DEV-057: resultado da execução recorrente na ocorrência. Migração aditiva.
-- O dinheiro se move só pelo PaymentExecution (operação TRANSFER e lançamentos); a ocorrência guarda a referência da
-- operação ou o motivo da rejeição, nunca saldo. DUE → COMPLETED | REJECTED numa única transação (D51); terminais imutáveis.

-- CreateEnum
CREATE TYPE "pix_automatic_rejection" AS ENUM ('INSUFFICIENT_FUNDS', 'PAYER_ACCOUNT_BLOCKED', 'RECEIVER_ACCOUNT_BLOCKED', 'PAYER_UNAVAILABLE', 'RECEIVER_UNAVAILABLE');

-- AlterTable
ALTER TABLE "pix_automatic_occurrence"
  ADD COLUMN "operation_id" UUID,
  ADD COLUMN "rejection_reason" "pix_automatic_rejection",
  ADD COLUMN "result_clock_revision" INTEGER;

-- No máximo uma ocorrência por operação: a mesma movimentação nunca paga duas competências.
CREATE UNIQUE INDEX "pix_automatic_occurrence_operation_key" ON "pix_automatic_occurrence"("workspace_id", "operation_id");

ALTER TABLE "pix_automatic_occurrence" ADD CONSTRAINT "pix_automatic_occurrence_operation_fkey"
  FOREIGN KEY ("workspace_id", "operation_id") REFERENCES "payment_operation"("workspace_id", "id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Forma: resultado só nos estados de resultado, pelo sistema; COMPLETED com operação, REJECTED com motivo.
ALTER TABLE "pix_automatic_occurrence" DROP CONSTRAINT "pix_automatic_occurrence_shape";
ALTER TABLE "pix_automatic_occurrence" ADD CONSTRAINT "pix_automatic_occurrence_shape"
  CHECK ("amount_cents" > 0
     AND ("competence" COLLATE "C") ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
     AND "competence" = to_char("due_date", 'YYYY-MM')
     AND "created_clock_revision" >= 0
     AND ("status" NOT IN ('SCHEDULED', 'DUE') OR "status_changed_by" IS NULL OR "status_changed_by" = 'SYSTEM')
     AND ("status" <> 'CANCELLED' OR "status_changed_by" IN ('RECEIVER', 'PAYER'))
     AND ("status" NOT IN ('COMPLETED', 'REJECTED') OR ("status_changed_by" = 'SYSTEM' AND "result_clock_revision" >= 0))
     AND ("status" <> 'COMPLETED' OR ("operation_id" IS NOT NULL AND "rejection_reason" IS NULL))
     AND ("status" <> 'REJECTED' OR ("operation_id" IS NULL AND "rejection_reason" IS NOT NULL))
     AND ("status" IN ('COMPLETED', 'REJECTED') OR ("operation_id" IS NULL AND "rejection_reason" IS NULL AND "result_clock_revision" IS NULL)));

-- Ciclo de vida: SCHEDULED ↔ DUE; SCHEDULED | DUE → CANCELLED; DUE → COMPLETED | REJECTED (D51). Terminais imutáveis,
-- também diante do retrocesso do relógio e do cancelamento. COMPLETED só com uma TRANSFER do mesmo workspace, da conta
-- do pagador para a do recebedor da autorização, no valor da ocorrência, sem estorno e com a chave de operação derivada
-- da própria ocorrência (SHA-256 hex de 'pix-automatic|<id>'): nenhuma outra transferência entre as mesmas contas serve.
-- Valor congelado no resultado.
CREATE OR REPLACE FUNCTION "check_pix_automatic_occurrence_change"() RETURNS trigger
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
  IF OLD."status" IN ('COMPLETED', 'REJECTED', 'CANCELLED') THEN
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'ocorrência em estado terminal não muda' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW."operation_id", NEW."rejection_reason", NEW."result_clock_revision")
     IS DISTINCT FROM ROW(OLD."operation_id", OLD."rejection_reason", OLD."result_clock_revision")
     AND NOT (OLD."status" = 'DUE' AND NEW."status" IN ('COMPLETED', 'REJECTED')) THEN
    RAISE EXCEPTION 'resultado só na execução' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" THEN
    IF NOT ((OLD."status" IN ('SCHEDULED', 'DUE') AND NEW."status" IN ('SCHEDULED', 'DUE', 'CANCELLED'))
         OR (OLD."status" = 'DUE' AND NEW."status" IN ('COMPLETED', 'REJECTED'))) THEN
      RAISE EXCEPTION 'transição de estado não permitida' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW."status" = 'COMPLETED' AND NOT EXISTS (
      SELECT 1 FROM "payment_operation" p
        JOIN "pix_automatic_authorization" a ON a."id" = NEW."authorization_id" AND a."workspace_id" = NEW."workspace_id"
       WHERE p."workspace_id" = NEW."workspace_id" AND p."id" = NEW."operation_id" AND p."type" = 'TRANSFER'
         AND p."reverses_operation_id" IS NULL AND p."debit_account_id" = a."payer_account_id"
         AND p."credit_account_id" = a."receiver_account_id" AND p."amount_cents" = NEW."amount_cents"
         AND p."operation_key" = encode(sha256(convert_to('pix-automatic|' || NEW."id"::text, 'UTF8')), 'hex')
    ) THEN
      RAISE EXCEPTION 'operação incoerente com a ocorrência' USING ERRCODE = 'check_violation';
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

-- Privilégios: a execução grava só o resultado, além do que já gravava.
GRANT UPDATE ("operation_id", "rejection_reason", "result_clock_revision") ON TABLE "pix_automatic_occurrence" TO "finbank_runtime";
