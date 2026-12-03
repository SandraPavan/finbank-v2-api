import { describe, expect, it } from 'vitest';
import {
  BrCodeError,
  BrCodeKeyNotRepresentableError,
  crc16,
  decodeStaticBrCode,
  encodeStaticBrCode,
  MAX_PAYLOAD_LENGTH,
  presentationName,
} from '../../../src/br-code/domain/br-code.js';

// Exemplos publicados no Manual de Padrões para Iniciação do Pix (BCB), versão 2.10.0, seções 2.6.3 e 2.7.
const OFFICIAL_STATIC =
  '00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***63041D3D';
const OFFICIAL_DYNAMIC =
  '00020101021226700014br.gov.bcb.pix2548pix.example.com/8b3da2f39a4140d1a91abd93113bd4415204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***630464E4';
const OFFICIAL_COMPOSITE =
  '00020126180014br.gov.bcb.pix5204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***80740014br.gov.bcb.pix2552pix.example.com/rec/2353c790eefb11eaadc10242ac1200026304F2DA';

const CPF = '52998224725';
const RANDOM = '0f8fad5b-d9cb-469f-a165-70867728950e';

const tlv = (tag: string, value: string) => `${tag}${String(value.length).padStart(2, '0')}${value}`;
const withCrc = (body: string) => `${body}6304${crc16(`${body}6304`)}`;
const account = (inner = tlv('00', 'br.gov.bcb.pix') + tlv('01', CPF)) => tlv('26', inner);
/** Código montado campo a campo; `parts` substitui ou acrescenta campos depois do 00. */
function build(parts: Partial<Record<'01' | '26' | '52' | '53' | '54' | '58' | '59' | '60' | '62' | 'extra', string | null>> = {}): string {
  const base: [string, string | null | undefined][] = [
    ['01', parts['01']],
    ['26', parts['26'] === undefined ? account() : parts['26']],
    ['52', parts['52'] === undefined ? tlv('52', '0000') : parts['52']],
    ['53', parts['53'] === undefined ? tlv('53', '986') : parts['53']],
    ['54', parts['54']],
    ['58', parts['58'] === undefined ? tlv('58', 'BR') : parts['58']],
    ['59', parts['59'] === undefined ? tlv('59', 'FULANO') : parts['59']],
    ['60', parts['60'] === undefined ? tlv('60', 'SAO PAULO') : parts['60']],
    ['62', parts['62'] === undefined ? tlv('62', tlv('05', '***')) : parts['62']],
    ['extra', parts.extra],
  ];
  return withCrc(tlv('00', '01') + base.map(([, value]) => value ?? '').join(''));
}

function refusal(payload: string): string {
  try {
    decodeStaticBrCode(payload);
  } catch (error) {
    if (error instanceof BrCodeError) {
      return error.code;
    }
    throw error;
  }
  return 'ACCEPTED';
}

describe('CRC-16 do BR Code', () => {
  it.each([OFFICIAL_STATIC, OFFICIAL_DYNAMIC, OFFICIAL_COMPOSITE])('confere com o vetor oficial %#', (payload) => {
    expect(crc16(payload.slice(0, -4))).toBe(payload.slice(-4));
  });
});

describe('interpretação do BR Code estático', () => {
  it('lê o exemplo oficial: chave aleatória fora do UUID v4 não existe no FinBank (tipo null), sem valor', () => {
    expect(decodeStaticBrCode(OFFICIAL_STATIC)).toEqual({ keyType: null, key: '123e4567-e12b-12d1-a456-426655440000', amountCents: null });
  });

  it('dinâmico (URL e uso único) e composto oficiais: não suportados, sem nenhuma chamada externa', () => {
    expect(refusal(OFFICIAL_DYNAMIC)).toBe('UNSUPPORTED');
    expect(refusal(OFFICIAL_COMPOSITE)).toBe('UNSUPPORTED');
  });

  it('controle negativo: CRC errado é recusado (aceitá-lo derruba o AC-01)', () => {
    const good = build();
    const wrong = `${good.slice(0, -4)}${good.slice(-4) === '0000' ? '0001' : '0000'}`;
    expect(refusal(good)).toBe('ACCEPTED');
    expect(refusal(wrong)).toBe('INVALID');
    expect(refusal(good.replace('FULANO', 'FULANA'))).toBe('INVALID');
  });

  it('aceita CRC em minúsculas e espaços ou quebras de linha nas pontas', () => {
    const good = build();
    expect(refusal(good.slice(0, -4) + good.slice(-4).toLowerCase())).toBe('ACCEPTED');
    expect(refusal(`  \n${good}\r\n `)).toBe('ACCEPTED');
  });

  it.each<[string, string]>([
    ['vazio', ''],
    ['só espaços', '   '],
    ['tamanho declarado maior que o real', withCrc(`${tlv('00', '01')}2699${tlv('00', 'br.gov.bcb.pix')}`)],
    ['tamanho zero', withCrc(`${tlv('00', '01')}${account()}5900`)],
    ['tamanho não numérico', withCrc(`${tlv('00', '01')}26A0`)],
    ['tag duplicada na raiz', build({ extra: tlv('52', '0000') })],
    ['tag duplicada no template', build({ 26: account(tlv('00', 'br.gov.bcb.pix') + tlv('01', CPF) + tlv('01', CPF)) })],
    ['00 ausente', withCrc(account() + tlv('52', '0000'))],
    ['00 diferente de 01', build().replace(/^000201/, '000202')],
    ['63 fora do fim', `${build()}${tlv('99', 'x')}`],
    ['sem 52', build({ 52: null })],
    ['sem 53', build({ 53: null })],
    ['sem 58', build({ 58: null })],
    ['sem 59', build({ 59: null })],
    ['sem 60', build({ 60: null })],
    ['sem 62', build({ 62: null })],
    ['62 sem 05', build({ 62: tlv('62', tlv('01', '***')) })],
    ['txid com caractere fora do padrão', build({ 62: tlv('62', tlv('05', 'abc-1')) })],
    ['chave ausente', build({ 26: account(tlv('00', 'br.gov.bcb.pix')) })],
    ['subtag desconhecida no template Pix', build({ 26: account(tlv('00', 'br.gov.bcb.pix') + tlv('01', CPF) + tlv('07', 'x')) })],
    ['dois templates Pix', build({ extra: tlv('27', tlv('00', 'BR.GOV.BCB.PIX') + tlv('01', CPF)) })],
    ['tag reservada na raiz', build({ extra: tlv('70', 'x') })],
    ['01 com valor desconhecido', build({ '01': tlv('01', '13') })],
    ['52 fora do formato', build({ 52: tlv('52', '00A0') })],
    ['nome com mais de 25', build({ 59: tlv('59', 'A'.repeat(26)) })],
    ['cidade com mais de 15', build({ 60: tlv('60', 'B'.repeat(16)) })],
    ['valor zero', build({ 54: tlv('54', '0.00') })],
    ['valor negativo', build({ 54: tlv('54', '-1.00') })],
    ['valor com uma casa', build({ 54: tlv('54', '1.5') })],
    ['valor com três casas', build({ 54: tlv('54', '1.505') })],
    ['valor com vírgula', build({ 54: tlv('54', '1,00') })],
    ['valor com 11 dígitos inteiros', build({ 54: tlv('54', '10000000000.00') })],
    ['chave que não é chave', build({ 26: account(tlv('00', 'br.gov.bcb.pix') + tlv('01', 'abc')) })],
    ['CPF com dígito verificador errado', build({ 26: account(tlv('00', 'br.gov.bcb.pix') + tlv('01', '52998224724')) })],
    ['CPF com máscara', build({ 26: account(tlv('00', 'br.gov.bcb.pix') + tlv('01', '529.982.247-25')) })],
    ['telefone de outro país', build({ 26: account(tlv('00', 'br.gov.bcb.pix') + tlv('01', '+14155550100')) })],
    ['caractere acentuado', build({ 59: tlv('59', 'JOSÉ') })],
    ['caractere de controle no meio', build({ 59: tlv('59', 'A\u0000B') })],
    ['acima do teto de 512', `${build()}${' x'.repeat(MAX_PAYLOAD_LENGTH)}`],
  ])('%s: inválido', (_label, payload) => {
    expect(refusal(payload)).toBe('INVALID');
  });

  it.each<[string, string]>([
    ['uso único (01 = 12)', build({ '01': tlv('01', '12') })],
    ['outra moeda', build({ 53: tlv('53', '840') })],
    ['outro país', build({ 58: tlv('58', 'US') })],
    ['URL no template Pix', build({ 26: account(tlv('00', 'br.gov.bcb.pix') + tlv('01', CPF) + tlv('25', 'pix.example.com/x')) })],
    ['saque (fss)', build({ 26: account(tlv('00', 'br.gov.bcb.pix') + tlv('01', CPF) + tlv('03', '12345678')) })],
    ['gorjeta (55)', build({ extra: tlv('55', '01') })],
    ['recorrência (80 com GUI Pix)', build({ extra: tlv('80', tlv('00', 'br.gov.bcb.pix') + tlv('25', 'pix.example.com/rec/x')) })],
    ['sem template Pix', build({ 26: tlv('26', tlv('00', 'com.example.outro') + tlv('01', 'x')) })],
  ])('%s: não suportado', (_label, payload) => {
    expect(refusal(payload)).toBe('UNSUPPORTED');
  });

  it('ignora infoAdicional, outros arranjos, 01 = 11, CEP e templates livres de outros donos', () => {
    const payload = build({
      '01': tlv('01', '11'),
      26: account(tlv('00', 'BR.GOV.BCB.PIX') + tlv('01', CPF) + tlv('02', 'texto livre qualquer')),
      extra: tlv('04', 'cartao') + tlv('27', tlv('00', 'com.example.outro') + tlv('01', 'x')) + tlv('61', '01310100') + tlv('85', tlv('00', 'com.example') + tlv('01', 'y')),
    });
    expect(decodeStaticBrCode(payload)).toEqual({ keyType: 'CPF', key: CPF, amountCents: null });
  });

  it('chaves pelo formato do padrão: e-mail e aleatória normalizados, celular E.164, CNPJ sem tipo no FinBank', () => {
    const key = (value: string) => decodeStaticBrCode(build({ 26: account(tlv('00', 'br.gov.bcb.pix') + tlv('01', value)) }));
    expect(key('Fulana@Example.TEST')).toMatchObject({ keyType: 'EMAIL', key: 'fulana@example.test' });
    expect(key(RANDOM.toUpperCase())).toMatchObject({ keyType: 'RANDOM', key: RANDOM });
    expect(key('+5561912345678')).toMatchObject({ keyType: 'PHONE', key: '+5561912345678' });
    expect(key('00038166000105')).toMatchObject({ keyType: null });
    expect(key('12ABC34501DE35')).toMatchObject({ keyType: null });
  });

  it('valor com duas casas vira centavos inteiros, sem arredondar', () => {
    expect(decodeStaticBrCode(build({ 54: tlv('54', '150.07') })).amountCents).toBe(15_007n);
    expect(decodeStaticBrCode(build({ 54: tlv('54', '9999999999.99') })).amountCents).toBe(999_999_999_999n);
  });

  it('entradas aleatórias, truncadas, mutadas ou gigantes: só recusas tipadas, sem travar', () => {
    let seed = 0x2f6b;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
      return seed;
    };
    const good = build({ 54: tlv('54', '10.00') });
    const started = Date.now();
    for (let round = 0; round < 10_000; round += 1) {
      let payload: string;
      switch (round % 4) {
        case 0:
          payload = Array.from({ length: next() % 600 }, () => String.fromCharCode(next() % 0x250)).join('');
          break;
        case 1:
          payload = good.slice(0, next() % good.length);
          break;
        case 2: {
          const at = next() % good.length;
          payload = good.slice(0, at) + String.fromCharCode(0x20 + (next() % 95)) + good.slice(at + 1);
          break;
        }
        default:
          payload = Array.from({ length: next() % 40 }, () => String(next() % 100).padStart(2, '0')).join('');
      }
      expect(['ACCEPTED', 'INVALID', 'UNSUPPORTED']).toContain(refusal(payload));
    }
    expect(refusal('0'.repeat(100_000))).toBe('INVALID');
    expect(refusal(`${' '.repeat(100_000)}x`)).toBe('INVALID');
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('geração do BR Code estático', () => {
  it('ida e volta: gerar e interpretar devolve a mesma chave e o mesmo valor, com e sem valor', () => {
    for (const [key, keyType] of [[CPF, 'CPF'], [RANDOM, 'RANDOM'], ['+5561912345678', 'PHONE'], ['fulana@example.test', 'EMAIL']] as const) {
      for (const amountCents of [null, 1n, 15_007n, 999_999_999_999n]) {
        const payload = encodeStaticBrCode({ key, amountCents, merchantName: 'FULANA DE TAL' });
        expect(decodeStaticBrCode(payload)).toEqual({ keyType, key, amountCents });
        expect(encodeStaticBrCode({ key, amountCents, merchantName: 'FULANA DE TAL' })).toBe(payload);
      }
    }
  });

  it('estrutura fixa: sem 01, MCC 0000, BRL, BR, cidade SAO PAULO, txid *** e CRC no fim', () => {
    const payload = encodeStaticBrCode({ key: CPF, amountCents: 15_000n, merchantName: 'FULANA' });
    const body = `000201${tlv('26', tlv('00', 'br.gov.bcb.pix') + tlv('01', CPF))}5204000053039865406150.005802BR5906FULANA6009SAO PAULO62070503***6304`;
    expect(payload).toBe(body + crc16(body));
  });

  it('chave que não cabe no template (mais de 77): erro controlado, nunca truncada', () => {
    const long = `${'a'.repeat(66)}@example.tst`;
    expect(long.length).toBe(78);
    expect(() => encodeStaticBrCode({ key: long, amountCents: null, merchantName: 'X' })).toThrow(BrCodeKeyNotRepresentableError);
    const fits = `${'a'.repeat(65)}@example.tst`;
    expect(decodeStaticBrCode(encodeStaticBrCode({ key: fits, amountCents: null, merchantName: 'X' })).key).toBe(fits);
  });
});

describe('nome de apresentação (D29)', () => {
  it.each<[string, string]>([
    ['José da Conceição', 'JOSE DA CONCEICAO'],
    ['  Ana   Maria  ', 'ANA MARIA'],
    ['Maria Aparecida dos Santos Oliveira', 'MARIA APARECIDA DOS SANTO'],
    ['Ana Beatriz Fernandes de Souza', 'ANA BEATRIZ FERNANDES DE'],
    ['D’Ávila 王', "DAVILA"],
    ['王', ''],
  ])('%s → %s', (name, expected) => {
    expect(presentationName(name)).toBe(expected);
  });
});
