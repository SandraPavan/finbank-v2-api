-- DEV-049: modalidade da intenção PIX (chave, Copia e Cola ou QR estático). Migração aditiva.
-- As intenções já gravadas são todas por chave: a coluna nasce com PIX_KEY para elas (valor padrão constante,
-- sem reescrever a tabela nem disparar o trigger de imutabilidade) e perde o padrão em seguida, para que toda
-- inserção nova declare a modalidade.

ALTER TABLE "pix_payment" ADD COLUMN "modality" "payment_modality" NOT NULL DEFAULT 'PIX_KEY';
ALTER TABLE "pix_payment" ALTER COLUMN "modality" DROP DEFAULT;

-- A intenção concluída corresponde à sua operação: transferência na mesma modalidade, da conta do pagador para a
-- conta da chave do destinatário, com o mesmo valor.
CREATE OR REPLACE FUNCTION "check_pix_payment_operation"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."status" = 'COMPLETED' AND NOT EXISTS (
    SELECT 1 FROM "payment_operation" o
      JOIN "pix_key" k ON k."id" = NEW."recipient_key_id" AND k."workspace_id" = NEW."workspace_id"
     WHERE o."id" = NEW."operation_id" AND o."workspace_id" = NEW."workspace_id"
       AND o."type" = 'TRANSFER' AND o."modality" = NEW."modality"
       AND o."debit_account_id" = NEW."payer_account_id" AND o."credit_account_id" = k."account_id"
       AND o."amount_cents" = NEW."amount_cents"
  ) THEN
    RAISE EXCEPTION 'intenção concluída sem a operação correspondente' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

GRANT INSERT ("modality") ON TABLE "pix_payment" TO "finbank_runtime";
