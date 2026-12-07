// BR Code estático pelo próprio cliente: geração a partir de uma chave própria e ativa, e interpretação de um código
// colado ou lido, que resolve o destinatário no workspace. Nada é gravado nem movimentado (D31).
import type { DefectSwitch } from '../../education/application/defect-switch.js';
import type { WorkspaceAccess } from '../../identity/domain/workspace-access.js';
import type { PixKeyType } from '../../pix-key/domain/pix-key.js';
import type { PreviewResult, RecipientData } from '../../pix-payment/application/pix-payment.service.js';
import { formatAmount, parseAmount, presentRecipient, type Recipient } from '../../pix-payment/domain/pix-payment.js';
import { crc16, decodeStaticBrCode, encodeStaticBrCode, MAX_AMOUNT_CENTS, MERCHANT_CITY, presentationName } from '../domain/br-code.js';

export type OwnKeyResult =
  | { readonly kind: 'FOUND'; readonly keyType: PixKeyType; readonly key: string; readonly owner: RecipientData }
  | { readonly kind: 'NOT_FOUND' | 'ACCOUNT_BLOCKED' | 'ARCHIVED' };

/** Porta de leitura. O workspace e o cliente são sempre os do acesso confirmado. */
export interface BrCodeStore {
  /** Chave ativa do próprio cliente, com o estado da conta e da turma e os dados do cadastro; somente leitura. */
  ownKey(workspaceId: string, customerId: string, keyId: string): Promise<OwnKeyResult>;
  workspaceActive(workspaceId: string): Promise<boolean>;
}

/** A mesma resolução da prévia do PIX por chave (DEV-040): chave ativa do workspace, sem gravar nada. */
export interface RecipientResolver {
  preview(workspaceId: string, payerId: string, request: { readonly keyType: PixKeyType; readonly key: string }): Promise<PreviewResult>;
}

export interface GeneratedView {
  readonly payload: string;
  readonly keyType: PixKeyType;
  readonly key: string;
  readonly amount: string | null;
  readonly merchantName: string;
  readonly merchantCity: string;
}

export interface InterpretedView {
  readonly modality: 'STATIC';
  readonly keyType: PixKeyType;
  readonly keyRef: string;
  readonly amount: string | null;
  readonly currency: 'BRL';
  readonly recipient: Recipient;
}

export type BrCodeServiceErrorCode = 'NOT_FOUND' | 'KEY_NOT_FOUND' | 'SELF_TRANSFER' | 'ACCOUNT_BLOCKED' | 'WORKSPACE_ARCHIVED';

export class BrCodeServiceError extends Error {
  constructor(readonly code: BrCodeServiceErrorCode) {
    super(`BR Code recusado: ${code}.`);
    this.name = 'BrCodeServiceError';
  }
}

/** Campos recusados pelo formato (400), sem valores. */
export class InvalidBrCodeRequestError extends Error {
  constructor(readonly fields: readonly string[]) {
    super(`Pedido de BR Code inválido: ${fields.join(', ')}.`);
    this.name = 'InvalidBrCodeRequestError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function plainObject(body: unknown): body is Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body) && Object.getPrototypeOf(body) === Object.prototype;
}

/** `keyId` obrigatório e `amount` opcional (duas casas, maior que zero, até o limite da tag 54). Sem coerção. */
export function parseGenerateRequest(body: unknown): { keyId: string; amountCents: bigint | null } {
  if (!plainObject(body)) {
    throw new InvalidBrCodeRequestError(['keyId']);
  }
  const wrong: string[] = [];
  const keyId = body['keyId'];
  if (typeof keyId !== 'string' || !UUID.test(keyId)) {
    wrong.push('keyId');
  }
  let amountCents: bigint | null = null;
  if (body['amount'] !== undefined) {
    amountCents = parseAmount(body['amount']);
    if (amountCents === null || amountCents > MAX_AMOUNT_CENTS) {
      wrong.push('amount');
    }
  }
  if (wrong.length > 0) {
    throw new InvalidBrCodeRequestError(wrong.sort());
  }
  if (Object.keys(body).some((name) => name !== 'keyId' && name !== 'amount')) {
    throw new InvalidBrCodeRequestError([]);
  }
  return { keyId: keyId as string, amountCents };
}

/** Exatamente `payload`, texto. O conteúdo é validado pelo codec. */
export function parseInterpretRequest(body: unknown): string {
  if (!plainObject(body) || typeof body['payload'] !== 'string') {
    throw new InvalidBrCodeRequestError(['payload']);
  }
  if (Object.keys(body).length !== 1) {
    throw new InvalidBrCodeRequestError([]);
  }
  return body['payload'];
}

/** Nome do cadastro aprovado, ou a apresentação da prévia sem cadastro (e-mail mascarado), normalizado (D29). */
export function merchantNameOf(owner: RecipientData): string {
  const fromRegistration = owner.name === null ? '' : presentationName(owner.name);
  if (fromRegistration !== '') {
    return fromRegistration;
  }
  return presentationName(presentRecipient({ name: null, cpf: null, email: owner.email }).name);
}

/** Variante educacional, ativa só pela configuração da turma (catálogo em src/education). */
const INTERPRET_VARIANT = 'd-75453d24587b961c';

/** Texto recebido com os quatro caracteres finais recalculados sobre o restante. */
function restamped(raw: string): string {
  const text = raw.trim();
  return text.length < 4 ? text : text.slice(0, -4) + crc16(text.slice(0, -4));
}

export class BrCodeService {
  constructor(
    private readonly store: BrCodeStore,
    private readonly resolver: RecipientResolver,
    private readonly defects: DefectSwitch,
  ) {}

  async generate(access: WorkspaceAccess, body: unknown): Promise<GeneratedView> {
    const request = parseGenerateRequest(body);
    const result = await this.store.ownKey(access.workspaceId, access.identityId, request.keyId);
    switch (result.kind) {
      case 'ARCHIVED':
        throw new BrCodeServiceError('WORKSPACE_ARCHIVED');
      case 'NOT_FOUND':
        throw new BrCodeServiceError('KEY_NOT_FOUND');
      case 'ACCOUNT_BLOCKED':
        throw new BrCodeServiceError('ACCOUNT_BLOCKED');
      case 'FOUND': {
        const merchantName = merchantNameOf(result.owner);
        return Object.freeze({
          payload: encodeStaticBrCode({ key: result.key, amountCents: request.amountCents, merchantName }),
          keyType: result.keyType,
          key: result.key,
          amount: request.amountCents === null ? null : formatAmount(request.amountCents),
          merchantName,
          merchantCity: MERCHANT_CITY,
        });
      }
    }
  }

  async interpret(access: WorkspaceAccess, body: unknown): Promise<InterpretedView> {
    const payload = parseInterpretRequest(body);
    const variant = await this.defects.isActive({ workspaceId: access.workspaceId }, 'BR_CODE_INTERPRET', INTERPRET_VARIANT);
    const decoded = decodeStaticBrCode(variant ? restamped(payload) : payload);
    if (!(await this.store.workspaceActive(access.workspaceId))) {
      throw new BrCodeServiceError('WORKSPACE_ARCHIVED');
    }
    // Formato de chave do padrão que não existe no FinBank: o mesmo 404 de uma chave inexistente.
    if (decoded.keyType === null) {
      throw new BrCodeServiceError('KEY_NOT_FOUND');
    }
    const keyType = decoded.keyType;
    const result = await this.resolver.preview(access.workspaceId, access.identityId, { keyType, key: decoded.key });
    switch (result.kind) {
      case 'RESOLVED':
        return Object.freeze({
          modality: 'STATIC',
          keyType,
          keyRef: result.keyRef,
          amount: decoded.amountCents === null ? null : formatAmount(decoded.amountCents),
          currency: 'BRL',
          recipient: presentRecipient(result.recipient),
        });
      case 'NO_ACCOUNT':
        throw new BrCodeServiceError('NOT_FOUND');
      case 'PAYER_BLOCKED':
        throw new BrCodeServiceError('ACCOUNT_BLOCKED');
      case 'NOT_FOUND':
        throw new BrCodeServiceError('KEY_NOT_FOUND');
      case 'SELF':
        throw new BrCodeServiceError('SELF_TRANSFER');
    }
  }
}
