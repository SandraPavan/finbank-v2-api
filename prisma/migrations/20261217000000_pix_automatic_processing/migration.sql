-- DEV-056: processamento do PIX Automático pelo worker independente. Migração aditiva.
-- Reivindicação de ocorrência com lease (tempo real do banco) e fencing token; pausa por workspace em revisões; pedidos
-- de ciclo imediato da varredura; último ciclo por workspace. Nada movimenta saldo nem muda o estado da ocorrência.

-- Alvo da chave estrangeira composta: a reivindicação é da ocorrência no mesmo workspace.
CREATE UNIQUE INDEX "pix_automatic_occurrence_workspace_id_key"
  ON "pix_automatic_occurrence"("workspace_id", "id");

-- CreateTable: uma linha por ocorrência, reaproveitada a cada reivindicação (o token só cresce).
CREATE TABLE "pix_automatic_claim" (
    "occurrence_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "fencing_token" BIGINT NOT NULL,
    "worker_id" VARCHAR(64) NOT NULL,
    "clock_revision" INTEGER NOT NULL,
    "claimed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "lease_expires_at" TIMESTAMPTZ(3) NOT NULL,
    "released_at" TIMESTAMPTZ(3),

    CONSTRAINT "pix_automatic_claim_pkey" PRIMARY KEY ("occurrence_id")
);

CREATE INDEX "pix_automatic_claim_workspace_idx" ON "pix_automatic_claim"("workspace_id", "released_at", "lease_expires_at");

ALTER TABLE "pix_automatic_claim" ADD CONSTRAINT "pix_automatic_claim_occurrence_fkey"
  FOREIGN KEY ("workspace_id", "occurrence_id") REFERENCES "pix_automatic_occurrence"("workspace_id", "id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "pix_automatic_claim" ADD CONSTRAINT "pix_automatic_claim_shape"
  CHECK ("fencing_token" >= 1
     AND "clock_revision" >= 0
     AND ("worker_id" COLLATE "C") ~ '^[A-Za-z0-9_-]{8,64}$'
     AND "lease_expires_at" > "claimed_at"
     AND ("released_at" IS NULL OR "released_at" >= "claimed_at"));

-- Reivindicação nova só de ocorrência DUE, com token 1; nova reivindicação só depois de liberada ou com o lease vencido,
-- com token maior; liberação só uma vez, sem mudar mais nada; renovação só do lease vigente, pelo mesmo token;
-- ocorrência e workspace imutáveis; sem remoção.
CREATE FUNCTION "check_pix_automatic_claim"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'reivindicação não é removida' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND ROW(NEW."occurrence_id", NEW."workspace_id") IS DISTINCT FROM ROW(OLD."occurrence_id", OLD."workspace_id") THEN
    RAISE EXCEPTION 'reivindicação imutável' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."fencing_token" = OLD."fencing_token" THEN
    -- Mesmo token: liberação (uma vez, sem mudar mais nada) ou renovação do lease ainda vigente (só o fim cresce).
    IF OLD."released_at" IS NOT NULL
       OR ROW(NEW."worker_id", NEW."clock_revision", NEW."claimed_at")
          IS DISTINCT FROM ROW(OLD."worker_id", OLD."clock_revision", OLD."claimed_at")
       OR (NEW."released_at" IS NOT NULL AND NEW."lease_expires_at" IS DISTINCT FROM OLD."lease_expires_at")
       OR (NEW."released_at" IS NULL AND (NEW."lease_expires_at" <= OLD."lease_expires_at" OR OLD."lease_expires_at" <= clock_timestamp())) THEN
      RAISE EXCEPTION 'liberação ou renovação inválida' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' AND NEW."fencing_token" <> 1 THEN
    RAISE EXCEPTION 'primeira reivindicação usa o token 1' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW."fencing_token" <= OLD."fencing_token"
       OR (OLD."released_at" IS NULL AND OLD."lease_expires_at" > clock_timestamp())) THEN
    RAISE EXCEPTION 'reivindicação ainda vigente ou token não crescente' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."released_at" IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM "pix_automatic_occurrence" o
     WHERE o."id" = NEW."occurrence_id" AND o."workspace_id" = NEW."workspace_id" AND o."status" = 'DUE'
  ) THEN
    RAISE EXCEPTION 'só ocorrência DUE é reivindicada' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "pix_automatic_claim_lifecycle"
  BEFORE INSERT OR UPDATE OR DELETE ON "pix_automatic_claim"
  FOR EACH ROW EXECUTE FUNCTION "check_pix_automatic_claim"();

-- CreateTable: pausa por workspace (D49), em revisões só de inserção.
CREATE TABLE "pix_automatic_processing_revision" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "paused" BOOLEAN NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "pix_automatic_processing_revision_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "pix_automatic_processing_revision_key" ON "pix_automatic_processing_revision"("workspace_id", "revision");

ALTER TABLE "pix_automatic_processing_revision" ADD CONSTRAINT "pix_automatic_processing_revision_workspace_fkey"
  FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "pix_automatic_processing_revision" ADD CONSTRAINT "pix_automatic_processing_revision_creator_fkey"
  FOREIGN KEY ("created_by") REFERENCES "user_identity"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "pix_automatic_processing_revision" ADD CONSTRAINT "pix_automatic_processing_revision_shape" CHECK ("revision" >= 1);

-- CreateTable: pedidos de ciclo imediato da varredura (D50), consumidos pelo worker.
CREATE TABLE "pix_automatic_cycle_request" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "correlation_id" VARCHAR(64) NOT NULL,
    "requested_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "consumed_at" TIMESTAMPTZ(3),

    CONSTRAINT "pix_automatic_cycle_request_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "pix_automatic_cycle_request_pending_idx" ON "pix_automatic_cycle_request"("requested_at") WHERE "consumed_at" IS NULL;

ALTER TABLE "pix_automatic_cycle_request" ADD CONSTRAINT "pix_automatic_cycle_request_workspace_fkey"
  FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "pix_automatic_cycle_request" ADD CONSTRAINT "pix_automatic_cycle_request_shape"
  CHECK (("correlation_id" COLLATE "C") ~ '^[A-Za-z0-9._-]{8,64}$' AND ("consumed_at" IS NULL OR "consumed_at" >= "requested_at"));

-- CreateTable: último ciclo de cada workspace, para a consulta do facilitador.
CREATE TABLE "pix_automatic_workspace_cycle" (
    "workspace_id" UUID NOT NULL,
    "last_cycle_at" TIMESTAMPTZ(3) NOT NULL,
    "last_correlation_id" VARCHAR(64) NOT NULL,

    CONSTRAINT "pix_automatic_workspace_cycle_pkey" PRIMARY KEY ("workspace_id")
);

ALTER TABLE "pix_automatic_workspace_cycle" ADD CONSTRAINT "pix_automatic_workspace_cycle_workspace_fkey"
  FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "pix_automatic_workspace_cycle" ADD CONSTRAINT "pix_automatic_workspace_cycle_shape"
  CHECK (("last_correlation_id" COLLATE "C") ~ '^[A-Za-z0-9._-]{8,64}$');

-- Revisões e pedidos não mudam (o pedido só é marcado como consumido uma vez) nem são removidos.
CREATE FUNCTION "check_pix_automatic_processing_history"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  -- IFs aninhados: o PL/pgSQL avalia a expressão inteira, e a revisão não tem a coluna do pedido.
  IF TG_TABLE_NAME = 'pix_automatic_cycle_request' AND TG_OP = 'UPDATE' THEN
    IF OLD."consumed_at" IS NULL AND NEW."consumed_at" IS NOT NULL
       AND ROW(NEW."id", NEW."workspace_id", NEW."correlation_id", NEW."requested_at") IS NOT DISTINCT FROM ROW(OLD."id", OLD."workspace_id", OLD."correlation_id", OLD."requested_at") THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'histórico do processamento não muda' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "pix_automatic_processing_revision_immutable"
  BEFORE UPDATE OR DELETE ON "pix_automatic_processing_revision"
  FOR EACH ROW EXECUTE FUNCTION "check_pix_automatic_processing_history"();
CREATE TRIGGER "pix_automatic_cycle_request_immutable"
  BEFORE UPDATE OR DELETE ON "pix_automatic_cycle_request"
  FOR EACH ROW EXECUTE FUNCTION "check_pix_automatic_processing_history"();

CREATE FUNCTION "reject_pix_automatic_processing_truncate"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'histórico do processamento não é removido' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "pix_automatic_claim_no_truncate" BEFORE TRUNCATE ON "pix_automatic_claim"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_pix_automatic_processing_truncate"();
CREATE TRIGGER "pix_automatic_processing_revision_no_truncate" BEFORE TRUNCATE ON "pix_automatic_processing_revision"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_pix_automatic_processing_truncate"();
CREATE TRIGGER "pix_automatic_cycle_request_no_truncate" BEFORE TRUNCATE ON "pix_automatic_cycle_request"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_pix_automatic_processing_truncate"();

-- Privilégios: só as colunas usadas; instantes e identificadores pelo banco.
REVOKE ALL ON TABLE "pix_automatic_claim", "pix_automatic_processing_revision", "pix_automatic_cycle_request", "pix_automatic_workspace_cycle" FROM PUBLIC;
REVOKE ALL ON TABLE "pix_automatic_claim", "pix_automatic_processing_revision", "pix_automatic_cycle_request", "pix_automatic_workspace_cycle" FROM "finbank_runtime";
GRANT SELECT ON TABLE "pix_automatic_claim", "pix_automatic_processing_revision", "pix_automatic_cycle_request", "pix_automatic_workspace_cycle" TO "finbank_runtime";
GRANT INSERT ("occurrence_id", "workspace_id", "fencing_token", "worker_id", "clock_revision", "lease_expires_at")
  ON TABLE "pix_automatic_claim" TO "finbank_runtime";
GRANT UPDATE ("fencing_token", "worker_id", "clock_revision", "claimed_at", "lease_expires_at", "released_at")
  ON TABLE "pix_automatic_claim" TO "finbank_runtime";
GRANT INSERT ("workspace_id", "revision", "paused", "created_by") ON TABLE "pix_automatic_processing_revision" TO "finbank_runtime";
GRANT INSERT ("workspace_id", "correlation_id") ON TABLE "pix_automatic_cycle_request" TO "finbank_runtime";
GRANT UPDATE ("consumed_at") ON TABLE "pix_automatic_cycle_request" TO "finbank_runtime";
GRANT INSERT ("workspace_id", "last_cycle_at", "last_correlation_id") ON TABLE "pix_automatic_workspace_cycle" TO "finbank_runtime";
GRANT UPDATE ("last_cycle_at", "last_correlation_id") ON TABLE "pix_automatic_workspace_cycle" TO "finbank_runtime";
