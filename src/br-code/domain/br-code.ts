// BR Code estático (Copia e Cola e QR): codec TLV do subconjunto suportado, CRC e nome de apresentação.
// Domínio puro: nada de rede, banco ou HTTP. A identidade do destinatário nunca vem do código; só a chave é usada,
// e ela é resolvida de novo no workspace a cada uso.
import { isRandomKey, normalizeKeyInput, type PixKeyType } from '../../pix-key/domain/pix-key.js';
import { formatAmount } from '../../pix-payment/domain/pix-payment.js';

/** Identificador do arranjo Pix no template de conta (IDs 26 a 51); comparado sem diferenciar maiúsculas. */
export const PIX_GUI = 'br.gov.bcb.pix';
/** Cidade de apresentação, igual para todos os códigos (D28). */
export const MERCHANT_CITY = 'SAO PAULO';
/** Marcador de "sem referência" do padrão: o código é reutilizável e o txid não identifica pagamento (D30). */
export const NO_REFERENCE = '***';
/** Teto próprio do payload, em caracteres ASCII. */
export const MAX_PAYLOAD_LENGTH = 512;
export const MAX_NAME_LENGTH = 25;
export const MAX_CITY_LENGTH = 15;
/** Maior chave que cabe no template 26 sem infoAdicional: 99 − (4 + 14) − 4. */
export const MAX_KEY_LENGTH = 77;
/** Maior valor representável na tag 54 (`\d{1,10}\.\d{2}`), em centavos. */
export const MAX_AMOUNT_CENTS = 999_999_999_999n;

export type BrCodeErrorCode = 'INVALID' | 'UNSUPPORTED';

/** Recusa do código colado ou lido, sem detalhe e sem o conteúdo recebido. */
export class BrCodeError extends Error {
  constructor(readonly code: BrCodeErrorCode) {
    super(code === 'INVALID' ? 'BR Code inválido.' : 'BR Code fora do subconjunto suportado.');
    this.name = 'BrCodeError';
  }
}

/** A chave existe, mas não cabe no template do BR Code; nunca é truncada. */
export class BrCodeKeyNotRepresentableError extends Error {
  constructor() {
    super('Chave PIX não representável no BR Code.');
    this.name = 'BrCodeKeyNotRepresentableError';
  }
}

/** CRC-16/CCITT-FALSE: polinômio 0x1021, valor inicial 0xFFFF, quatro dígitos hexadecimais em maiúsculas. */
export function crc16(text: string): string {
  let crc = 0xffff;
  for (let i = 0; i < text.length; i += 1) {
    crc ^= (text.charCodeAt(i) & 0xff) << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function tlv(tag: string, value: string): string {
  if (value.length < 1 || value.length > 99) {
    throw new RangeError('Campo TLV fora do tamanho.');
  }
  return `${tag}${value.length.toString(10).padStart(2, '0')}${value}`;
}

const PRINTABLE_ASCII = /^[\x20-\x7E]+$/;

/**
 * Nome de apresentação (D29): sem acentos, em maiúsculas, só ASCII imprimível, espaços simples e no máximo 25
 * caracteres. Vazio quando nada sobra.
 */
export function presentationName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH)
    .trimEnd();
}

export interface StaticBrCodeInput {
  /** Chave na forma canônica do cadastro. */
  readonly key: string;
  readonly amountCents: bigint | null;
  /** Já normalizado por `presentationName`. */
  readonly merchantName: string;
}

/** Payload estático na ordem fixa: 00, 26 (00, 01), 52, 53, [54], 58, 59, 60, 62 (05) e 63. Determinístico. */
export function encodeStaticBrCode(input: StaticBrCodeInput): string {
  if (input.key.length < 1 || input.key.length > MAX_KEY_LENGTH) {
    throw new BrCodeKeyNotRepresentableError();
  }
  if (input.amountCents !== null && (input.amountCents <= 0n || input.amountCents > MAX_AMOUNT_CENTS)) {
    throw new RangeError('Valor fora do BR Code.');
  }
  if (input.merchantName.length > MAX_NAME_LENGTH || !PRINTABLE_ASCII.test(input.merchantName)) {
    throw new RangeError('Nome de apresentação fora do BR Code.');
  }
  const body =
    tlv('00', '01') +
    tlv('26', tlv('00', PIX_GUI) + tlv('01', input.key)) +
    tlv('52', '0000') +
    tlv('53', '986') +
    (input.amountCents === null ? '' : tlv('54', formatAmount(input.amountCents))) +
    tlv('58', 'BR') +
    tlv('59', input.merchantName) +
    tlv('60', MERCHANT_CITY) +
    tlv('62', tlv('05', NO_REFERENCE)) +
    '6304';
  return body + crc16(body);
}

interface Field {
  readonly tag: string;
  readonly value: string;
}

const TWO_DIGITS = /^[0-9]{2}$/;

/** Campos TLV de `text`, em ordem; tamanho que não fecha, tag repetida ou tamanho zero: inválido. */
function readFields(text: string): Field[] {
  const fields: Field[] = [];
  const seen = new Set<string>();
  let i = 0;
  while (i < text.length) {
    const tag = text.slice(i, i + 2);
    const length = text.slice(i + 2, i + 4);
    if (!TWO_DIGITS.test(tag) || !TWO_DIGITS.test(length)) {
      throw new BrCodeError('INVALID');
    }
    const size = Number(length);
    const end = i + 4 + size;
    if (size === 0 || end > text.length || seen.has(tag)) {
      throw new BrCodeError('INVALID');
    }
    seen.add(tag);
    fields.push({ tag, value: text.slice(i + 4, end) });
    i = end;
  }
  return fields;
}

function subfields(value: string): Map<string, string> {
  return new Map(readFields(value).map((field) => [field.tag, field.value]));
}

/** Espaços e quebras de linha só nas pontas, sem expressão regular (entrada não confiável). */
function trimEnds(raw: string): string {
  const blank = (char: string | undefined) => char === ' ' || char === '\t' || char === '\r' || char === '\n';
  let start = 0;
  let end = raw.length;
  while (start < end && blank(raw[start])) {
    start += 1;
  }
  while (end > start && blank(raw[end - 1])) {
    end -= 1;
  }
  return raw.slice(start, end);
}

export interface DecodedBrCode {
  /** null: formato de chave válido no padrão, mas inexistente no FinBank (CNPJ, aleatória fora do UUID v4). */
  readonly keyType: PixKeyType | null;
  /** Chave na forma canônica. */
  readonly key: string;
  readonly amountCents: bigint | null;
}

const AMOUNT = /^([0-9]{1,10})\.([0-9]{2})$/;
const REFERENCE = /^(\*\*\*|[A-Za-z0-9]{1,25})$/;
const ANY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CNPJ = /^[0-9A-Z]{12}[0-9]{2}$/;

/** Tipo e forma canônica da chave pelo formato do padrão; inválido quando não é chave nenhuma. */
function keyOf(raw: string): { keyType: PixKeyType | null; key: string } {
  let keyType: PixKeyType | null;
  if (ANY_UUID.test(raw)) {
    const key = raw.toLowerCase();
    return { keyType: isRandomKey(key) ? 'RANDOM' : null, key };
  } else if (/^[0-9]{11}$/.test(raw)) {
    keyType = 'CPF';
  } else if (CNPJ.test(raw)) {
    return { keyType: null, key: raw };
  } else if (/^\+[0-9]{1,20}$/.test(raw)) {
    keyType = 'PHONE';
  } else if (raw.includes('@')) {
    keyType = 'EMAIL';
  } else {
    throw new BrCodeError('INVALID');
  }
  const key = normalizeKeyInput(keyType, raw);
  if (key === null) {
    throw new BrCodeError('INVALID');
  }
  return { keyType, key };
}

/**
 * Interpreta um BR Code estático do subconjunto suportado. Validação estrutural primeiro (ASCII, tamanho, TLV, ordem,
 * CRC); campo com formato errado é inválido; modalidade fora do MVP (dinâmico, URL, composto, uso único, saque,
 * gorjeta, outra moeda ou outro país) é não suportada. Nome, cidade e txid não têm efeito.
 */
export function decodeStaticBrCode(raw: string): DecodedBrCode {
  const text = trimEnds(raw);
  if (text.length === 0 || text.length > MAX_PAYLOAD_LENGTH || !PRINTABLE_ASCII.test(text)) {
    throw new BrCodeError('INVALID');
  }
  const fields = readFields(text);
  const first = fields[0];
  const last = fields.at(-1);
  if (first?.tag !== '00' || first.value !== '01' || last?.tag !== '63' || !/^[0-9A-Fa-f]{4}$/.test(last.value)) {
    throw new BrCodeError('INVALID');
  }
  if (crc16(text.slice(0, -4)) !== last.value.toUpperCase()) {
    throw new BrCodeError('INVALID');
  }

  let unsupported = false;
  const pixAccounts: Map<string, string>[] = [];
  const present = new Set<string>();
  let amountCents: bigint | null = null;
  for (const { tag, value } of fields.slice(1, -1)) {
    const id = Number(tag);
    present.add(tag);
    if (tag === '01') {
      if (value === '12') {
        unsupported = true;
      } else if (value !== '11') {
        throw new BrCodeError('INVALID');
      }
    } else if (id >= 2 && id <= 25) {
      // Outros arranjos (primitivos): ignorados.
    } else if (id >= 26 && id <= 51) {
      const template = subfields(value);
      if (template.get('00')?.toLowerCase() === PIX_GUI) {
        pixAccounts.push(template);
      }
    } else if (tag === '52') {
      if (!/^[0-9]{4}$/.test(value)) {
        throw new BrCodeError('INVALID');
      }
    } else if (tag === '53') {
      if (!/^[0-9]{3}$/.test(value)) {
        throw new BrCodeError('INVALID');
      }
      unsupported ||= value !== '986';
    } else if (tag === '54') {
      const match = AMOUNT.exec(value);
      const cents = match === null ? 0n : BigInt(match[1] ?? '0') * 100n + BigInt(match[2] ?? '0');
      if (cents <= 0n) {
        throw new BrCodeError('INVALID');
      }
      amountCents = cents;
    } else if (id >= 55 && id <= 57) {
      unsupported = true;
    } else if (tag === '58') {
      if (!/^[A-Z]{2}$/.test(value)) {
        throw new BrCodeError('INVALID');
      }
      unsupported ||= value !== 'BR';
    } else if (tag === '59') {
      if (value.length > MAX_NAME_LENGTH) {
        throw new BrCodeError('INVALID');
      }
    } else if (tag === '60') {
      if (value.length > MAX_CITY_LENGTH) {
        throw new BrCodeError('INVALID');
      }
    } else if (tag === '61') {
      // CEP de apresentação: ignorado.
    } else if (tag === '62') {
      const reference = subfields(value).get('05');
      if (reference === undefined || !REFERENCE.test(reference)) {
        throw new BrCodeError('INVALID');
      }
    } else if (tag === '64') {
      subfields(value);
    } else if (id >= 80 && id <= 99) {
      if (subfields(value).get('00')?.toLowerCase() === PIX_GUI) {
        unsupported = true;
      }
    } else {
      throw new BrCodeError('INVALID');
    }
  }

  if (pixAccounts.length > 1) {
    throw new BrCodeError('INVALID');
  }
  const account = pixAccounts[0];
  if (account === undefined) {
    throw new BrCodeError('UNSUPPORTED');
  }
  for (const subtag of account.keys()) {
    if (subtag === '03' || subtag === '25') {
      unsupported = true;
    } else if (subtag !== '00' && subtag !== '01' && subtag !== '02') {
      throw new BrCodeError('INVALID');
    }
  }
  if (unsupported) {
    throw new BrCodeError('UNSUPPORTED');
  }
  const rawKey = account.get('01');
  if (rawKey === undefined || ['52', '53', '58', '59', '60', '62'].some((tag) => !present.has(tag))) {
    throw new BrCodeError('INVALID');
  }
  return Object.freeze({ ...keyOf(rawKey), amountCents });
}
