-- DEV-036: preparação de turma nova a partir de seed. Migração aditiva.

-- Turma e vínculo do facilitador que pede, pela execução, sem dar a ela INSERT em "workspace" nem em
-- "workspace_membership": a função só cria o vínculo da própria identidade facilitadora ativa informada.
CREATE FUNCTION "create_prepared_workspace"(p_alias TEXT, p_modality "workspace_modality", p_facilitator UUID) RETURNS UUID
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  v_workspace UUID;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public."user_identity"
     WHERE "id" = p_facilitator AND "status" = 'ACTIVE' AND "profile" = 'FACILITATOR' AND "workspace_id" IS NULL
  ) THEN
    RAISE EXCEPTION 'preparação só por facilitador ativo' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public."workspace" ("alias", "modality") VALUES (p_alias, p_modality) RETURNING "id" INTO v_workspace;
  INSERT INTO public."workspace_membership" ("workspace_id", "identity_id", "role", "status")
  VALUES (v_workspace, p_facilitator, 'FACILITATOR', 'ACTIVE');
  RETURN v_workspace;
END;
$$;

REVOKE ALL ON FUNCTION "create_prepared_workspace"(TEXT, "workspace_modality", UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "create_prepared_workspace"(TEXT, "workspace_modality", UUID) TO "finbank_runtime";

-- CreateTable
CREATE TABLE "workspace_preparation" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "seed_id" VARCHAR(40) NOT NULL,
    "seed_version" INTEGER NOT NULL,
    "customers" INTEGER NOT NULL,
    "initial_credit_cents" BIGINT NOT NULL,
    "created_by" UUID NOT NULL,
    "correlation_id" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "workspace_preparation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspace_preparation_item" (
    "preparation_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "reference" VARCHAR(40) NOT NULL,
    "identity_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "operation_id" UUID,

    CONSTRAINT "workspace_preparation_item_pkey" PRIMARY KEY ("preparation_id", "reference")
);

-- CreateIndex
CREATE UNIQUE INDEX "workspace_preparation_workspace_id_key" ON "workspace_preparation"("workspace_id");
CREATE INDEX "workspace_preparation_created_by_idx" ON "workspace_preparation"("created_by");
CREATE UNIQUE INDEX "workspace_preparation_item_identity_id_key" ON "workspace_preparation_item"("identity_id");

-- AddForeignKey
ALTER TABLE "workspace_preparation" ADD CONSTRAINT "workspace_preparation_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "workspace_preparation" ADD CONSTRAINT "workspace_preparation_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "user_identity"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "workspace_preparation_item" ADD CONSTRAINT "workspace_preparation_item_preparation_id_fkey" FOREIGN KEY ("preparation_id") REFERENCES "workspace_preparation"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "workspace_preparation_item" ADD CONSTRAINT "workspace_preparation_item_identity_id_fkey" FOREIGN KEY ("identity_id") REFERENCES "user_identity"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "workspace_preparation_item" ADD CONSTRAINT "workspace_preparation_item_workspace_id_account_id_fkey" FOREIGN KEY ("workspace_id", "account_id") REFERENCES "account"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "workspace_preparation_item" ADD CONSTRAINT "workspace_preparation_item_workspace_id_operation_id_fkey" FOREIGN KEY ("workspace_id", "operation_id") REFERENCES "payment_operation"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Forma: seed e versão conhecidos pelo formato, 1 a 10 clientes, crédito não negativo, correlação segura.
ALTER TABLE "workspace_preparation" ADD CONSTRAINT "workspace_preparation_shape"
  CHECK (("seed_id" COLLATE "C") ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'
     AND "seed_version" >= 1
     AND "customers" BETWEEN 1 AND 10
     AND "initial_credit_cents" >= 0
     AND ("correlation_id" COLLATE "C") ~ '^[A-Za-z0-9._-]{8,64}$');

ALTER TABLE "workspace_preparation_item" ADD CONSTRAINT "workspace_preparation_item_shape"
  CHECK (("reference" COLLATE "C") ~ '^customer:[a-z]{2,30}$');

-- O item pertence à turma da preparação, e o cliente é dessa turma.
CREATE FUNCTION "check_workspace_preparation_item"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "workspace_preparation" WHERE "id" = NEW."preparation_id" AND "workspace_id" = NEW."workspace_id")
     OR NOT EXISTS (SELECT 1 FROM "user_identity" WHERE "id" = NEW."identity_id" AND "workspace_id" = NEW."workspace_id" AND "profile" = 'CUSTOMER') THEN
    RAISE EXCEPTION 'item de preparação fora da turma' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "workspace_preparation_item_same_workspace"
  BEFORE INSERT ON "workspace_preparation_item"
  FOR EACH ROW EXECUTE FUNCTION "check_workspace_preparation_item"();

-- Registro imutável, também para o dono.
CREATE FUNCTION "reject_workspace_preparation_change"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'registro de preparação imutável' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "workspace_preparation_immutable"
  BEFORE UPDATE OR DELETE ON "workspace_preparation"
  FOR EACH ROW EXECUTE FUNCTION "reject_workspace_preparation_change"();
CREATE TRIGGER "workspace_preparation_no_truncate"
  BEFORE TRUNCATE ON "workspace_preparation"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_workspace_preparation_change"();
CREATE TRIGGER "workspace_preparation_item_immutable"
  BEFORE UPDATE OR DELETE ON "workspace_preparation_item"
  FOR EACH ROW EXECUTE FUNCTION "reject_workspace_preparation_change"();
CREATE TRIGGER "workspace_preparation_item_no_truncate"
  BEFORE TRUNCATE ON "workspace_preparation_item"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_workspace_preparation_change"();

-- Privilégios: a execução lê e insere, sem escolher identificador nem instante.
REVOKE ALL ON TABLE "workspace_preparation", "workspace_preparation_item" FROM PUBLIC;
REVOKE ALL ON TABLE "workspace_preparation", "workspace_preparation_item" FROM "finbank_runtime";
GRANT SELECT ON TABLE "workspace_preparation", "workspace_preparation_item" TO "finbank_runtime";
GRANT INSERT ("workspace_id", "seed_id", "seed_version", "customers", "initial_credit_cents", "created_by", "correlation_id")
  ON TABLE "workspace_preparation" TO "finbank_runtime";
GRANT INSERT ("preparation_id", "workspace_id", "reference", "identity_id", "account_id", "operation_id")
  ON TABLE "workspace_preparation_item" TO "finbank_runtime";
