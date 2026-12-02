// Cessão nos "Ativos a receber" (Parte 3, 01/12/2026). O ativo herda a cessão do processo de origem;
// o precatório também pode ter cessão lançada direto na ficha (Parte 4). Aqui: buscar as cessões dos
// ativos de uma tela numa consulta só, e resumi-las para a etiqueta "Cedido".
import { divisaoCessao, cessaoQuitada } from './regras.js';

const CAMPOS = `id, processo_id, precatorio_id, cessionario_nome, cessionario_documento, percentual_cedido, honorarios_percentual,
  habilitacao, valor_face, valor_cessao, data_cessao, instrumento_link, recebido_em, recebido_valor, observacoes, criado_em`;

// Todas as cessões ligadas a estes processos ou precatórios. Quem chama já filtrou o que o usuário pode ver.
export async function buscarCessoes(conexao, { processos = [], precatorios = [] } = {}) {
  const ps = [...new Set(processos.filter(Boolean))], prs = [...new Set(precatorios.filter(Boolean))];
  if (!ps.length && !prs.length) return [];
  return conexao.query(
    `SELECT ${CAMPOS} FROM cessoes_credito
      WHERE processo_id = ANY($1::uuid[]) OR precatorio_id = ANY($2::uuid[])
      ORDER BY criado_em`, [ps, prs]);
}

// As cessões de um ativo: as do processo de origem e as lançadas direto no precatório, sem repetir.
export function cessoesDoAtivo(cessoes, { processo_id = null, precatorio_id = null } = {}) {
  const vistas = new Set();
  return (cessoes || []).filter(c => {
    const minha = (processo_id && c.processo_id === processo_id) || (precatorio_id && c.precatorio_id === precatorio_id);
    if (!minha || vistas.has(c.id)) return false;
    vistas.add(c.id);
    return true;
  });
}

// Etiqueta "Cedido": quem são os cessionários, quanto foi cedido no total, se falta habilitar alguém
// (habilitação ainda "pendente" numa cessão não quitada) e se tudo já foi recebido.
export function resumoCessoes(cessoes) {
  if (!cessoes?.length) return null;
  const somado = cessoes.reduce((s, c) => s + (Number(c.percentual_cedido) || 0), 0);
  return {
    total: cessoes.length,
    cessionarios: [...new Set(cessoes.map(c => c.cessionario_nome))],
    percentual_cedido: Math.min(100, Math.round(somado * 100) / 100),
    habilitacao_pendente: cessoes.some(c => (c.habilitacao || 'pendente') === 'pendente' && !cessaoQuitada(c)),
    quitada: cessoes.every(cessaoQuitada),
    // Parte 5 (relatório por cessionário): o necessário para a conta de cada cessão, sem documento nem observação.
    itens: cessoes.map(c => ({
      cessionario_nome: c.cessionario_nome, percentual_cedido: c.percentual_cedido, honorarios_percentual: c.honorarios_percentual ?? null,
      habilitacao: c.habilitacao || 'pendente', valor_face: c.valor_face ?? null, recebido_em: c.recebido_em ?? null, recebido_valor: c.recebido_valor ?? null,
    })),
  };
}

// Cessão completa para a ficha do precatório: a divisão é feita sobre o valor requisitado
// (é o crédito que o tribunal vai pagar); sem ele, sobre o valor de face lançado na cessão.
export function cessaoNaFicha(c, valorRequisitado = null) {
  const valor = valorRequisitado ?? c.valor_face ?? null;
  return {
    ...c,
    divisao: divisaoCessao({ valor, percentual_cedido: c.percentual_cedido ?? undefined, honorarios_percentual: c.honorarios_percentual ?? undefined }),
    divisao_sobre: valorRequisitado !== null && valorRequisitado !== undefined ? 'valor_requisitado' : (c.valor_face ? 'valor_face' : null),
    quitada: cessaoQuitada(c),
  };
}

// Pendura `cessao` (o resumo, ou nulo) em cada item das faixas de Ativos a receber.
export function marcarFaixas(grupos, cessoes) {
  for (const passos of grupos) {
    for (const p of passos || []) {
      for (const i of p.itens || []) i.cessao = resumoCessoes(cessoesDoAtivo(cessoes, i));
    }
  }
}

// Parte 4: a cessão lançada direto numa ficha sem origem passa a pertencer também ao processo quando a
// ficha ganha a origem (à mão ou pela varredura), para aparecer na aba Cessão dele. Só as que ainda
// não têm processo; o vínculo com o precatório fica.
export async function adotarCessoesDaFicha(conexao, precatorioId, processoId) {
  if (!precatorioId || !processoId) return 0;
  const r = await conexao.execute(
    `UPDATE cessoes_credito SET processo_id = $2, atualizado_em = NOW() WHERE precatorio_id = $1 AND processo_id IS NULL`,
    [precatorioId, processoId]);
  return r?.rowCount || 0;
}
