// Pendências que as rotinas (varreduras do PJe e leitura das publicações) deixam para o escritório,
// mostradas na aba "Das rotinas" da fila de Tarefas. Não são linhas da tabela de tarefas: cada item
// aparece enquanto a última leitura da rotina o trouxer e some sozinho quando ela deixar de trazer.
// Tudo puro, só leitura; cada item leva à tela onde o passo é feito.
import { tipoDecisao } from '../hoje/fila.js';
import { pendencias } from '../precatorios/regras.js';

export const POR_GRUPO = 30;
const sub = (...partes) => partes.filter(Boolean).join(' · ') || null;
const dataBR = (v) => {
  const d = v ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : null;
};
const PRECATORIOS = [
  ['sem_numero', 'Informar o número do precatório no TJPB'],
  ['habilitacao', 'Habilitar sócio no precatório'],
  ['habilitacao_conferir', 'Conferir habilitação protocolada'],
  ['alvara', 'Pedir o alvará'],
  ['repasse', 'Fazer o repasse ao cliente'],
  ['exercicio_vencido', 'Verificar pagamento de exercício vencido'],
];

function grupo(chave, nome, origem, encerra, link, itens, nota = null) {
  return { chave, nome, origem, encerra, link, nota, total: itens.length, itens: itens.slice(0, POR_GRUPO), omitidos: Math.max(0, itens.length - POR_GRUPO) };
}

// despachos: itens da última varredura ({ id, folha, bloco, observacao, local, processo_numero, cliente_nome });
// varredura: { executada_em }; publicacoes: não lidas recentes; precatorios: fichas; recursos: recursosComBaixa().
export function montarRotinas({ despachos = [], varredura = null, publicacoes = [], precatorios = [], recursos = [], ano = new Date().getFullYear(), blocoConferir = 'Conferir antes de despachar' }) {
  const lida = dataBR(varredura?.executada_em);
  const origemDespachos = lida ? `Varredura de despachos de ${lida}` : 'Varredura de despachos';
  const linha = (d, titulo) => ({ id: `despacho:${d.id}`, titulo: d.observacao || titulo, sub: sub(d.cliente_nome, d.processo_numero, d.local) });
  const da = (filtro, titulo) => despachos.filter(filtro).map(d => linha(d, titulo));

  const decisoes = publicacoes.map(p => ({ p, tipo: tipoDecisao(p.tipo_documento) })).filter(x => x.tipo)
    .map(({ p, tipo }) => ({ id: `publicacao:${p.id}`, titulo: `${tipo} publicada`, sub: sub(p.cliente_nome, p.numero_processo) }));

  const contagem = new Map();
  for (const p of precatorios) for (const d of pendencias(p, ano)) contagem.set(d.tipo, (contagem.get(d.tipo) || 0) + 1);
  const dosPrecatorios = PRECATORIOS.filter(([tipo]) => contagem.get(tipo))
    .map(([tipo, titulo]) => ({ id: `precatorio:${tipo}`, titulo, sub: `${contagem.get(tipo)} ${contagem.get(tipo) === 1 ? 'precatório' : 'precatórios'}` }));

  const grupos = [
    grupo('assinar', 'Assinar no PJe', origemDespachos, 'Sai quando a próxima varredura não encontrar mais a peça para assinar.', '/despachos',
      da(d => d.folha === 'assinaturas', 'Peça pronta para assinatura')),
    grupo('conferir', 'Conferir antes de despachar', origemDespachos, 'Sai quando alguém confirmar ou descartar em Despachos.', '/despachos',
      da(d => d.folha !== 'assinaturas' && d.folha !== 'diligencia' && d.bloco === blocoConferir, 'Conferir o ato sugerido')),
    grupo('diligencia', 'Diligências do escritório', origemDespachos, 'Sai quando a próxima varredura não trouxer mais a pendência.', '/despachos',
      da(d => d.folha === 'diligencia', 'Providência interna')),
    grupo('decisao', 'Ler decisões novas', 'Leitura das publicações', 'Sai quando a publicação for marcada como lida.', '/publicacoes', decisoes),
    grupo('precatorio', 'Precatórios', 'Varredura do 2º grau e fichas', 'Sai quando a ficha do precatório for atualizada.', '/precatorios', dosPrecatorios),
    grupo('recurso', 'Rever recursos já baixados', 'Varredura do 2º grau', 'Sai quando a situação do processo for atualizada.', '/processos',
      recursos.map(r => ({ id: `recurso:${r.processo_id}`, titulo: 'Baixa definitiva no 2º grau: rever a situação', sub: sub(r.cliente_nome, r.processo_numero), link: `/processos/${r.processo_id}` }))),
  ].filter(g => g.total > 0);

  return { grupos, total: grupos.reduce((s, g) => s + g.total, 0), varredura_em: varredura?.executada_em || null };
}
