-- DEV-075: reiniciar turma. Turma nova com o mesmo alias, a anterior arquivada, preservada e referenciada (L3).
-- Migração aditiva.

-- Ligação com a turma anterior, alias guardado no arquivamento e instante do arquivamento.
ALTER TABLE "workspace"
  ADD COLUMN "previous_workspace_id" UUID,
  ADD COLUMN "archived_alias" VARCHAR(40),
  ADD COLUMN "archived_at" TIMESTAMPTZ(3);

-- Cada turma é reiniciada uma vez: uma única sucessora.
CREATE UNIQUE INDEX "workspace_previous_workspace_id_key" ON "workspace"("previous_workspace_id");

ALTER TABLE "workspace" ADD CONSTRAINT "workspace_previous_workspace_id_fkey"
  FOREIGN KEY ("previous_workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Arquivada se e só se tem instante de arquivamento; alias guardado só em turma arquivada e sem alias vigente.
ALTER TABLE "workspace" ADD CONSTRAINT "workspace_archive_shape"
  CHECK (("status" = 'ARCHIVED') = ("archived_at" IS NOT NULL)
     AND ("archived_alias" IS NULL OR ("status" = 'ARCHIVED' AND "alias" IS NULL))
     AND ("previous_workspace_id" IS NULL OR "previous_workspace_id" <> "id"));

-- O instante acompanha o estado, por qualquer caminho que mude o estado.
CREATE FUNCTION "stamp_workspace_archive"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."status" = 'ARCHIVED' AND NEW."archived_at" IS NULL THEN
    NEW."archived_at" := clock_timestamp();
  ELSIF NEW."status" = 'ACTIVE' THEN
    NEW."archived_at" := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "workspace_archive_stamp"
  BEFORE INSERT OR UPDATE OF "status" ON "workspace"
  FOR EACH ROW EXECUTE FUNCTION "stamp_workspace_archive"();

-- Registro de cada reinício: uma vez por turma, com a chave de idempotência e a impressão digital do pedido.
CREATE TABLE "workspace_reset" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "old_workspace_id" UUID NOT NULL,
    "new_workspace_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(128) NOT NULL,
    "fingerprint" CHAR(64) NOT NULL,
    "created_by" UUID NOT NULL,
    "correlation_id" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "workspace_reset_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "workspace_reset_distinct" CHECK ("old_workspace_id" <> "new_workspace_id"),
    CONSTRAINT "workspace_reset_fingerprint" CHECK ("fingerprint" ~ '^[0-9a-f]{64}$')
);

CREATE UNIQUE INDEX "workspace_reset_old_workspace_id_key" ON "workspace_reset"("old_workspace_id");
CREATE UNIQUE INDEX "workspace_reset_new_workspace_id_key" ON "workspace_reset"("new_workspace_id");

ALTER TABLE "workspace_reset" ADD CONSTRAINT "workspace_reset_old_workspace_id_fkey"
  FOREIGN KEY ("old_workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "workspace_reset" ADD CONSTRAINT "workspace_reset_new_workspace_id_fkey"
  FOREIGN KEY ("new_workspace_id") REFERENCES "workspace"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "workspace_reset" ADD CONSTRAINT "workspace_reset_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "user_identity"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- O registro nunca muda nem some, também para o dono.
CREATE FUNCTION "reject_workspace_reset_change"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'registro de reinício imutável' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "workspace_reset_immutable"
  BEFORE UPDATE OR DELETE ON "workspace_reset"
  FOR EACH ROW EXECUTE FUNCTION "reject_workspace_reset_change"();

CREATE TRIGGER "workspace_reset_no_truncate"
  BEFORE TRUNCATE ON "workspace_reset"
  FOR EACH STATEMENT EXECUTE FUNCTION "reject_workspace_reset_change"();

-- Reinício pela execução, sem dar a ela UPDATE em "workspace" nem INSERT em "workspace_membership": arquiva a turma
-- ativa em que o facilitador ativo informado tem vínculo, cria a sucessora com o alias e a modalidade, copia os vínculos
-- ativos de facilitador, revoga sessões e credenciais temporárias dos clientes da anterior e grava o registro.
-- Quem chama já segura a trava exclusiva da turma anterior; o FOR UPDATE garante a recusa de um segundo reinício.
CREATE FUNCTION "reset_workspace"(p_old UUID, p_facilitator UUID, p_key TEXT, p_fingerprint TEXT, p_correlation TEXT)
  RETURNS UUID
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  v_status "workspace_status";
  v_alias VARCHAR(40);
  v_modality "workspace_modality";
  v_new UUID;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public."user_identity" f
      JOIN public."workspace_membership" m ON m."identity_id" = f."id" AND m."status" = 'ACTIVE'
     WHERE f."id" = p_facilitator AND f."status" = 'ACTIVE' AND f."profile" = 'FACILITATOR' AND f."workspace_id" IS NULL
       AND m."workspace_id" = p_old
  ) THEN
    RAISE EXCEPTION 'reinício só por facilitador vinculado' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT "status", "alias", "modality" INTO v_status, v_alias, v_modality
    FROM public."workspace" WHERE "id" = p_old FOR UPDATE;
  IF v_status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'turma não está ativa' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  UPDATE public."workspace" SET "alias" = NULL, "archived_alias" = v_alias, "status" = 'ARCHIVED' WHERE "id" = p_old;
  INSERT INTO public."workspace" ("alias", "modality", "previous_workspace_id")
  VALUES (v_alias, v_modality, p_old) RETURNING "id" INTO v_new;

  INSERT INTO public."workspace_membership" ("workspace_id", "identity_id", "role", "status")
  SELECT v_new, m."identity_id", 'FACILITATOR', 'ACTIVE'
    FROM public."workspace_membership" m
   WHERE m."workspace_id" = p_old AND m."role" = 'FACILITATOR' AND m."status" = 'ACTIVE';

  UPDATE public."user_session" s SET "revoked_at" = clock_timestamp()
    FROM public."user_identity" c
   WHERE s."identity_id" = c."id" AND c."workspace_id" = p_old AND c."profile" = 'CUSTOMER' AND s."revoked_at" IS NULL;
  UPDATE public."temporary_credential" t SET "revoked_at" = clock_timestamp()
    FROM public."user_identity" c
   WHERE t."identity_id" = c."id" AND c."workspace_id" = p_old AND c."profile" = 'CUSTOMER'
     AND t."consumed_at" IS NULL AND t."revoked_at" IS NULL;

  INSERT INTO public."workspace_reset" ("old_workspace_id", "new_workspace_id", "idempotency_key", "fingerprint", "created_by", "correlation_id")
  VALUES (p_old, v_new, p_key, p_fingerprint, p_facilitator, p_correlation);
  RETURN v_new;
END;
$$;

REVOKE ALL ON FUNCTION "reset_workspace"(UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "reset_workspace"(UUID, UUID, TEXT, TEXT, TEXT) TO "finbank_runtime";

-- A execução só lê o registro; escrever é da função.
REVOKE ALL ON TABLE "workspace_reset" FROM PUBLIC;
REVOKE ALL ON TABLE "workspace_reset" FROM "finbank_runtime";
GRANT SELECT ON TABLE "workspace_reset" TO "finbank_runtime";
