// Base da campanha dos Temas 551 e 916: chave do nome e estimativa indicativa (04/12/2026).
// A estimativa é calculada na hora da consulta, nunca gravada: quando o teto de RPV ou a lei de um
// ente for conferido, todas as estimativas daquele ente mudam juntas.
//
// Regra (a mesma da calculadora da Camila, camila-abrantes-montenegro/server.js):
//   valor = remuneração × meses dos últimos 60 × 6%; faixa de 85% a 130%, arredondada a R$ 500.

export const AVISO_ESTIMATIVA = 'Estimativa indicativa: período inferido da folha de pagamento; '
  + 'confirmar nos contratos e fichas financeiras antes de qualquer proposta ou peça.';
export const AVISO_HOMONIMO = 'O cruzamento das listas é por nome: este nome aparece em mais de um ente ou estado. '
  + 'Pode ser a mesma pessoa com dois vínculos ou duas pessoas diferentes.';
export const PERCENTUAL = 0.06;
export const JANELA_MESES = 60;
// Salário mínimo por ano (para quem não tem remuneração na folha). Ano sem valor usa o último conhecido.
export const SALARIO_MINIMO = { 2026: 1621.00 };

export const CONTATOS = ['com contato', 'retornou sem contato', 'enviado, sem retorno', 'não enviado'];

// Mesma chave das skills da campanha: sem acento, maiúsculas, só A-Z e espaço, espaços colapsados.
export function chaveNome(nome) {
  return String(nome || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toUpperCase().replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Padrão de busca: "MARIA SILVA" acha "MARIA DA SILVA SANTOS" (tokens em ordem, o primeiro no início).
export function padraoBusca(texto) {
  const tokens = chaveNome(texto).split(' ').filter(Boolean);
  if (!tokens.length) return null;
  return `${tokens.join('%')}%`;
}

const indice = d => (d ? d.getUTCFullYear() * 12 + d.getUTCMonth() : null);
const mesTexto = i => (i === null || i === undefined ? null : `${String((i % 12) + 1).padStart(2, '0')}/${Math.floor(i / 12)}`);
function paraData(v) {
  if (!v) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  const m = String(v).match(/^(\d{4})-(\d{2})/);
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)) : null;
}

export function salarioMinimo(hoje = new Date()) {
  const anos = Object.keys(SALARIO_MINIMO).map(Number).sort((a, b) => a - b);
  const ano = anos.filter(a => a <= hoje.getUTCFullYear()).pop() ?? anos[0];
  return SALARIO_MINIMO[ano];
}

const arredondarBaixo = v => Math.floor(v / 500) * 500;
const arredondarCima = v => Math.ceil(v / 500) * 500;

/**
 * Estimativa de um vínculo.
 * @param {object} v   linha de campanha_vinculos
 * @param {object} e   linha de campanha_entes
 * @param {Date} hoje
 */
export function estimar(v, e, hoje = new Date()) {
  const atual = hoje.getUTCFullYear() * 12 + hoje.getUTCMonth();
  const janela = atual - (JANELA_MESES - 1);
  const inicio = indice(paraData(v.inicio));
  const saida = indice(paraData(v.saida));
  const ultimo = indice(paraData(v.ultimo_visto));
  const mesesVinculo = v.meses_vinculo ?? null;
  let fim = null;
  if (v.situacao === 'desligado' && saida !== null) fim = saida;
  else if (v.situacao === 'ativo') fim = atual;
  else fim = ultimo;

  let meses = null;
  let metodo;
  if (fim !== null && inicio !== null) {
    meses = Math.max(0, fim - Math.max(inicio, janela) + 1);
    // No SAGRES o "início" é o primeiro mês visto, e a contagem real de meses pode ter lacunas.
    if (v.inicio_e_primeiro_visto && mesesVinculo && inicio >= janela) meses = Math.min(meses, mesesVinculo);
    metodo = 'período da folha dentro dos últimos 60 meses';
  } else if (fim !== null && mesesVinculo) {
    meses = Math.max(0, Math.min(mesesVinculo, fim - janela + 1));
    metodo = 'meses de vínculo medidos na folha, limitados aos últimos 60 meses';
  } else if (v.meses_minimo) {
    meses = Math.min(v.meses_minimo, JANELA_MESES);
    metodo = 'mínimo pelo critério da lista (a base não tem as datas)';
  } else if (mesesVinculo) {
    meses = Math.min(mesesVinculo, JANELA_MESES);
    metodo = 'meses de vínculo medidos na folha (sem data de saída)';
  } else {
    metodo = 'sem período na base';
  }

  let remuneracao = v.remuneracao !== null && v.remuneracao !== undefined ? Number(v.remuneracao) : null;
  let remuneracaoFonte = v.remuneracao_fonte || null;
  let salarioMinimoUsado = false;
  if (!remuneracao && e?.remuneracao_referencia) {
    remuneracao = Number(e.remuneracao_referencia);
    remuneracaoFonte = 'remuneração de referência do ente';
  }
  if (!remuneracao) {
    remuneracao = salarioMinimo(hoje);
    remuneracaoFonte = 'salário mínimo (sem remuneração na base; o valor real tende a ser maior)';
    salarioMinimoUsado = true;
  }

  const teto = e?.teto_conferido && e.teto_rpv !== null && e.teto_rpv !== undefined ? Number(e.teto_rpv) : null;
  const saida_ = {
    periodo_considerado: meses === null ? null : {
      meses,
      de: meses > 0 && fim !== null ? mesTexto(fim - meses + 1) : null,
      ate: meses > 0 && fim !== null ? mesTexto(fim) : null,
      metodo,
    },
    remuneracao_usada: remuneracao,
    remuneracao_fonte: remuneracaoFonte,
    valor: null, faixa_min: null, faixa_max: null,
    teto_rpv: teto,
    rpv: null,
    remuneracao_limite_rpv: null,
    aviso: AVISO_ESTIMATIVA,
  };
  if (meses === null) { saida_.rpv = 'sem estimativa: falta o período do vínculo'; return saida_; }

  const valor = Math.round(remuneracao * meses * PERCENTUAL * 100) / 100;
  const min = arredondarBaixo(valor * 0.85);
  const max = arredondarCima(valor * 1.30);
  Object.assign(saida_, { valor, faixa_min: min, faixa_max: max });
  if (meses === 0) saida_.rpv = 'provavelmente prescrito (saída há mais de 5 anos)';
  else if (teto === null) saida_.rpv = 'teto de RPV não conferido';
  else if (max <= teto) saida_.rpv = 'cabe em RPV';
  else if (min > teto) saida_.rpv = 'acima do teto: precatório, salvo renúncia ao excedente';
  else saida_.rpv = 'perto do teto de RPV';
  if (teto !== null && meses > 0) {
    saida_.remuneracao_limite_rpv = Math.round((teto / (meses * PERCENTUAL * 1.30)) * 100) / 100;
    if (salarioMinimoUsado && saida_.rpv !== 'acima do teto: precatório, salvo renúncia ao excedente') {
      saida_.rpv += ' (com o salário mínimo; passa do teto se a remuneração for acima da remuneração-limite)';
    }
  }
  return saida_;
}

// Ente como a consulta devolve: só valor de teto quando conferido.
export function enteParaResposta(e) {
  if (!e) return null;
  return {
    codigo: e.codigo, uf: e.uf, nome: e.nome,
    lei: e.lei_conferida ? e.lei : (e.lei || 'não conferida'),
    lei_situacao: e.lei_conferida ? 'conferida' : 'não conferida',
    artigo_prazo: e.artigo_prazo, prazo_meses: e.prazo_meses, lei_obs: e.lei_obs,
    teto_rpv: e.teto_conferido ? Number(e.teto_rpv) : null,
    teto_situacao: e.teto_conferido ? 'conferido' : 'não conferido',
    teto_base: e.teto_base,
    remuneracao_referencia: e.remuneracao_referencia === null || e.remuneracao_referencia === undefined ? null : Number(e.remuneracao_referencia),
  };
}

export function faixaPrazo(v, e) {
  if (v.faixa_lista) return v.faixa_lista;
  const m = v.meses_vinculo ?? v.meses_minimo;
  if (m === null || m === undefined) return 'tempo não medido';
  if (!e?.prazo_meses) return `${m} meses (prazo legal não conferido)`;
  return m > e.prazo_meses ? `${m} meses: acima do prazo legal (${e.prazo_meses})` : `${m} meses: dentro do prazo legal (${e.prazo_meses})`;
}

// O júnior vê o vínculo, a lei e o teto, mas não a remuneração nem os valores (matriz S-27).
const CAMPOS_VALOR = ['remuneracao', 'remuneracao_fonte'];
export function vinculoParaResposta(v, e, { master, hoje = new Date() } = {}) {
  const data = d => (d ? (d instanceof Date ? d.toISOString().slice(0, 7) : String(d).slice(0, 7)) : null);
  const r = {
    ente: enteParaResposta(e),
    municipio: v.municipio, categoria: v.categoria, cargo: v.cargo, orgao: v.orgao,
    situacao: v.situacao, inicio: data(v.inicio), inicio_e_primeiro_visto: v.inicio_e_primeiro_visto,
    saida: data(v.saida), ultimo_visto: data(v.ultimo_visto),
    meses_vinculo: v.meses_vinculo, faixa: faixaPrazo(v, e), prioridade: v.prioridade,
    lista: v.lista, lote: v.lote, enviado: v.enviado, contato: v.contato,
    remuneracao: v.remuneracao === null || v.remuneracao === undefined ? null : Number(v.remuneracao),
    remuneracao_fonte: v.remuneracao_fonte, periodo_fonte: v.periodo_fonte, observacao: v.observacao, fonte: v.fonte,
  };
  if (master) r.estimativa = estimar(v, e, hoje);
  else {
    for (const c of CAMPOS_VALOR) delete r[c];
    r.estimativa = { aviso: 'Valores da estimativa visíveis só para Masters.' };
  }
  return r;
}

export function melhorContato(lista) {
  const ordem = c => { const i = CONTATOS.indexOf(c); return i < 0 ? 9 : i; };
  return [...lista].filter(Boolean).sort((a, b) => ordem(a) - ordem(b))[0] || null;
}

// Validação de uma linha da carga (vem do script do Drive). Devolve a linha limpa ou lança 422.
const MES = /^\d{4}-\d{2}$/;
export function validarLinhaCarga(l, entesValidos) {
  const erro = m => { const e = new Error(m); e.status = 422; throw e; };
  const nome = String(l?.nome || '').trim().slice(0, 200);
  const chave = chaveNome(nome);
  if (!chave) erro('Linha sem nome.');
  if (!entesValidos.has(l.ente)) erro(`Ente desconhecido: ${l.ente}`);
  const mes = (c) => {
    const v = l[c];
    if (v === null || v === undefined || v === '') return null;
    if (!MES.test(String(v))) erro(`${c} deve ser AAAA-MM.`);
    return `${v}-01`;
  };
  const inteiro = (c) => {
    const v = l[c];
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 1000) erro(`${c} inválido.`);
    return n;
  };
  const texto = (c, max = 300) => (l[c] === null || l[c] === undefined || l[c] === '' ? null : String(l[c]).slice(0, max));
  const situacao = l.situacao || null;
  if (situacao && !['ativo', 'desligado'].includes(situacao)) erro('situacao deve ser ativo ou desligado.');
  const contato = l.contato || 'não enviado';
  if (!CONTATOS.includes(contato)) erro('contato inválido.');
  let remuneracao = null;
  if (l.remuneracao !== null && l.remuneracao !== undefined && l.remuneracao !== '') {
    remuneracao = Number(l.remuneracao);
    if (!Number.isFinite(remuneracao) || remuneracao < 0 || remuneracao > 1_000_000) erro('remuneracao inválida.');
  }
  const cargo = texto('cargo', 200);
  return {
    chave, nome, ente: l.ente, cargo, cargo_chave: chaveNome(cargo || ''),
    municipio: texto('municipio', 120), categoria: texto('categoria', 80), orgao: texto('orgao', 200),
    situacao, inicio: mes('inicio'), inicio_e_primeiro_visto: l.inicio_e_primeiro_visto === true,
    saida: mes('saida'), ultimo_visto: mes('ultimo_visto'),
    meses_vinculo: inteiro('meses_vinculo'), meses_minimo: inteiro('meses_minimo'),
    faixa_lista: texto('faixa_lista', 120), prioridade: texto('prioridade', 40), lista: texto('lista', 120),
    lote: texto('lote', 60), enviado: l.enviado === true, contato, remuneracao,
    remuneracao_fonte: texto('remuneracao_fonte', 200), periodo_fonte: texto('periodo_fonte', 300),
    observacao: texto('observacao', 300), fonte: texto('fonte', 200),
  };
}
