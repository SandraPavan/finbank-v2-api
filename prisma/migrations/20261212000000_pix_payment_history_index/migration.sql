-- DEV-041: histórico de pagamentos do pagador, do mais recente ao mais antigo, com desempate pelo id. Migração aditiva.

-- CreateIndex
CREATE INDEX "pix_payment_workspace_id_payer_identity_id_created_at_id_idx" ON "pix_payment"("workspace_id", "payer_identity_id", "created_at" DESC, "id" DESC);
