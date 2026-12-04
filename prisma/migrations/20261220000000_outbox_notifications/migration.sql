-- DEV-059: outbox transacional e notificações internas. Migração aditiva.
-- O evento é gravado na mesma transação do fato que o produz e entregue depois pelo worker, pelo menos uma vez, como
-- notificações persistidas para os clientes do workspace. Nada aqui movimenta saldo nem muda estado de domínio.

-- CreateEnum
CREATE TYPE "outbox_status" AS ENUM ('PENDING', 'RETRY_WAIT', 'PROCESSED', 'FAILED');
CREATE TYPE "outbox_failure_class" AS ENUM ('DATABASE_UNAVAILABLE', 'CONTENTION', 'TIMEOUT', 'INCONSISTENT_STATE', 'CONSTRAINT_VIOLATION', 'UNKNOWN');
CREATE TYPE "notification_type" AS ENUM (
  'AUTHORIZATION_REQUESTED', 'AUTHORIZATION_APPROVED', 'AUTHORIZATION_REJECTED', 'AUTHORIZATION_CANCELLED', 'AUTHORIZATION_EXPIRED',
  'OCCURRENCE_UPCOMING', 'OCCURRENCE_COMPLETED', 'OCCURRENCE_REJECTED'
);

-- CreateTable
CREATE TABLE "outbox_event" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "event_version" INTEGER NOT NULL,
    "aggregate_type" TEXT NOT NULL,
    "aggregate_id" UUID NOT NULL,
    "correlation_id" TEXT NOT NULL,
    "causation_id" UUID,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "data" JSONB NOT NULL,
    "status" "outbox_status" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "available_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "last_failure_class" "outbox_failure_class",
    "processed_at" TIMESTAMPTZ(3),
    "failed_at" TIMESTAMPTZ(3),

    CONSTRAINT "outbox_event_pkey" PRIMARY KEY ("id")
);

-- Um fato por tipo e agregado: repetir o mesmo fato (por exemplo, o aviso prévio depois de um retrocesso) não grava outro.
CREATE UNIQUE INDEX "outbox_event_fact_key" ON "outbox_event"("workspace_id", "event_type", "aggregate_id");
CREATE UNIQUE INDEX "outbox_event_workspace_id_id_key" ON "outbox_event"("workspace_id", "id");
CREATE INDEX "outbox_event_available_idx" ON "outbox_event"("available_at", "id") WHERE "status" IN ('PENDING', 'RETRY_WAIT');

ALTER TABLE "outbox_event" ADD CONSTRAINT "outbox_event_workspace_fkey"
  FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "outbox_event" ADD CONSTRAINT "outbox_event_shape"
  CHECK ((("event_type" COLLATE "C") ~ '^[a-z]+(\.[a-z]+)+$')
     AND (("aggregate_type" COLLATE "C") ~ '^[A-Z][A-Z_]{1,63}$')
     AND (("correlation_id" COLLATE "C") ~ '^[A-Za-z0-9._-]{8,64}$')
     AND "event_version" >= 1
     AND jsonb_typeof("data") = 'object'
     AND "attempts" >= 0
     AND (("status" = 'PROCESSED') = ("processed_at" IS NOT NULL))
     AND (("status" = 'FAILED') = ("failed_at" IS NOT NULL))
     AND ("status" <> 'PENDING' OR ("attempts" = 0 AND "last_failure_class" IS NULL))
     AND ("status" <> 'RETRY_WAIT' OR ("attempts" > 0 AND "last_failure_class" IS NOT NULL)));

-- Ciclo de vida: inserção só PENDING; envelope e dados imutáveis; PENDING|RETRY_WAIT → PROCESSED (entregue),
-- RETRY_WAIT (falha transitória, tentativas + 1, nova tentativa no futuro) ou FAILED (tentativas + 1); finais imutáveis;
-- instantes pelo banco; sem remoção.
CREATE FUNCTION "check_outbox_event"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'evento da outbox não é removido' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PENDING' OR NEW."attempts" <> 0 OR NEW."last_failure_class" IS NOT NULL
       OR NEW."processed_at" IS NOT NULL OR NEW."failed_at" IS NOT NULL THEN
      RAISE EXCEPTION 'evento nasce pendente' USING ERRCODE = 'check_violation';
    END IF;
    NEW."occurred_at" := clock_timestamp();
    NEW."available_at" := NEW."occurred_at";
    RETURN NEW;
  END IF;
  IF ROW(NEW."id", NEW."workspace_id", NEW."event_type", NEW."event_version", NEW."aggregate_type", NEW."aggregate_id",
         NEW."correlation_id", NEW."causation_id", NEW."occurred_at", NEW."data")
     IS DISTINCT FROM ROW(OLD."id", OLD."workspace_id", OLD."event_type", OLD."event_version", OLD."aggregate_type", OLD."aggregate_id",
         OLD."correlation_id", OLD."causation_id", OLD."occurred_at", OLD."data") THEN
    RAISE EXCEPTION 'envelope do evento imutável' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."status" IN ('PROCESSED', 'FAILED') THEN
    RAISE EXCEPTION 'evento finalizado imutável' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."status" = 'PROCESSED' THEN
    IF NEW."attempts" <> OLD."attempts" OR NEW."last_failure_class" IS DISTINCT FROM OLD."last_failure_class" THEN
      RAISE EXCEPTION 'entrega não muda as tentativas' USING ERRCODE = 'restrict_violation';
    END IF;
    NEW."processed_at" := clock_timestamp();
  ELSIF NEW."status" = 'RETRY_WAIT' THEN
    IF NEW."attempts" <> OLD."attempts" + 1 OR NEW."available_at" <= clock_timestamp() THEN
      RAISE EXCEPTION 'nova tentativa inválida' USING ERRCODE = 'restrict_violation';
    END IF;
  ELSIF NEW."status" = 'FAILED' THEN
    IF NEW."attempts" <> OLD."attempts" + 1 OR NEW."last_failure_class" IS NULL THEN
      RAISE EXCEPTION 'falha final inválida' USING ERRCODE = 'restrict_violation';
    END IF;
    NEW."failed_at" := clock_timestamp();
  ELSE
    RAISE EXCEPTION 'transição de evento inválida' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "outbox_event_lifecycle"
  BEFORE INSERT OR UPDATE OR DELETE ON "outbox_event"
  FOR EACH ROW EXECUTE FUNCTION "check_outbox_event"();

CREATE FUNCTION "reject_outbox_truncate"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'eventos e notificações não são removidos' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "outbox_event_no_truncate" BEFORE TRUNCATE ON "outbox_event"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_outbox_truncate"();

-- CreateTable
CREATE TABLE "notification" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "identity_id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "type" "notification_type" NOT NULL,
    "authorization_id" UUID NOT NULL,
    "occurrence_id" UUID,
    "competence" TEXT,
    "due_date" DATE,
    "amount_cents" BIGINT,
    "rejection_reason" "pix_automatic_rejection",
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "read_at" TIMESTAMPTZ(3),

    CONSTRAINT "notification_pkey" PRIMARY KEY ("id")
);

-- Uma notificação por evento e destinatário: a entrega repetida não duplica.
CREATE UNIQUE INDEX "notification_event_identity_key" ON "notification"("event_id", "identity_id");
CREATE INDEX "notification_identity_idx" ON "notification"("workspace_id", "identity_id", "created_at" DESC, "id" DESC);
CREATE INDEX "notification_unread_idx" ON "notification"("workspace_id", "identity_id") WHERE "read_at" IS NULL;

ALTER TABLE "notification" ADD CONSTRAINT "notification_identity_fkey"
  FOREIGN KEY ("identity_id", "workspace_id") REFERENCES "user_identity"("id", "workspace_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "notification" ADD CONSTRAINT "notification_event_fkey"
  FOREIGN KEY ("workspace_id", "event_id") REFERENCES "outbox_event"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Forma por tipo: as de ocorrência trazem ocorrência, competência, vencimento e valor; só a rejeição traz motivo.
ALTER TABLE "notification" ADD CONSTRAINT "notification_shape"
  CHECK ((("type" IN ('OCCURRENCE_UPCOMING', 'OCCURRENCE_COMPLETED', 'OCCURRENCE_REJECTED'))
            = ("occurrence_id" IS NOT NULL AND "competence" IS NOT NULL AND "due_date" IS NOT NULL AND "amount_cents" IS NOT NULL))
     AND ("occurrence_id" IS NOT NULL OR ("competence" IS NULL AND "due_date" IS NULL AND "amount_cents" IS NULL))
     AND (("type" = 'OCCURRENCE_REJECTED') = ("rejection_reason" IS NOT NULL))
     AND ("amount_cents" IS NULL OR "amount_cents" > 0)
     AND ("competence" IS NULL OR ("competence" COLLATE "C") ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'));

-- Só para cliente; instantes pelo banco; só a leitura muda, uma vez; sem remoção.
CREATE FUNCTION "check_notification"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'notificação não é removida' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM "user_identity" i WHERE i."id" = NEW."identity_id" AND i."workspace_id" = NEW."workspace_id" AND i."profile" = 'CUSTOMER') THEN
      RAISE EXCEPTION 'notificação só para cliente do workspace' USING ERRCODE = 'check_violation';
    END IF;
    NEW."created_at" := clock_timestamp();
    NEW."read_at" := NULL;
    RETURN NEW;
  END IF;
  IF ROW(NEW."id", NEW."workspace_id", NEW."identity_id", NEW."event_id", NEW."type", NEW."authorization_id", NEW."occurrence_id",
         NEW."competence", NEW."due_date", NEW."amount_cents", NEW."rejection_reason", NEW."created_at")
     IS DISTINCT FROM ROW(OLD."id", OLD."workspace_id", OLD."identity_id", OLD."event_id", OLD."type", OLD."authorization_id", OLD."occurrence_id",
         OLD."competence", OLD."due_date", OLD."amount_cents", OLD."rejection_reason", OLD."created_at") THEN
    RAISE EXCEPTION 'notificação imutável' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."read_at" IS NOT NULL OR NEW."read_at" IS NULL THEN
    RAISE EXCEPTION 'leitura registrada uma vez' USING ERRCODE = 'restrict_violation';
  END IF;
  NEW."read_at" := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE TRIGGER "notification_lifecycle"
  BEFORE INSERT OR UPDATE OR DELETE ON "notification"
  FOR EACH ROW EXECUTE FUNCTION "check_notification"();

CREATE TRIGGER "notification_no_truncate" BEFORE TRUNCATE ON "notification"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_outbox_truncate"();

-- Privilégios: os casos de uso gravam eventos; o worker entrega; o cliente marca a leitura.
GRANT SELECT ON TABLE "outbox_event" TO "finbank_runtime";
GRANT INSERT ("workspace_id", "event_type", "event_version", "aggregate_type", "aggregate_id", "correlation_id", "causation_id", "data")
  ON TABLE "outbox_event" TO "finbank_runtime";
GRANT UPDATE ("status", "attempts", "available_at", "last_failure_class", "processed_at", "failed_at")
  ON TABLE "outbox_event" TO "finbank_runtime";
GRANT SELECT ON TABLE "notification" TO "finbank_runtime";
GRANT INSERT ("workspace_id", "identity_id", "event_id", "type", "authorization_id", "occurrence_id", "competence", "due_date", "amount_cents", "rejection_reason")
  ON TABLE "notification" TO "finbank_runtime";
GRANT UPDATE ("read_at") ON TABLE "notification" TO "finbank_runtime";
