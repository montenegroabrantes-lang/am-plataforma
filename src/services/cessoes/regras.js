// Cessão de crédito: leitura dos campos que chegam da tela e a conta de quem recebe o quê.
// Tudo puro, sem banco. Definições do Dr. Ramon em 01/12/2026: a cessão é por percentual
// (padrão 100%) e ressalva os honorários do escritório (padrão 45%, ajustável por caso).
import { lerValor } from '../precatorios/regras.js';

export const HABILITACOES_CESSAO = ['pendente', 'protocolada', 'deferida'];
export const HONORARIOS_PADRAO = 45;
export const CEDIDO_PADRAO = 100;

// "|| 0" tira o zero negativo (a sobra do cedente em cessão de 100% saía como -0,00).
const centavos = n => Math.round(n * 100) / 100 || 0;

// Percentual de 0 a 100, com vírgula ou ponto. Nulo quando vazio; `false` quando inválido.
export function lerPercentual(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).trim().replace('%', '').replace(',', '.'));
  return Number.isFinite(n) && n >= 0 && n <= 100 ? centavos(n) : false;
}

// Data "AAAA-MM-DD" que existe no calendário. Nulo quando vazia; `false` quando inválida.
export function lerData(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : false;
}

// Link do instrumento assinado (Drive): só https, sem espaço. Nulo quando vazio; `false` quando inválido.
export function lerLink(v) {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const s = String(v).trim();
  if (s.length > 500 || /\s/.test(s)) return false;
  try { return new URL(s).protocol === 'https:' ? s : false; } catch { return false; }
}

const texto = (v, max) => (v === null || v === undefined ? null : String(v).trim().slice(0, max) || null);

// Lê o corpo do pedido. Ao criar, o nome do cessionário é obrigatório e os padrões entram;
// ao editar, só os campos enviados voltam em `dados`.
export function lerCessao(corpo, { criando = false } = {}) {
  const c = corpo || {};
  const dados = {};
  const veio = campo => c[campo] !== undefined;

  if (criando || veio('cessionario_nome')) {
    const nome = texto(c.cessionario_nome, 200);
    if (!nome) return { erro: 'Nome do cessionário é obrigatório.' };
    dados.cessionario_nome = nome;
  }
  if (criando || veio('cessionario_documento')) dados.cessionario_documento = texto(c.cessionario_documento, 30);
  if (criando || veio('observacoes')) dados.observacoes = texto(c.observacoes, 2000);

  for (const [campo, nome] of [['valor_face', 'Valor de face'], ['valor_cessao', 'Valor pago ao cedente'], ['recebido_valor', 'Valor recebido']]) {
    if (!criando && !veio(campo)) continue;
    const v = lerValor(c[campo]);
    if (v === false) return { erro: `${nome} inválido.` };
    dados[campo] = v;
  }
  for (const [campo, nome, padrao] of [['percentual_cedido', 'Percentual cedido', CEDIDO_PADRAO], ['honorarios_percentual', 'Percentual de honorários', HONORARIOS_PADRAO]]) {
    if (!criando && !veio(campo)) continue;
    const v = lerPercentual(c[campo]);
    if (v === false) return { erro: `${nome} inválido: informe de 0 a 100.` };
    dados[campo] = v ?? padrao;
  }
  if (dados.percentual_cedido === 0) return { erro: 'Percentual cedido inválido: precisa ser maior que zero.' };

  for (const [campo, nome] of [['data_cessao', 'Data da cessão'], ['recebido_em', 'Data do recebimento']]) {
    if (!criando && !veio(campo)) continue;
    const v = lerData(c[campo]);
    if (v === false) return { erro: `${nome} inválida.` };
    dados[campo] = v;
  }
  if (criando || veio('habilitacao')) {
    const h = c.habilitacao === undefined || c.habilitacao === null || c.habilitacao === '' ? 'pendente' : c.habilitacao;
    if (!HABILITACOES_CESSAO.includes(h)) return { erro: 'Situação da habilitação inválida.' };
    dados.habilitacao = h;
  }
  if (criando || veio('instrumento_link')) {
    const l = lerLink(c.instrumento_link);
    if (l === false) return { erro: 'Link do instrumento inválido: use o endereço https do arquivo.' };
    dados.instrumento_link = l;
  }
  return { dados };
}

// Quem recebe o quê. Os honorários do escritório saem primeiro (H% do crédito); do que resta,
// o cessionário leva o percentual cedido e o cedente fica com a sobra. Com `valor`, devolve também em reais
// (a parte do cedente é o que sobra, para a soma fechar no centavo).
export function divisaoCessao({ valor = null, percentual_cedido = CEDIDO_PADRAO, honorarios_percentual = HONORARIOS_PADRAO } = {}) {
  const h = Number(honorarios_percentual), cedido = Number(percentual_cedido);
  if (![h, cedido].every(n => Number.isFinite(n) && n >= 0 && n <= 100)) return null;
  const pctCessionario = centavos((100 - h) * cedido / 100);
  const pctCedente = centavos(100 - h - pctCessionario);
  const saida = { percentuais: { honorarios: centavos(h), cessionario: pctCessionario, cedente: pctCedente }, valores: null };
  const v = valor === null || valor === undefined || valor === '' ? null : Number(valor);
  if (v !== null && Number.isFinite(v) && v > 0) {
    const honorarios = centavos(v * h / 100);
    const cessionario = centavos((v - honorarios) * cedido / 100);
    saida.valores = { total: centavos(v), honorarios, cessionario, cedente: centavos(v - honorarios - cessionario) };
  }
  return saida;
}

// Cessão quitada: tem data de recebimento lançada.
export const cessaoQuitada = c => Boolean(c?.recebido_em);

// Campos da cessão que a criação e a edição aceitam (os nomes vão para o SQL: lista fixa, nunca o que vem do pedido).
export const CAMPOS_EDITAVEIS_CESSAO = ['cessionario_nome', 'cessionario_documento', 'valor_face', 'valor_cessao', 'percentual_cedido',
  'honorarios_percentual', 'data_cessao', 'observacoes', 'habilitacao', 'instrumento_link', 'recebido_em', 'recebido_valor'];
