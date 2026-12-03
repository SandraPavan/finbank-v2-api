-- DEV-054: autorização de recorrência mensal entre dois clientes do mesmo workspace. Migração aditiva.
-- Não movimenta saldo: nenhuma ligação com operações ou ledger. O estado só avança pelas transições permitidas.

-- CreateEnum
CREATE TYPE "pix_automatic_status" AS ENUM ('PENDING', 'ACTIVE', 'REJECTED', 'CANCELLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "pix_automatic_actor" AS ENUM ('RECEIVER', 'PAYER', 'SYSTEM');

-- CreateTable
CREATE TABLE "pix_automatic_authorization" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "receiver_identity_id" UUID NOT NULL,
    "receiver_account_id" UUID NOT NULL,
    "payer_identity_id" UUID NOT NULL,
    "payer_account_id" UUID NOT NULL,
    "payer_key_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(128) NOT NULL,
    "request_fingerprint" CHAR(64) NOT NULL,
    "description" VARCHAR(140) NOT NULL,
    "default_amount_cents" BIGINT NOT NULL,
    "suggested_limit_cents" BIGINT NOT NULL,
    "approved_limit_cents" BIGINT,
    "due_day" SMALLINT NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE,
    "created_clock_revision" INTEGER NOT NULL,
    "status" "pix_automatic_status" NOT NULL,
    "status_changed_by" "pix_automatic_actor",
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "status_changed_at" TIMESTAMPTZ(3),

    CONSTRAINT "pix_automatic_authorization_pkey" PRIMARY KEY ("id")
);

-- Idempotência da solicitação: workspace, recebedor e chave do pedido.
CREATE UNIQUE INDEX "pix_automatic_authorization_idempotency_key"
  ON "pix_automatic_authorization"("workspace_id", "receiver_identity_id", "idempotency_key");

-- Listas de cada parte e varredura de expiração na mudança do relógio.
CREATE INDEX "pix_automatic_authorization_receiver_list_idx"
  ON "pix_automatic_authorization"("workspace_id", "receiver_identity_id", "created_at" DESC, "id" DESC);
CREATE INDEX "pix_automatic_authorization_payer_list_idx"
  ON "pix_automatic_authorization"("workspace_id", "payer_identity_id", "created_at" DESC, "id" DESC);
CREATE INDEX "pix_automatic_authorization_status_idx"
  ON "pix_automatic_authorization"("workspace_id", "status");

-- AddForeignKey: as duas partes são clientes com conta no mesmo workspace.
ALTER TABLE "pix_automatic_authorization" ADD CONSTRAINT "pix_automatic_authorization_receiver_fkey"
  FOREIGN KEY ("receiver_identity_id", "workspace_id", "receiver_account_id") REFERENCES "customer_account"("identity_id", "workspace_id", "account_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "pix_automatic_authorization" ADD CONSTRAINT "pix_automatic_authorization_payer_fkey"
  FOREIGN KEY ("payer_identity_id", "workspace_id", "payer_account_id") REFERENCES "customer_account"("identity_id", "workspace_id", "account_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey: a chave pela qual o pagador foi indicado, do mesmo workspace.
ALTER TABLE "pix_automatic_authorization" ADD CONSTRAINT "pix_automatic_authorization_payer_key_fkey"
  FOREIGN KEY ("workspace_id", "payer_key_id") REFERENCES "pix_key"("workspace_id", "id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Forma: valores positivos, limite aprovado entre o valor padrão e o sugerido, datas e dia coerentes, partes distintas;
-- quem mudou o estado combina com o estado; limite aprovado só depois da aprovação.
ALTER TABLE "pix_automatic_authorization" ADD CONSTRAINT "pix_automatic_authorization_shape"
  CHECK ("default_amount_cents" > 0
     AND "suggested_limit_cents" >= "default_amount_cents"
     AND ("approved_limit_cents" IS NULL OR "approved_limit_cents" BETWEEN "default_amount_cents" AND "suggested_limit_cents")
     AND "due_day" BETWEEN 1 AND 31
     AND ("end_date" IS NULL OR "end_date" >= "start_date")
     AND "receiver_identity_id" <> "payer_identity_id"
     AND "created_clock_revision" >= 0
     AND char_length("description") BETWEEN 1 AND 140
     AND ("idempotency_key" COLLATE "C") ~ '^[A-Za-z0-9_-]{8,128}$'
     AND ("request_fingerprint" COLLATE "C") ~ '^[0-9a-f]{64}$'
     AND ("status" = 'PENDING') = ("status_changed_by" IS NULL)
     AND ("status" = 'PENDING') = ("status_changed_at" IS NULL)
     AND ("status" <> 'ACTIVE' OR "approved_limit_cents" IS NOT NULL)
     AND ("status" NOT IN ('PENDING', 'REJECTED') OR "approved_limit_cents" IS NULL)
     AND ("status" <> 'ACTIVE' OR "status_changed_by" = 'PAYER')
     AND ("status" <> 'REJECTED' OR "status_changed_by" = 'PAYER')
     AND ("status" <> 'CANCELLED' OR "status_changed_by" IN ('RECEIVER', 'PAYER'))
     AND ("status" <> 'EXPIRED' OR "status_changed_by" = 'SYSTEM'));

-- Nasce PENDING, e a chave indicada é do próprio pagador.
CREATE FUNCTION "check_pix_automatic_authorization_creation"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."status" <> 'PENDING' OR NEW."approved_limit_cents" IS NOT NULL THEN
    RAISE EXCEPTION 'autorização nasce pendente' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "pix_key" k
     WHERE k."id" = NEW."payer_key_id" AND k."workspace_id" = NEW."workspace_id" AND k."identity_id" = NEW."payer_identity_id"
  ) THEN
    RAISE EXCEPTION 'chave indicada não é do pagador' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "pix_automatic_authorization_creation"
  BEFORE INSERT ON "pix_automatic_authorization"
  FOR EACH ROW EXECUTE FUNCTION "check_pix_automatic_authorization_creation"();

-- Ciclo de vida: só PENDING → ACTIVE | REJECTED | CANCELLED | EXPIRED e ACTIVE → CANCELLED | EXPIRED; terminais nunca
-- voltam; o limite aprovado só é gravado na aprovação; demais colunas imutáveis; o instante da mudança é do banco;
-- sem remoção, também para o dono.
CREATE FUNCTION "check_pix_automatic_authorization_change"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'autorização não é removida' USING ERRCODE = 'restrict_violation';
  END IF;
  IF ROW(NEW."id", NEW."workspace_id", NEW."receiver_identity_id", NEW."receiver_account_id", NEW."payer_identity_id", NEW."payer_account_id",
         NEW."payer_key_id", NEW."idempotency_key", NEW."request_fingerprint", NEW."description", NEW."default_amount_cents",
         NEW."suggested_limit_cents", NEW."due_day", NEW."start_date", NEW."end_date", NEW."created_clock_revision", NEW."created_at")
     IS DISTINCT FROM
     ROW(OLD."id", OLD."workspace_id", OLD."receiver_identity_id", OLD."receiver_account_id", OLD."payer_identity_id", OLD."payer_account_id",
         OLD."payer_key_id", OLD."idempotency_key", OLD."request_fingerprint", OLD."description", OLD."default_amount_cents",
         OLD."suggested_limit_cents", OLD."due_day", OLD."start_date", OLD."end_date", OLD."created_clock_revision", OLD."created_at") THEN
    RAISE EXCEPTION 'termos da autorização imutáveis' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT ((OLD."status" = 'PENDING' AND NEW."status" IN ('ACTIVE', 'REJECTED', 'CANCELLED', 'EXPIRED'))
       OR (OLD."status" = 'ACTIVE' AND NEW."status" IN ('CANCELLED', 'EXPIRED'))) THEN
    RAISE EXCEPTION 'transição de estado não permitida' USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW."status" = 'ACTIVE') <> (NEW."approved_limit_cents" IS DISTINCT FROM OLD."approved_limit_cents") THEN
    RAISE EXCEPTION 'limite aprovado só na aprovação' USING ERRCODE = 'restrict_violation';
  END IF;
  NEW."status_changed_at" := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE TRIGGER "pix_automatic_authorization_lifecycle"
  BEFORE UPDATE OR DELETE ON "pix_automatic_authorization"
  FOR EACH ROW EXECUTE FUNCTION "check_pix_automatic_authorization_change"();

CREATE FUNCTION "reject_pix_automatic_authorization_truncate"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'autorização não é removida' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "pix_automatic_authorization_no_truncate"
  BEFORE TRUNCATE ON "pix_automatic_authorization"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_pix_automatic_authorization_truncate"();

-- Privilégios: a execução lê, insere sem escolher identificador nem instantes e muda só o estado, o limite aprovado e
-- quem mudou; o instante da mudança vem do gatilho.
REVOKE ALL ON TABLE "pix_automatic_authorization" FROM PUBLIC;
REVOKE ALL ON TABLE "pix_automatic_authorization" FROM "finbank_runtime";
GRANT SELECT ON TABLE "pix_automatic_authorization" TO "finbank_runtime";
GRANT INSERT ("workspace_id", "receiver_identity_id", "receiver_account_id", "payer_identity_id", "payer_account_id", "payer_key_id",
              "idempotency_key", "request_fingerprint", "description", "default_amount_cents", "suggested_limit_cents", "due_day",
              "start_date", "end_date", "created_clock_revision", "status")
  ON TABLE "pix_automatic_authorization" TO "finbank_runtime";
GRANT UPDATE ("status", "approved_limit_cents", "status_changed_by") ON TABLE "pix_automatic_authorization" TO "finbank_runtime";
