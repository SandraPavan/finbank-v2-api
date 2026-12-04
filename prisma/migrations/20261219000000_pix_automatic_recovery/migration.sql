-- DEV-058: recuperação do PIX Automático. Migração aditiva.
-- Uma linha por ocorrência com a série de tentativas técnicas: contagem, última falha (classe neutra), próxima tentativa
-- pelo tempo real do banco ou suspensão até o facilitador (D56). Nada movimenta saldo nem muda o estado da ocorrência:
-- falha técnica nunca é resultado financeiro.

-- CreateEnum
CREATE TYPE "pix_automatic_failure_class" AS ENUM ('DATABASE_UNAVAILABLE', 'CONTENTION', 'TIMEOUT', 'INCONSISTENT_STATE', 'CONSTRAINT_VIOLATION', 'UNKNOWN');
CREATE TYPE "pix_automatic_suspension" AS ENUM ('EXHAUSTED', 'PERMANENT', 'WINDOW');

-- CreateTable
CREATE TABLE "pix_automatic_retry" (
    "occurrence_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "series" INTEGER NOT NULL DEFAULT 1,
    "attempts" INTEGER NOT NULL,
    "first_failure_at" TIMESTAMPTZ(3),
    "last_failure_at" TIMESTAMPTZ(3) NOT NULL,
    "last_failure_class" "pix_automatic_failure_class" NOT NULL,
    "next_attempt_at" TIMESTAMPTZ(3),
    "suspended_at" TIMESTAMPTZ(3),
    "suspension_reason" "pix_automatic_suspension",

    CONSTRAINT "pix_automatic_retry_pkey" PRIMARY KEY ("occurrence_id")
);

CREATE INDEX "pix_automatic_retry_workspace_idx" ON "pix_automatic_retry"("workspace_id", "suspended_at", "next_attempt_at");

ALTER TABLE "pix_automatic_retry" ADD CONSTRAINT "pix_automatic_retry_occurrence_fkey"
  FOREIGN KEY ("workspace_id", "occurrence_id") REFERENCES "pix_automatic_occurrence"("workspace_id", "id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Forma: série sem falha (0 tentativas) não tem primeira falha, próxima tentativa nem suspensão; série com falha está
-- aguardando a próxima tentativa ou suspensa, nunca os dois; suspensão sempre com motivo.
ALTER TABLE "pix_automatic_retry" ADD CONSTRAINT "pix_automatic_retry_shape"
  CHECK ("series" >= 1
     AND "attempts" >= 0
     AND (("attempts" = 0) = ("first_failure_at" IS NULL))
     AND (("suspended_at" IS NULL) = ("suspension_reason" IS NULL))
     AND ("attempts" > 0 OR ("next_attempt_at" IS NULL AND "suspended_at" IS NULL))
     AND ("attempts" = 0 OR (("next_attempt_at" IS NULL) <> ("suspended_at" IS NULL))));

-- Ciclo de vida:
--   inserção: primeira falha (série 1, 1 tentativa) de ocorrência DUE;
--   falha: tentativas + 1, só fora da suspensão;
--   encerramento (pagamento, rejeição, espera, não mais DUE): tentativas 0, só fora da suspensão;
--   suspensão pela janela vencida: só a suspensão muda;
--   nova série pelo facilitador: série + 1 e tentativas 0, só de uma série suspensa.
-- Instantes pelo banco; a próxima tentativa sempre no futuro; ocorrência e workspace imutáveis; sem remoção.
CREATE FUNCTION "check_pix_automatic_retry"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'série de tentativas não é removida' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."series" <> 1 OR NEW."attempts" <> 1 OR NOT EXISTS (
      SELECT 1 FROM "pix_automatic_occurrence" o
       WHERE o."id" = NEW."occurrence_id" AND o."workspace_id" = NEW."workspace_id" AND o."status" = 'DUE'
    ) THEN
      RAISE EXCEPTION 'série começa na primeira falha de ocorrência DUE' USING ERRCODE = 'check_violation';
    END IF;
    NEW."first_failure_at" := clock_timestamp();
    NEW."last_failure_at" := NEW."first_failure_at";
  ELSE
    IF ROW(NEW."occurrence_id", NEW."workspace_id") IS DISTINCT FROM ROW(OLD."occurrence_id", OLD."workspace_id") THEN
      RAISE EXCEPTION 'série de tentativas imutável' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW."series" <> OLD."series" THEN
      -- Nova série pelo facilitador: só de série suspensa, zerada e fora da suspensão.
      IF NEW."series" <> OLD."series" + 1 OR OLD."suspended_at" IS NULL OR NEW."attempts" <> 0
         OR ROW(NEW."last_failure_at", NEW."last_failure_class") IS DISTINCT FROM ROW(OLD."last_failure_at", OLD."last_failure_class") THEN
        RAISE EXCEPTION 'nova série só de série suspensa' USING ERRCODE = 'restrict_violation';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD."suspended_at" IS NOT NULL THEN
      IF NEW IS DISTINCT FROM OLD THEN
        RAISE EXCEPTION 'série suspensa só muda por nova série' USING ERRCODE = 'restrict_violation';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW."attempts" = OLD."attempts" + 1 THEN
      -- Falha registrada.
      NEW."last_failure_at" := clock_timestamp();
      IF OLD."attempts" = 0 THEN
        NEW."first_failure_at" := NEW."last_failure_at";
      ELSIF NEW."first_failure_at" IS DISTINCT FROM OLD."first_failure_at" THEN
        RAISE EXCEPTION 'primeira falha da série imutável' USING ERRCODE = 'restrict_violation';
      END IF;
    ELSIF NEW."attempts" = 0 THEN
      -- Encerramento da série: a última falha fica para consulta.
      IF ROW(NEW."last_failure_at", NEW."last_failure_class") IS DISTINCT FROM ROW(OLD."last_failure_at", OLD."last_failure_class") THEN
        RAISE EXCEPTION 'encerramento não muda a última falha' USING ERRCODE = 'restrict_violation';
      END IF;
    ELSIF NEW."attempts" = OLD."attempts" THEN
      -- Só a suspensão pela janela vencida, sem outra mudança.
      IF NEW."suspension_reason" IS DISTINCT FROM 'WINDOW'
         OR ROW(NEW."first_failure_at", NEW."last_failure_at", NEW."last_failure_class")
            IS DISTINCT FROM ROW(OLD."first_failure_at", OLD."last_failure_at", OLD."last_failure_class") THEN
        RAISE EXCEPTION 'mudança de série inválida' USING ERRCODE = 'restrict_violation';
      END IF;
    ELSE
      RAISE EXCEPTION 'contagem de tentativas inválida' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  IF NEW."suspended_at" IS NOT NULL THEN
    NEW."suspended_at" := clock_timestamp();
  END IF;
  IF NEW."next_attempt_at" IS NOT NULL AND NEW."next_attempt_at" <= clock_timestamp() THEN
    RAISE EXCEPTION 'próxima tentativa deve estar no futuro' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "pix_automatic_retry_lifecycle"
  BEFORE INSERT OR UPDATE OR DELETE ON "pix_automatic_retry"
  FOR EACH ROW EXECUTE FUNCTION "check_pix_automatic_retry"();

CREATE TRIGGER "pix_automatic_retry_no_truncate" BEFORE TRUNCATE ON "pix_automatic_retry"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_pix_automatic_processing_truncate"();

-- Privilégios: a execução lê, registra falhas, encerra e suspende séries; a nova série é do caso de uso do facilitador.
GRANT SELECT ON TABLE "pix_automatic_retry" TO "finbank_runtime";
GRANT INSERT ("occurrence_id", "workspace_id", "attempts", "last_failure_class", "next_attempt_at", "suspension_reason", "suspended_at")
  ON TABLE "pix_automatic_retry" TO "finbank_runtime";
GRANT UPDATE ("series", "attempts", "first_failure_at", "last_failure_at", "last_failure_class", "next_attempt_at", "suspended_at", "suspension_reason")
  ON TABLE "pix_automatic_retry" TO "finbank_runtime";
