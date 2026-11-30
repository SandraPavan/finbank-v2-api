-- DEV-038: chaves PIX do cliente (cadastro, consulta e exclusão lógica). Migração aditiva.

-- CreateEnum
CREATE TYPE "pix_key_type" AS ENUM ('CPF', 'EMAIL', 'PHONE', 'RANDOM');

-- CreateEnum
CREATE TYPE "pix_key_status" AS ENUM ('REQUESTED', 'ACTIVE', 'DELETED');

-- Alvo da chave estrangeira composta: cliente, workspace e conta sempre coerentes.
CREATE UNIQUE INDEX "customer_account_identity_id_workspace_id_account_id_key"
  ON "customer_account"("identity_id", "workspace_id", "account_id");

-- CreateTable
CREATE TABLE "pix_key" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "identity_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "type" "pix_key_type" NOT NULL,
    "value" VARCHAR(254) NOT NULL,
    "status" "pix_key_status" NOT NULL,
    "idempotency_key" VARCHAR(128) NOT NULL,
    "request_fingerprint" CHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "pix_key_pkey" PRIMARY KEY ("id")
);

-- Uma chave ativa identifica uma só conta no workspace; registros excluídos ficam fora do índice.
CREATE UNIQUE INDEX "pix_key_active_value_key" ON "pix_key"("workspace_id", "value") WHERE "status" = 'ACTIVE';

-- Idempotência do cadastro: workspace, cliente e chave do pedido.
CREATE UNIQUE INDEX "pix_key_workspace_id_identity_id_idempotency_key_key" ON "pix_key"("workspace_id", "identity_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "pix_key_identity_id_created_at_idx" ON "pix_key"("identity_id", "created_at");

-- AddForeignKey
ALTER TABLE "pix_key" ADD CONSTRAINT "pix_key_customer_account_fkey"
  FOREIGN KEY ("identity_id", "workspace_id", "account_id") REFERENCES "customer_account"("identity_id", "workspace_id", "account_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Forma: REQUESTED nunca é gravado (ativação síncrona); data de exclusão só em DELETED; valor canônico por tipo.
ALTER TABLE "pix_key" ADD CONSTRAINT "pix_key_shape"
  CHECK ("status" <> 'REQUESTED'
     AND ("status" = 'DELETED') = ("deleted_at" IS NOT NULL)
     AND ("idempotency_key" COLLATE "C") ~ '^[A-Za-z0-9_-]{8,128}$'
     AND ("request_fingerprint" COLLATE "C") ~ '^[0-9a-f]{64}$'
     AND CASE "type"
           WHEN 'CPF' THEN ("value" COLLATE "C") ~ '^[0-9]{11}$'
           WHEN 'PHONE' THEN ("value" COLLATE "C") ~ '^\+55[1-9]{2}9[0-9]{8}$'
           WHEN 'RANDOM' THEN ("value" COLLATE "C") ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
           WHEN 'EMAIL' THEN "value" = lower(btrim("value")) AND ("value" COLLATE "C") ~ '^[^@[:space:]]+@[^@[:space:]]+$'
         END);

-- Limite de cinco chaves ativas por cliente, protegido no banco: a trava por cliente serializa os cadastros.
CREATE FUNCTION "check_pix_key_active_limit"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('finbank:pix-key-owner:' || NEW."identity_id"::text, 0));
  IF (SELECT count(*) FROM "pix_key"
       WHERE "workspace_id" = NEW."workspace_id" AND "identity_id" = NEW."identity_id" AND "status" = 'ACTIVE') >= 5 THEN
    RAISE EXCEPTION 'limite de chaves ativas atingido' USING ERRCODE = 'PK001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "pix_key_active_limit"
  BEFORE INSERT ON "pix_key"
  FOR EACH ROW WHEN (NEW."status" = 'ACTIVE') EXECUTE FUNCTION "check_pix_key_active_limit"();

-- Ciclo de vida: só ACTIVE → DELETED, com a data de exclusão; demais colunas imutáveis; sem remoção.
CREATE FUNCTION "check_pix_key_change"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE'
     OR OLD."status" <> 'ACTIVE' OR NEW."status" <> 'DELETED' OR NEW."deleted_at" IS NULL
     OR NEW."id" <> OLD."id" OR NEW."workspace_id" <> OLD."workspace_id" OR NEW."identity_id" <> OLD."identity_id"
     OR NEW."account_id" <> OLD."account_id" OR NEW."type" <> OLD."type" OR NEW."value" <> OLD."value"
     OR NEW."idempotency_key" <> OLD."idempotency_key" OR NEW."request_fingerprint" <> OLD."request_fingerprint"
     OR NEW."created_at" <> OLD."created_at" THEN
    RAISE EXCEPTION 'chave PIX: só a exclusão lógica de uma chave ativa é permitida' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "pix_key_lifecycle"
  BEFORE UPDATE OR DELETE ON "pix_key"
  FOR EACH ROW EXECUTE FUNCTION "check_pix_key_change"();

CREATE FUNCTION "reject_pix_key_truncate"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'chave PIX: histórico preservado' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "pix_key_no_truncate"
  BEFORE TRUNCATE ON "pix_key"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_pix_key_truncate"();

-- Privilégios: a execução lê, insere sem escolher identificador nem instante, e só marca a exclusão.
REVOKE ALL ON TABLE "pix_key" FROM PUBLIC;
REVOKE ALL ON TABLE "pix_key" FROM "finbank_runtime";
GRANT SELECT ON TABLE "pix_key" TO "finbank_runtime";
GRANT INSERT ("workspace_id", "identity_id", "account_id", "type", "value", "status", "idempotency_key", "request_fingerprint")
  ON TABLE "pix_key" TO "finbank_runtime";
GRANT UPDATE ("status", "deleted_at") ON TABLE "pix_key" TO "finbank_runtime";
