// GET /api/tarefas/fila — fila simples da aba Tarefas (etapa 1 da reformulação). Só leitura.
// "Minhas": tarefas atribuídas a quem pede. "Escritório" (só Master): todas, com resumo por pessoa.
// As gravações continuam nas rotas de sempre (/api/tarefas/:id/status e /responsavel).
import { Router } from 'express';
import { db } from '../db/index.js';
import { ehMaster } from '../middleware/perfilJunior.js';
import { filtroVisibilidade } from '../utils/visibilidade.js';
import { uuidValido } from '../utils/validacao.js';
import { montarFila } from '../services/tarefas/fila.js';
import { montarRotinas } from '../services/tarefas/rotinas.js';
import { DIAS_DECISAO } from '../services/hoje/fila.js';
import { recursosComBaixa } from '../services/segundoGrau.js';
import { BLOCO_CONFERIR } from '../services/despachosConferencias.js';

export const LIMITE_ABERTAS = 1000;
export const LIMITE_FEITAS = 50;
export const DIAS_FEITAS = 7;
const HOJE_BR = `(NOW() AT TIME ZONE 'America/Sao_Paulo')::date`;

const CAMPOS = `t.id, t.tipo, t.subtipo, t.status, t.descricao, t.instrucao, t.observacao, t.observacao_devolucao,
       t.atribuido_a, t.processo_id, t.publicacao_id, t.onboarding_id, to_char(t.ciclo_inicio, 'YYYY-MM-DD') AS ciclo_inicio,
       t.precisa_triagem, t.drive_numeros_encontrados, t.assinante_sugerido,
       COALESCE(t.cliente_id, cp.cliente_id, p.cliente_id, ob.cliente_id) AS cliente_ref,
       to_char(t.prazo_data, 'YYYY-MM-DD') AS prazo, (t.prazo_data - ${HOJE_BR})::int AS dias,
       COALESCE(p.numero, pub.numero_processo) AS processo_numero,
       COALESCE(cl.nome, tc.nome, oc.nome, pc.nome, ob.nome) AS cliente_nome,
       COALESCE(pr.nome, opr.nome, ppr.nome) AS produto_nome, u.nome AS responsavel_nome`;
const JUNCOES = `FROM tarefas t
  LEFT JOIN processos p ON p.id = t.processo_id
  LEFT JOIN produtos ppr ON ppr.id = p.produto_id
  LEFT JOIN clientes pc ON pc.id = p.cliente_id
  LEFT JOIN publicacoes pub ON pub.id = t.publicacao_id
  LEFT JOIN usuarios u ON u.id = t.atribuido_a
  LEFT JOIN cliente_produtos cp ON cp.id = t.cliente_produto_id
  LEFT JOIN clientes cl ON cl.id = cp.cliente_id
  LEFT JOIN produtos pr ON pr.id = cp.produto_id
  LEFT JOIN clientes tc ON tc.id = t.cliente_id
  LEFT JOIN onboardings_contrato ob ON ob.id = t.onboarding_id
  LEFT JOIN clientes oc ON oc.id = ob.cliente_id
  LEFT JOIN onboarding_produtos op ON op.id = t.onboarding_produto_id
  LEFT JOIN produtos opr ON opr.id = op.produto_id`;

export function criarTarefasFilaRouter({ banco = db, agora = () => new Date() } = {}) {
  const router = Router();

  // GET /api/tarefas/fila/rotinas — o que as rotinas deixaram para o escritório (só Master, só leitura).
  // Cada fonte é lida à parte: se uma falhar, as outras continuam e a tela avisa qual ficou de fora.
  router.get('/rotinas', async (req, res) => {
    if (!ehMaster(req)) return res.status(403).json({ ok: false, erro: 'Só o Master vê as pendências das rotinas.' });
    const vis = filtroVisibilidade(req.user, 'p');
    const falhas = [];
    const ler = async (nome, consulta, padrao) => {
      try { return await consulta(); } catch (e) { console.error(`[Tarefas] rotinas/${nome}:`, e.message); falhas.push(nome); return padrao; }
    };
    const varredura = await ler('despachos', () => banco.queryOne(
      `SELECT id, executada_em FROM despachos_varreduras ORDER BY criado_em DESC LIMIT 1`), null);
    const despachos = !varredura ? [] : await ler('despachos', () => banco.query(
      `SELECT i.id, i.folha, i.bloco, i.observacao, i.local, p.numero AS processo_numero, c.nome AS cliente_nome
         FROM despachos_itens i
         LEFT JOIN processos p ON p.id = i.processo_id
         LEFT JOIN clientes c ON c.id = p.cliente_id
        WHERE i.varredura_id = $1 AND (i.folha IN ('assinaturas', 'diligencia') OR i.bloco = $2)
          AND (i.processo_id IS NULL OR (p.id IS NOT NULL ${vis}))
        ORDER BY i.folha, i.local, p.numero`, [varredura.id, BLOCO_CONFERIR]), []);
    const publicacoes = await ler('publicacoes', () => banco.query(
      `SELECT pb.id, pb.tipo_documento, pb.numero_processo, c.nome AS cliente_nome
         FROM publicacoes pb
         LEFT JOIN processos p ON p.id = pb.processo_id
         LEFT JOIN clientes c ON c.id = p.cliente_id
        WHERE pb.lido = false AND pb.cancelada = false AND pb.criado_em > NOW() - INTERVAL '${DIAS_DECISAO} days'
          AND (pb.processo_id IS NULL OR (p.id IS NOT NULL ${vis}))
        ORDER BY pb.criado_em DESC`), []);
    const precatorios = await ler('precatorios', () => banco.query(
      `SELECT numero, etapa, exercicio, regime_especial, habilitacao_ramon, habilitacao_luciano, processo_origem_id FROM precatorios`), []);
    const recursos = await ler('recursos', () => recursosComBaixa(banco, vis), []);
    res.json({ ok: true, falhas: [...new Set(falhas)],
      ...montarRotinas({ despachos, varredura, publicacoes, precatorios, recursos, ano: agora().getFullYear(), blocoConferir: BLOCO_CONFERIR }) });
  });

  router.get('/', async (req, res) => {
    const master = ehMaster(req);
    const escritorio = master && req.query.escopo === 'escritorio';
    let pessoa = null;
    if (escritorio && req.query.pessoa) {
      pessoa = String(req.query.pessoa);
      if (pessoa !== 'sem' && !uuidValido(pessoa)) return res.status(400).json({ ok: false, erro: 'Pessoa inválida.' });
    }
    // Processo restrito só aparece para quem pode vê-lo; ciclo ainda não aceito fica no Comercial.
    const base = `(t.processo_id IS NULL OR (p.id IS NOT NULL ${filtroVisibilidade(req.user, 'p')}))
      AND COALESCE(t.subtipo, '') <> 'ciclo' ${escritorio ? '' : 'AND t.atribuido_a = $1'}`;
    const params = escritorio ? [] : [req.user.id];

    const abertas = await banco.query(
      `SELECT ${CAMPOS} ${JUNCOES}
        WHERE t.status NOT IN ('concluida', 'cancelada') AND ${base}
        ORDER BY t.prazo_data ASC NULLS LAST, t.criado_em ASC
        LIMIT ${LIMITE_ABERTAS + 1}`, params);
    const feitas = await banco.query(
      `SELECT ${CAMPOS} ${JUNCOES}
        WHERE t.status = 'concluida' AND t.concluida_em >= NOW() - INTERVAL '${DIAS_FEITAS} days' AND ${base}
        ORDER BY t.concluida_em DESC
        LIMIT ${LIMITE_FEITAS}`, params);

    // Quem pode conferir e assinar uma peça (para o envio da petição). Falha aqui não derruba a fila.
    let assinantes = [];
    try { assinantes = await banco.query(`SELECT id, nome FROM usuarios WHERE ativo = true AND perfil = 'master' ORDER BY nome`); }
    catch (e) { console.error('[Tarefas] assinantes:', e.message); }

    const cortada = abertas.length > LIMITE_ABERTAS;
    res.json({
      ok: true,
      escopo: escritorio ? 'escritorio' : 'minhas',
      pode_escritorio: master,
      pessoa,
      cortada,
      dias_feitas: DIAS_FEITAS,
      eu: req.user.id,
      assinantes: assinantes.map(u => ({ id: u.id, nome: u.nome })),
      ...montarFila({ abertas: cortada ? abertas.slice(0, LIMITE_ABERTAS) : abertas, feitas, master, escritorio, pessoa }),
    });
  });

  return router;
}

export const tarefasFilaRouter = criarTarefasFilaRouter();
