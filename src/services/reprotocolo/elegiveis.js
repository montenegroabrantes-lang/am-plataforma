// Quem tem período acumulado para re-protocolo HOJE, inclusive quem o AM deixou de mostrar porque a
// sugestão foi cancelada (limpeza de 26/11/2026). Só leitura: repete a conta do cron
// (ciclosRecorrentes.js) sem criar tarefa. Regras puras em classificarElegivel; o banco entra por parâmetro.

const mes = (d) => d.toISOString().slice(0, 7);
const dataUtc = (iso) => new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);

// vinculo: { vinculo_inicio, vinculo_fim, vinculo_ativo }; ultimoFim: maior periodo_fim do cliente+tese;
// processos: [{ periodo_fim, status }] do cliente+tese; tarefas: [{ status, ciclo_inicio, subtipo }] de protocolar.
export function classificarElegivel({ vinculo, intervaloMeses, ultimoFim = null, processos = [], tarefas = [], hoje = new Date() }) {
  let inicio;
  if (ultimoFim) {
    inicio = dataUtc(ultimoFim); inicio.setUTCDate(1); inicio.setUTCMonth(inicio.getUTCMonth() + 1);
  } else if (vinculo.vinculo_inicio) {
    inicio = dataUtc(vinculo.vinculo_inicio); inicio.setUTCDate(1);
  } else return { situacao: 'sem_referencia' };

  const completa = new Date(inicio); completa.setUTCMonth(completa.getUTCMonth() + intervaloMeses - 1);
  const base = { ciclo_inicio: inicio.toISOString().slice(0, 10), completa_intervalo_em: mes(completa) };
  if (completa > hoje) return { ...base, situacao: 'intervalo_incompleto' };

  const encerrado = !vinculo.vinculo_ativo && vinculo.vinculo_fim;
  if (encerrado && inicio > dataUtc(vinculo.vinculo_fim)) return { ...base, situacao: 'vinculo_encerrado_sem_periodo' };
  if (processos.some(p => p.status !== 'arquivado' && (!p.periodo_fim || dataUtc(p.periodo_fim) >= inicio))) return { ...base, situacao: 'processo_cobrindo' };

  const fim = encerrado ? dataUtc(vinculo.vinculo_fim) : hoje;
  const meses = (fim.getUTCFullYear() - inicio.getUTCFullYear()) * 12 + fim.getUTCMonth() - inicio.getUTCMonth() + 1;
  const corte = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth() - 59, 1)); // últimas 60 competências
  const antigos = inicio < corte ? Math.min(meses, (corte.getUTCFullYear() - inicio.getUTCFullYear()) * 12 + corte.getUTCMonth() - inicio.getUTCMonth()) : 0;
  const pronto = { ...base, periodo_fim: mes(fim), meses, meses_mais_5_anos: antigos, vinculo_encerrado: Boolean(encerrado), primeira_vez: !ultimoFim };

  if (tarefas.some(t => !['concluida', 'cancelada'].includes(t.status))) return { ...pronto, situacao: 'na_fila' };
  const mesmoInicio = tarefas.filter(t => String(t.ciclo_inicio || '').slice(0, 10) === base.ciclo_inicio);
  if (mesmoInicio.some(t => t.status === 'cancelada')) return { ...pronto, situacao: 'cancelado' };
  if (mesmoInicio.length) return { ...pronto, situacao: 'concluido_sem_processo' };
  return { ...pronto, situacao: 'sem_sugestao' };
}

export const SITUACOES = {
  cancelado: 'Com período acumulado, mas a sugestão foi cancelada: o AM não mostra',
  sem_sugestao: 'Com período acumulado e ainda sem sugestão: a rotina diária deve criar',
  na_fila: 'Já tem tarefa de protocolo aberta',
  concluido_sem_processo: 'Tarefa concluída para este período, mas sem processo cobrindo: conferir',
  processo_cobrindo: 'Já existe processo cobrindo o período',
  intervalo_incompleto: 'Ainda não completou o intervalo da tese',
  vinculo_encerrado_sem_periodo: 'Vínculo encerrado e sem período novo',
  sem_referencia: 'Sem processo anterior nem início de vínculo: não dá para calcular',
};
const LISTADAS = ['cancelado', 'sem_sugestao', 'concluido_sem_processo'];

// comIds: a tela e a autorização precisam dos identificadores; o conector do chat não os recebe.
export async function levantarElegiveis({ banco, hoje = new Date(), podeVerRestrito = false, limite = 20, comIds = false }) {
  const vinculos = await banco.query(
    `SELECT cp.id AS cliente_produto_id, cp.cliente_id, cp.produto_id, pr.nome AS tese, pr.intervalo_meses,
            c.nome AS cliente_nome, c.polo_passivo, c.vinculo_ativo,
            to_char(c.vinculo_inicio, 'YYYY-MM-DD') AS vinculo_inicio, to_char(c.vinculo_fim, 'YYYY-MM-DD') AS vinculo_fim
       FROM cliente_produtos cp
       JOIN produtos pr ON pr.id = cp.produto_id
       JOIN clientes c ON c.id = cp.cliente_id
      WHERE pr.ativo = true AND pr.intervalo_meses IS NOT NULL AND pr.intervalo_meses > 0 AND c.ativo IS NOT FALSE
        AND (c.vinculo_ativo = true OR (c.vinculo_ativo = false AND c.vinculo_fim IS NOT NULL))`);
  const processos = await banco.query(
    `SELECT p.cliente_id, p.produto_id, p.status, p.visibilidade, to_char(p.periodo_fim, 'YYYY-MM-DD') AS periodo_fim
       FROM processos p
       JOIN produtos pr ON pr.id = p.produto_id
      WHERE pr.ativo = true AND pr.intervalo_meses > 0 AND p.cliente_id IS NOT NULL`);
  const tarefas = await banco.query(
    `SELECT t.cliente_produto_id, t.status, t.subtipo, to_char(t.ciclo_inicio, 'YYYY-MM-DD') AS ciclo_inicio
       FROM tarefas t
      WHERE t.tipo = 'protocolar' AND t.cliente_produto_id IS NOT NULL`);

  const agrupar = (linhas, chave) => linhas.reduce((m, l) => { const k = chave(l); (m.get(k) || m.set(k, []).get(k)).push(l); return m; }, new Map());
  const procPor = agrupar(processos, p => `${p.cliente_id}|${p.produto_id}`);
  const tarPor = agrupar(tarefas, t => t.cliente_produto_id);

  const totais = Object.fromEntries(Object.keys(SITUACOES).map(k => [k, 0]));
  const porTese = new Map(), itens = [];
  let ocultos = 0;
  for (const v of vinculos) {
    const ps = procPor.get(`${v.cliente_id}|${v.produto_id}`) || [];
    // Cliente com processo restrito nesta tese não aparece para quem não pode vê-lo.
    if (!podeVerRestrito && ps.some(p => p.visibilidade === 'restrito')) { ocultos += 1; continue; }
    const ultimoFim = ps.map(p => p.periodo_fim).filter(Boolean).sort().pop() || null;
    const r = classificarElegivel({ vinculo: v, intervaloMeses: v.intervalo_meses, ultimoFim, processos: ps, tarefas: tarPor.get(v.cliente_produto_id) || [], hoje });
    totais[r.situacao] += 1;
    if (!LISTADAS.includes(r.situacao)) continue;
    const t = porTese.get(v.tese) || { tese: v.tese, intervalo_meses: v.intervalo_meses, cancelado: 0, sem_sugestao: 0, concluido_sem_processo: 0, meses: 0, com_meses_mais_5_anos: 0, vinculo_encerrado: 0 };
    t[r.situacao] += 1; t.meses += r.meses; if (r.meses_mais_5_anos) t.com_meses_mais_5_anos += 1; if (r.vinculo_encerrado) t.vinculo_encerrado += 1;
    porTese.set(v.tese, t);
    itens.push({ cliente: v.cliente_nome, tese: v.tese, ente: v.polo_passivo || null, situacao: r.situacao, periodo: `${r.ciclo_inicio.slice(0, 7)} a ${r.periodo_fim}`,
      meses: r.meses, meses_mais_5_anos: r.meses_mais_5_anos, vinculo_encerrado: r.vinculo_encerrado, primeira_vez: r.primeira_vez,
      // Cadastro diz vínculo ativo e, ao mesmo tempo, registra data de fim: o aceite de ciclo já recusa esses.
      cadastro_contraditorio: Boolean(v.vinculo_ativo && v.vinculo_fim),
      ...(comIds ? { cliente_produto_id: v.cliente_produto_id, cliente_id: v.cliente_id, produto_id: v.produto_id, ciclo_inicio: r.ciclo_inicio } : {}) });
  }
  itens.sort((a, b) => a.periodo.localeCompare(b.periodo) || a.cliente.localeCompare(b.cliente, 'pt-BR'));
  const porEnte = [...agrupar(itens, i => i.ente || 'Sem ente no cadastro')].map(([ente, l]) => ({ ente, total: l.length })).sort((a, b) => b.total - a.total);
  return {
    somente_leitura: true,
    explicacao: 'Mesma conta da rotina diária de ciclos, sem criar tarefa. "cancelado" são os que a limpeza de 26/11/2026 tirou da fila e que a rotina não recria.',
    situacoes: SITUACOES,
    vinculos_avaliados: vinculos.length - ocultos,
    totais,
    recuperaveis: itens.length,
    por_tese: [...porTese.values()].sort((a, b) => (b.cancelado + b.sem_sugestao) - (a.cancelado + a.sem_sugestao)),
    por_ente: porEnte.slice(0, 15),
    itens: limite > 0 ? itens.slice(0, limite) : undefined,
    itens_omitidos: Math.max(0, itens.length - Math.max(0, limite)),
  };
}
