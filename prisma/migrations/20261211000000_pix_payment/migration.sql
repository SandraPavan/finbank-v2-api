-- DEV-040: intenção de pagamento PIX por chave (concluída ou recusada). Migração aditiva.
-- Concluída aponta para a operação do núcleo; recusada guarda o motivo e não tem lançamento.

-- CreateEnum
CREATE TYPE "pix_payment_status" AS ENUM ('COMPLETED', 'REJECTED');

-- CreateEnum
CREATE TYPE "pix_payment_rejection" AS ENUM ('RECIPIENT_CHANGED', 'SELF_TRANSFER', 'RECIPIENT_UNAVAILABLE', 'PAYER_ACCOUNT_BLOCKED', 'INSUFFICIENT_FUNDS');

-- Alvo da chave estrangeira composta: a chave do destinatário é sempre do mesmo workspace.
CREATE UNIQUE INDEX "pix_key_workspace_id_id_key" ON "pix_key"("workspace_id", "id");

-- CreateTable
CREATE TABLE "pix_payment" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "payer_identity_id" UUID NOT NULL,
    "payer_account_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(128) NOT NULL,
    "request_fingerprint" CHAR(64) NOT NULL,
    "key_type" "pix_key_type" NOT NULL,
    "amount_cents" BIGINT NOT NULL,
    "reviewed_key_id" UUID NOT NULL,
    "recipient_key_id" UUID,
    "status" "pix_payment_status" NOT NULL,
    "rejection_reason" "pix_payment_rejection",
    "operation_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "pix_payment_pkey" PRIMARY KEY ("id")
);

-- Idempotência: workspace, pagador e chave do pedido.
CREATE UNIQUE INDEX "pix_payment_workspace_id_payer_identity_id_idempotency_key_key" ON "pix_payment"("workspace_id", "payer_identity_id", "idempotency_key");

-- Uma operação do núcleo pertence a no máximo uma intenção.
CREATE UNIQUE INDEX "pix_payment_operation_id_key" ON "pix_payment"("operation_id");

-- CreateIndex
CREATE INDEX "pix_payment_payer_identity_id_created_at_idx" ON "pix_payment"("payer_identity_id", "created_at");

-- AddForeignKey
ALTER TABLE "pix_payment" ADD CONSTRAINT "pix_payment_payer_fkey"
  FOREIGN KEY ("payer_identity_id", "workspace_id", "payer_account_id") REFERENCES "customer_account"("identity_id", "workspace_id", "account_id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "pix_payment" ADD CONSTRAINT "pix_payment_recipient_key_fkey"
  FOREIGN KEY ("workspace_id", "recipient_key_id") REFERENCES "pix_key"("workspace_id", "id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "pix_payment" ADD CONSTRAINT "pix_payment_operation_fkey"
  FOREIGN KEY ("workspace_id", "operation_id") REFERENCES "payment_operation"("workspace_id", "id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Concluída: operação, chave do destinatário e nenhum motivo. Recusada: motivo e nenhuma operação;
-- só "destinatário mudou" pode não ter chave atual.
ALTER TABLE "pix_payment" ADD CONSTRAINT "pix_payment_shape"
  CHECK ("amount_cents" > 0
     AND ("idempotency_key" COLLATE "C") ~ '^[A-Za-z0-9_-]{8,128}$'
     AND ("request_fingerprint" COLLATE "C") ~ '^[0-9a-f]{64}$'
     AND ("status" = 'COMPLETED') = ("operation_id" IS NOT NULL)
     AND ("status" = 'COMPLETED') = ("rejection_reason" IS NULL)
     AND ("recipient_key_id" IS NOT NULL OR "rejection_reason" = 'RECIPIENT_CHANGED'));

-- A intenção concluída corresponde à sua operação: transferência PIX por chave, da conta do pagador para a conta
-- da chave do destinatário, com o mesmo valor.
CREATE FUNCTION "check_pix_payment_operation"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."status" = 'COMPLETED' AND NOT EXISTS (
    SELECT 1 FROM "payment_operation" o
      JOIN "pix_key" k ON k."id" = NEW."recipient_key_id" AND k."workspace_id" = NEW."workspace_id"
     WHERE o."id" = NEW."operation_id" AND o."workspace_id" = NEW."workspace_id"
       AND o."type" = 'TRANSFER' AND o."modality" = 'PIX_KEY'
       AND o."debit_account_id" = NEW."payer_account_id" AND o."credit_account_id" = k."account_id"
       AND o."amount_cents" = NEW."amount_cents"
  ) THEN
    RAISE EXCEPTION 'intenção concluída sem a operação correspondente' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "pix_payment_matches_operation"
  BEFORE INSERT ON "pix_payment"
  FOR EACH ROW EXECUTE FUNCTION "check_pix_payment_operation"();

-- Registro imutável, também para o dono.
CREATE FUNCTION "reject_pix_payment_change"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'intenção de pagamento imutável' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "pix_payment_immutable"
  BEFORE UPDATE OR DELETE ON "pix_payment"
  FOR EACH ROW EXECUTE FUNCTION "reject_pix_payment_change"();

CREATE TRIGGER "pix_payment_no_truncate"
  BEFORE TRUNCATE ON "pix_payment"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_pix_payment_change"();

-- Privilégios: a execução lê e insere, sem escolher identificador nem instante.
REVOKE ALL ON TABLE "pix_payment" FROM PUBLIC;
REVOKE ALL ON TABLE "pix_payment" FROM "finbank_runtime";
GRANT SELECT ON TABLE "pix_payment" TO "finbank_runtime";
GRANT INSERT ("workspace_id", "payer_identity_id", "payer_account_id", "idempotency_key", "request_fingerprint", "key_type", "amount_cents",
              "reviewed_key_id", "recipient_key_id", "status", "rejection_reason", "operation_id")
  ON TABLE "pix_payment" TO "finbank_runtime";
