// /api/reprotocolo — levantamento de re-protocolo (SOMENTE LEITURA), restrito a Master.
//
// Acesso: autenticar (index.js) → apenasMaster → exigirEscopo('reprotocolo'). Uma sessão Master
// normal do AM entra; o conector Claude só entra se o Master marcou a permissão "Levantamento
// de re-protocolo" ao autorizar (escopo OAuth `reprotocolo`). Nenhuma rota daqui grava dado de
// negócio: só registram a consulta em logs_auditoria (quem viu dado de cliente e quando).
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { apenasMaster, exigirEscopo } from '../middleware/auth.js';
import { registrarAuditoria } from '../middleware/auditoria.js';
import { uuidValido } from '../utils/validacao.js';
import { levantarReprotocolo, formatarLevantamento } from '../services/reprotocolo/levantamento.js';
import { levantarElegiveis } from '../services/reprotocolo/elegiveis.js';
import { autorizarElegiveis, LIMITE_AUTORIZACAO } from '../services/reprotocolo/autorizacao.js';
import { resolverDemanda } from '../utils/demandas.js';
import { vinculoUnicoAtivo } from '../utils/vinculos.js';
import { dataCalendarioValida } from '../utils/diasUteis.js';
import { conferirVinculoOficial } from '../services/reprotocolo/vinculoOficial.js';
import {
  verificarCiclos, confirmarCiclos, confirmacaoExigida, resumirResultado, totaisPorGrupo, salvarConferenciaOficial, vincularPastaAntiga, GRUPO,
} from '../services/reprotocolo/verificacao.js';
import {
  reservarPacotes, montarPacote, cancelarPacote, listarPacotes, obterPacote, cadastrarModelo, listarModelos, aprovarPacote, pacotesPorTarefas,
  usuarioPodeAprovar, STATUS_PACOTE, TIPOS_MODELO,
} from '../services/reprotocolo/pacote.js';
import { importarDados, LIMITE_IMPORTACAO } from '../services/reprotocolo/importacao.js';
import { db } from '../db/index.js';
import { ReferenciaEstadualError } from '../services/remuneracaoEstadual.js';

const SECOES = ['todas', 'prontos', 'aguardando'];
const GRUPOS = Object.values(GRUPO);
const ID_DRIVE_RE = /^[A-Za-z0-9_-]{10,120}$/;

// Escrita só por sessão de usuário do AM (Master). O conector do chat tem escopo de leitura: token com
// `escopos` nunca confirma nem altera nada por aqui (a escrita pelo chat será uma permissão à parte).
function apenasSessao(req, res, next) {
  if (Array.isArray(req.user?.escopos)) {
    return res.status(403).json({ ok: false, erro: 'Esta ação só pode ser feita pelo AM (sessão de usuário), não pelo conector do chat.' });
  }
  next();
}
const DETALHES = ['resumo', 'itens'];

// Mesmo limite da consulta oficial da aba Estimativas: é API pública do governo.
function limitadorFonteOficial() {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, erro: 'Limite de consultas oficiais atingido. Aguarde alguns minutos.' },
  });
}

export function criarReprotocoloRouter({
  levantar = levantarReprotocolo,
  elegiveis = (opcoes) => levantarElegiveis({ banco: db, ...opcoes }),
  autorizar = (opcoes) => autorizarElegiveis({
    banco: db, resolverDemanda, vinculoUnico: vinculoUnicoAtivo, exigeConfirmacao: confirmacaoExigida(),
    levantar: (o) => levantarElegiveis({ banco: db, ...o }), ...opcoes,
  }),
  responsavelAtivo = (id) => db.queryOne(`SELECT id FROM usuarios WHERE id=$1 AND ativo=true`, [id]),
  conferir = conferirVinculoOficial,
  auditar = registrarAuditoria,
  limitador = limitadorFonteOficial(),
  verificar = verificarCiclos,
  confirmar = confirmarCiclos,
  salvarOficial = salvarConferenciaOficial,
  vincularPasta = vincularPastaAntiga,
  transacao = (fn) => db.transaction(fn),
  importar = importarDados,
  podeAprovar = usuarioPodeAprovar,
  pacotes = { reservar: reservarPacotes, montar: montarPacote, cancelar: cancelarPacote, listar: listarPacotes, obter: obterPacote, cadastrarModelo, listarModelos, aprovar: aprovarPacote, porTarefas: pacotesPorTarefas },
} = {}) {
  const router = Router();
  router.use(apenasMaster, exigirEscopo('reprotocolo'));

  // GET /api/reprotocolo/levantamento?secao=todas|prontos|aguardando&detalhe=itens|resumo&ente=&limite=
  router.get('/levantamento', async (req, res) => {
    const secao = req.query.secao ?? 'todas';
    const detalhe = req.query.detalhe ?? 'itens';
    if (!SECOES.includes(secao)) return res.status(400).json({ ok: false, erro: `secao deve ser: ${SECOES.join(', ')}.` });
    if (!DETALHES.includes(detalhe)) return res.status(400).json({ ok: false, erro: `detalhe deve ser: ${DETALHES.join(', ')}.` });
    const limiteNum = req.query.limite === undefined ? 200 : Number(req.query.limite);
    if (!Number.isInteger(limiteNum) || limiteNum < 1 || limiteNum > 500) {
      return res.status(400).json({ ok: false, erro: 'limite deve ser um inteiro de 1 a 500.' });
    }
    const ente = String(req.query.ente ?? '').trim().slice(0, 100);

    const bruto = await levantar({ podeVerRestrito: Boolean(req.user.pode_marcar_restrito) });
    const saida = formatarLevantamento(bruto, { secao, detalhe, limite: limiteNum, ente });
    // Quem tem período acumulado hoje, inclusive os que saíram da fila por cancelamento. Uma falha
    // aqui não derruba o levantamento das filas.
    try {
      saida.elegiveis = await elegiveis({ podeVerRestrito: Boolean(req.user.pode_marcar_restrito), limite: detalhe === 'itens' ? limiteNum : 0 });
    } catch (e) {
      console.error('[Reprotocolo] elegíveis:', e.message);
      saida.elegiveis = { erro: 'Não foi possível calcular os elegíveis.' };
    }
    await auditar({
      usuarioId: req.user.id, acao: 'consultar_levantamento_reprotocolo', entidade: 'tarefa',
      valorDepois: {
        secao, detalhe, ente: ente || null,
        prontos: saida.prontos?.total ?? null, aguardando_autorizacao: saida.aguardando_autorizacao?.total ?? null,
        via_conector: Array.isArray(req.user.escopos), autorizado_por: req.user.autorizado_por ?? null,
      },
      ip: req._ip,
    });
    res.json({ ...saida, gerado_em: new Date().toISOString() });
  });

  // GET /api/reprotocolo/elegiveis — a lista inteira para a tela do Comercial (com identificadores).
  // Só sessão do AM: o conector lê os elegíveis pelo levantamento, sem identificadores.
  router.get('/elegiveis', apenasSessao, async (req, res) => {
    const dados = await elegiveis({ podeVerRestrito: Boolean(req.user.pode_marcar_restrito), limite: 5000, comIds: true });
    await auditar({
      usuarioId: req.user.id, acao: 'consultar_elegiveis_reprotocolo', entidade: 'tarefa',
      valorDepois: { recuperaveis: dados.recuperaveis }, ip: req._ip,
    });
    res.json({ ok: true, ...dados, limite_autorizacao: LIMITE_AUTORIZACAO, gerado_em: new Date().toISOString() });
  });

  // POST /api/reprotocolo/elegiveis/autorizar — o Master devolve à fila os elegíveis escolhidos.
  // Corpo: { itens: [{ cliente_produto_id, ciclo_inicio }], atribuido_a, prazo_inicial, por_semana }
  router.post('/elegiveis/autorizar', apenasSessao, async (req, res) => {
    const { itens, atribuido_a: atribuidoA, prazo_inicial: prazoInicial, por_semana: porSemanaBruto } = req.body || {};
    if (!Array.isArray(itens) || !itens.length || itens.length > LIMITE_AUTORIZACAO
      || itens.some(i => !uuidValido(i?.cliente_produto_id) || !dataCalendarioValida(String(i?.ciclo_inicio || '')))) {
      return res.status(400).json({ ok: false, erro: `Selecione de 1 a ${LIMITE_AUTORIZACAO} casos válidos.` });
    }
    if (!uuidValido(atribuidoA)) return res.status(400).json({ ok: false, erro: 'Informe o responsável pelo protocolo.' });
    if (!prazoInicial || !dataCalendarioValida(prazoInicial)) return res.status(400).json({ ok: false, erro: 'Informe a data inicial dos prazos.' });
    if (!await responsavelAtivo(atribuidoA)) return res.status(400).json({ ok: false, erro: 'O responsável selecionado não está ativo.' });
    const n = Number(porSemanaBruto);
    const porSemana = Number.isInteger(n) && n > 0 ? Math.min(n, 100) : 10;

    const r = await autorizar({
      pedidos: itens.map(i => ({ cliente_produto_id: i.cliente_produto_id, ciclo_inicio: String(i.ciclo_inicio).slice(0, 10) })),
      atribuidoA, prazoInicial, porSemana, usuarioId: req.user.id, podeVerRestrito: Boolean(req.user.pode_marcar_restrito),
    });
    await auditar({
      usuarioId: req.user.id, acao: 'autorizar_elegiveis_reprotocolo', entidade: 'tarefa',
      valorDepois: { criadas: r.criadas, recusadas: r.recusadas.length, ids: r.ids, atribuido_a: atribuidoA, prazo_inicial: prazoInicial, por_semana: porSemana, em_novos_ciclos: r.em_novos_ciclos },
      ip: req._ip,
    });
    res.json({ ok: true, criadas: r.criadas, recusadas: r.recusadas, em_novos_ciclos: r.em_novos_ciclos });
  });

  // GET /api/reprotocolo/:tarefaId/vinculo-oficial[?atualizar=1] — UMA tarefa por chamada.
  router.get('/:tarefaId/vinculo-oficial', limitador, async (req, res) => {
    const { tarefaId } = req.params;
    if (!uuidValido(tarefaId)) return res.status(400).json({ ok: false, erro: 'ID de tarefa inválido.' });
    let resultado;
    try {
      resultado = await conferir(tarefaId, {
        podeVerRestrito: Boolean(req.user.pode_marcar_restrito),
        forcar: req.query.atualizar === '1',
      });
    } catch (err) {
      if (err instanceof ReferenciaEstadualError) {
        return res.status(err.status).json({ ok: false, codigo: err.codigo, erro: err.message });
      }
      if (err?.isAxiosError || err?.response) {
        return res.status(502).json({ ok: false, codigo: 'fonte_oficial_indisponivel', erro: 'Não foi possível consultar a fonte oficial agora.' });
      }
      throw err;
    }
    if (!resultado) {
      return res.status(404).json({ ok: false, erro: 'Tarefa não encontrada nas filas Re-protocolo/Novos ciclos.' });
    }
    await auditar({
      usuarioId: req.user.id, acao: 'conferir_vinculo_oficial', entidade: 'tarefa', entidadeId: tarefaId,
      valorDepois: { status: resultado.status, uf: resultado.uf ?? null, via_conector: Array.isArray(req.user.escopos), autorizado_por: req.user.autorizado_por ?? null },
      ip: req._ip,
    });
    res.json(resultado);
  });

  // GET /api/reprotocolo/verificacao?grupo=&ente=&limite=&offset= — verificação de cada ciclo aberto
  // (Confirmado / Conferir / Bloqueado), com motivos e a confirmação gravada. Somente leitura.
  router.get('/verificacao', async (req, res) => {
    const grupo = req.query.grupo ?? '';
    if (grupo && !GRUPOS.includes(grupo)) return res.status(400).json({ ok: false, erro: `grupo deve ser: ${GRUPOS.join(', ')}.` });
    const limite = req.query.limite === undefined ? 200 : Number(req.query.limite);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(limite) || limite < 1 || limite > 500) return res.status(400).json({ ok: false, erro: 'limite deve ser um inteiro de 1 a 500.' });
    if (!Number.isInteger(offset) || offset < 0) return res.status(400).json({ ok: false, erro: 'offset deve ser um inteiro a partir de 0.' });
    const ente = String(req.query.ente ?? '').trim().toLowerCase().slice(0, 100);

    const { hoje, resultados } = await verificar({ podeVerRestrito: Boolean(req.user.pode_marcar_restrito) });
    const ordem = { [GRUPO.CONFIRMADO]: 0, [GRUPO.CONFERIR]: 1, [GRUPO.BLOQUEADO]: 2 };
    const filtrados = resultados
      .filter(r => (!grupo || r.grupo === grupo) && (!ente || String(r.item.ente?.nome ?? '').toLowerCase().includes(ente)))
      .sort((a, b) => ordem[a.grupo] - ordem[b.grupo] || String(a.item.cliente.nome).localeCompare(String(b.item.cliente.nome)));
    await auditar({
      usuarioId: req.user.id, acao: 'consultar_verificacao_reprotocolo', entidade: 'tarefa',
      valorDepois: { grupo: grupo || null, ente: ente || null, via_conector: Array.isArray(req.user.escopos), autorizado_por: req.user.autorizado_por ?? null },
      ip: req._ip,
    });
    const pagina = filtrados.slice(offset, offset + limite).map(resumirResultado);
    let porTarefa = new Map();
    try {
      const linhas = await pacotes.porTarefas({ tarefaIds: pagina.map(i => i.tarefa_id) });
      porTarefa = new Map(linhas.map(l => [l.tarefa_id, { id: l.id, status: l.status, valor_causa: l.valor_causa ?? null, aprovado_em: l.aprovado_em ?? null }]));
    } catch (err) { console.warn('[Reprotocolo] Pacotes indisponíveis na verificação:', err.message); }
    res.json({
      ok: true, hoje, totais: totaisPorGrupo(resultados), total_filtrado: filtrados.length,
      pode_aprovar: Boolean(await podeAprovar(req.user)),
      itens: pagina.map(i => ({ ...i, pacote: porTarefa.get(i.tarefa_id) ?? null })),
    });
  });

  // POST /api/reprotocolo/verificacao/confirmar — confirma ciclos (só sessão do AM).
  // Corpo: { tarefa_ids: [uuid], motivos_aceitos: { <tarefaId>: [codigo] }, observacao }
  router.post('/verificacao/confirmar', apenasSessao, async (req, res) => {
    const { tarefa_ids: ids, motivos_aceitos: aceitos = {}, observacao = '' } = req.body || {};
    if (!Array.isArray(ids) || !ids.length || ids.length > 200 || ids.some(id => !uuidValido(id))) {
      return res.status(400).json({ ok: false, erro: 'Informe de 1 a 200 tarefas válidas.' });
    }
    if (typeof aceitos !== 'object' || aceitos === null || Array.isArray(aceitos)) {
      return res.status(400).json({ ok: false, erro: 'motivos_aceitos deve ser um objeto { tarefaId: [códigos] }.' });
    }
    const pedidos = ids.map(id => ({ tarefaId: id, motivosAceitos: Array.isArray(aceitos[id]) ? aceitos[id].map(String) : [] }));
    const resultados = await transacao(tx => confirmar({
      conexao: tx, usuarioId: req.user.id, pedidos, observacao: String(observacao).slice(0, 1000),
      podeVerRestrito: Boolean(req.user.pode_marcar_restrito),
    }));
    const confirmadas = resultados.filter(r => r.ok).length;
    await auditar({
      usuarioId: req.user.id, acao: 'confirmar_verificacao_reprotocolo', entidade: 'tarefa',
      valorDepois: { confirmadas, recusadas: resultados.length - confirmadas, ids: resultados.filter(r => r.ok).map(r => r.tarefa_id), observacao: String(observacao).slice(0, 200) || null },
      ip: req._ip,
    });
    res.json({ ok: true, confirmadas, recusadas: resultados.length - confirmadas, resultados });
  });

  // POST /api/reprotocolo/verificacao/:tarefaId/oficial — confere UMA tarefa na fonte oficial PB/PE
  // e guarda o resumo (a verificação passa a usá-lo por 30 dias). Só sessão do AM.
  router.post('/verificacao/:tarefaId/oficial', apenasSessao, limitador, async (req, res) => {
    const { tarefaId } = req.params;
    if (!uuidValido(tarefaId)) return res.status(400).json({ ok: false, erro: 'ID de tarefa inválido.' });
    let conferencia;
    try {
      conferencia = await conferir(tarefaId, { podeVerRestrito: Boolean(req.user.pode_marcar_restrito), forcar: req.query.atualizar === '1' });
    } catch (err) {
      if (err instanceof ReferenciaEstadualError) return res.status(err.status).json({ ok: false, codigo: err.codigo, erro: err.message });
      if (err?.isAxiosError || err?.response) return res.status(502).json({ ok: false, codigo: 'fonte_oficial_indisponivel', erro: 'Não foi possível consultar a fonte oficial agora.' });
      throw err;
    }
    if (!conferencia) return res.status(404).json({ ok: false, erro: 'Tarefa não encontrada nas filas Re-protocolo/Novos ciclos.' });
    if (conferencia.status === 'sem_fonte_oficial' || conferencia.status === 'ente_nao_confirmado' || conferencia.status === 'periodo_sem_meses' || conferencia.status === 'periodo_todo_acima_5_anos' || conferencia.status === 'nao_consultavel') {
      return res.json({ ok: true, guardado: false, status: conferencia.status, mensagem: conferencia.mensagem ?? null });
    }
    const resumo = await transacao(tx => salvarOficial(tx, tarefaId, conferencia));
    await auditar({ usuarioId: req.user.id, acao: 'conferir_oficial_verificacao_reprotocolo', entidade: 'tarefa', entidadeId: tarefaId, valorDepois: { status: resumo.status }, ip: req._ip });
    res.json({ ok: true, guardado: true, status: resumo.status });
  });

  // PUT /api/reprotocolo/pasta-antiga/:clienteId — vincula a pasta antiga do cliente (só sessão do AM).
  router.put('/pasta-antiga/:clienteId', apenasSessao, async (req, res) => {
    const { clienteId } = req.params;
    const { drive_pasta_id: driveId, titulo = '', pai = null } = req.body || {};
    if (!uuidValido(clienteId)) return res.status(400).json({ ok: false, erro: 'ID de cliente inválido.' });
    if (!ID_DRIVE_RE.test(String(driveId ?? ''))) return res.status(400).json({ ok: false, erro: 'drive_pasta_id inválido.' });
    try {
      await transacao(tx => vincularPasta(tx, {
        clienteId, driveId: String(driveId), titulo: String(titulo).slice(0, 300), pai: pai ? String(pai).slice(0, 120) : null, usuarioId: req.user.id, origem: 'manual',
      }));
    } catch (err) {
      if (err?.code === '23503') return res.status(404).json({ ok: false, erro: 'Cliente não encontrado.' });
      throw err;
    }
    await auditar({ usuarioId: req.user.id, acao: 'vincular_pasta_antiga_reprotocolo', entidade: 'cliente', entidadeId: clienteId, valorDepois: { drive_pasta_id: driveId }, ip: req._ip });
    res.json({ ok: true });
  });

  // ───────────── Pacote do re-protocolo (Fase 2) ─────────────

  // GET /api/reprotocolo/pacotes?status=&limite= — lista (leitura; também pelo conector com escopo).
  router.get('/pacotes', async (req, res) => {
    const status = req.query.status ?? '';
    if (status && !Object.values(STATUS_PACOTE).includes(status)) return res.status(400).json({ ok: false, erro: `status deve ser: ${Object.values(STATUS_PACOTE).join(', ')}.` });
    const limite = req.query.limite === undefined ? 200 : Number(req.query.limite);
    if (!Number.isInteger(limite) || limite < 1 || limite > 500) return res.status(400).json({ ok: false, erro: 'limite deve ser um inteiro de 1 a 500.' });
    const itens = await pacotes.listar({ status: status || null, limite });
    res.json({ ok: true, total: itens.length, itens });
  });

  // GET /api/reprotocolo/pacotes/:id — relatório do pacote (leitura).
  router.get('/pacotes/:id', async (req, res) => {
    if (!uuidValido(req.params.id)) return res.status(400).json({ ok: false, erro: 'ID de pacote inválido.' });
    const p = await pacotes.obter({ pacoteId: req.params.id });
    if (!p) return res.status(404).json({ ok: false, erro: 'Pacote não encontrado.' });
    res.json({ ok: true, pacote: p });
  });

  // POST /api/reprotocolo/pacotes/reservar { tarefa_ids } — só ciclos com confirmação válida (só sessão do AM).
  router.post('/pacotes/reservar', apenasSessao, async (req, res) => {
    const { tarefa_ids: ids } = req.body || {};
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 || ids.some(id => !uuidValido(id))) {
      return res.status(400).json({ ok: false, erro: 'Informe de 1 a 50 tarefas válidas.' });
    }
    const resultados = await transacao(tx => pacotes.reservar({ conexao: tx, usuarioId: req.user.id, tarefaIds: ids, podeVerRestrito: Boolean(req.user.pode_marcar_restrito) }));
    const reservados = resultados.filter(r => r.ok);
    await auditar({ usuarioId: req.user.id, acao: 'reservar_pacote_reprotocolo', entidade: 'tarefa', valorDepois: { reservados: reservados.map(r => r.pacote_id), recusados: resultados.length - reservados.length }, ip: req._ip });
    res.json({ ok: true, reservados: reservados.length, recusados: resultados.length - reservados.length, resultados });
  });

  // POST /api/reprotocolo/pacotes/:id/montar { periodo_inicio_pedido? } — monta o relatório (não gera peças).
  router.post('/pacotes/:id/montar', apenasSessao, async (req, res) => {
    if (!uuidValido(req.params.id)) return res.status(400).json({ ok: false, erro: 'ID de pacote inválido.' });
    const inicio = req.body?.periodo_inicio_pedido ?? null;
    if (inicio !== null && !/^\d{4}-(0[1-9]|1[0-2])(-\d{2})?$/.test(String(inicio))) return res.status(400).json({ ok: false, erro: 'periodo_inicio_pedido deve ser AAAA-MM.' });
    const r = await transacao(tx => pacotes.montar({ conexao: tx, pacoteId: req.params.id, usuarioId: req.user.id, periodoInicioPedido: inicio, podeVerRestrito: Boolean(req.user.pode_marcar_restrito) }));
    if (!r.ok) return res.status(r.status || 400).json({ ok: false, erro: r.erro, motivo: r.motivo ?? null });
    await auditar({ usuarioId: req.user.id, acao: 'montar_pacote_reprotocolo', entidade: 'pacote_reprotocolo', entidadeId: req.params.id, valorDepois: { periodo: r.relatorio.periodo, pronto_para_gerar_pecas: r.relatorio.pronto_para_gerar_pecas }, ip: req._ip });
    res.json({ ok: true, pacote_id: r.pacote_id, relatorio: r.relatorio, texto: r.texto });
  });

  // POST /api/reprotocolo/pacotes/:id/aprovar { valor_causa, observacao, acima_do_teto_ciente, valor_divergente_ciente } — só o aprovador
  // designado (REPROTOCOLO_APROVADORES ou marcação no cadastro) e só por sessão do AM. Aprova período, valor da causa e modelo.
  router.post('/pacotes/:id/aprovar', apenasSessao, async (req, res) => {
    if (!uuidValido(req.params.id)) return res.status(400).json({ ok: false, erro: 'ID de pacote inválido.' });
    if (!(await podeAprovar(req.user))) return res.status(403).json({ ok: false, erro: 'Só o aprovador designado pode aprovar o pacote.' });
    const { valor_causa: valor, observacao = '', acima_do_teto_ciente: ciente = false, valor_divergente_ciente: divergenteCiente = false } = req.body || {};
    if (typeof ciente !== 'boolean') return res.status(400).json({ ok: false, erro: 'acima_do_teto_ciente deve ser true ou false.' });
    if (typeof divergenteCiente !== 'boolean') return res.status(400).json({ ok: false, erro: 'valor_divergente_ciente deve ser true ou false.' });
    const r = await transacao(tx => pacotes.aprovar({ conexao: tx, pacoteId: req.params.id, usuarioId: req.user.id, valorCausa: valor, observacao: String(observacao).slice(0, 500), acimaDoTetoCiente: ciente, valorDivergenteCiente: divergenteCiente, podeVerRestrito: Boolean(req.user.pode_marcar_restrito) }));
    if (!r.ok) return res.status(r.status || 400).json({ ok: false, erro: r.erro, motivo: r.motivo ?? null, pendencias: r.pendencias ?? null, teto: r.teto ?? null, proposta: r.proposta ?? null, valor_informado: r.valor_informado ?? null });
    await auditar({ usuarioId: req.user.id, acao: 'aprovar_pacote_reprotocolo', entidade: 'pacote_reprotocolo', entidadeId: req.params.id, valorDepois: { valor_causa: r.aprovacao.valor_causa, proposta_do_sistema: r.aprovacao.proposta_do_sistema, acima_do_teto_ciente: r.aprovacao.acima_do_teto_ciente, valor_divergente_ciente: r.aprovacao.valor_divergente_ciente }, ip: req._ip });
    res.json({ ok: true, pacote_id: r.pacote_id, aprovacao: r.aprovacao });
  });

  // POST /api/reprotocolo/pacotes/:id/cancelar { motivo } — libera a reserva (só sessão do AM).
  router.post('/pacotes/:id/cancelar', apenasSessao, async (req, res) => {
    if (!uuidValido(req.params.id)) return res.status(400).json({ ok: false, erro: 'ID de pacote inválido.' });
    const motivo = String(req.body?.motivo ?? '').trim();
    if (motivo.length < 5) return res.status(400).json({ ok: false, erro: 'Informe o motivo do cancelamento.' });
    const ok = await transacao(tx => pacotes.cancelar({ conexao: tx, pacoteId: req.params.id, usuarioId: req.user.id, motivo: motivo.slice(0, 500) }));
    if (!ok) return res.status(409).json({ ok: false, erro: 'Pacote não encontrado ou já não pode ser cancelado.' });
    await auditar({ usuarioId: req.user.id, acao: 'cancelar_pacote_reprotocolo', entidade: 'pacote_reprotocolo', entidadeId: req.params.id, valorDepois: { motivo: motivo.slice(0, 200) }, ip: req._ip });
    res.json({ ok: true });
  });

  // Modelos aprovados (inicial / procuração) por ente e tese — o advogado marca quais valem.
  router.get('/modelos', async (_req, res) => { res.json({ ok: true, itens: await pacotes.listarModelos({}) }); });
  router.put('/modelos', apenasSessao, async (req, res) => {
    const { ente, tese_id: teseId = null, tipo, drive_arquivo_id: driveId, titulo = '' } = req.body || {};
    if (!String(ente ?? '').trim() || String(ente).length > 120) return res.status(400).json({ ok: false, erro: 'Informe o ente.' });
    if (!TIPOS_MODELO.includes(tipo)) return res.status(400).json({ ok: false, erro: `tipo deve ser: ${TIPOS_MODELO.join(', ')}.` });
    if (teseId !== null && !uuidValido(teseId)) return res.status(400).json({ ok: false, erro: 'tese_id inválido.' });
    if (!ID_DRIVE_RE.test(String(driveId ?? ''))) return res.status(400).json({ ok: false, erro: 'drive_arquivo_id inválido.' });
    try {
      await transacao(tx => pacotes.cadastrarModelo({ conexao: tx, ente: String(ente).trim(), teseId, tipo, titulo: String(titulo).slice(0, 200), driveId: String(driveId), usuarioId: req.user.id }));
    } catch (err) {
      if (err?.code === '23503') return res.status(404).json({ ok: false, erro: 'Tese não encontrada.' });
      throw err;
    }
    await auditar({ usuarioId: req.user.id, acao: 'cadastrar_modelo_reprotocolo', entidade: 'modelo_reprotocolo', valorDepois: { ente, tese_id: teseId, tipo, drive_arquivo_id: driveId }, ip: req._ip });
    res.json({ ok: true });
  });

  // POST /api/reprotocolo/importar { pastas: [...], oficiais: [...], dry_run } — carrega pasta antiga, inventário de
  // documentos, duplicidade e conferência oficial apurados fora do AM. Só sessão do AM. dry_run é o padrão:
  // valida e conta sem gravar; só grava com dry_run=false explícito.
  router.post('/importar', apenasSessao, async (req, res) => {
    const { pastas = [], oficiais = [], dry_run: dryRun = true } = req.body || {};
    if (!Array.isArray(pastas) || !Array.isArray(oficiais) || pastas.length + oficiais.length === 0 || pastas.length > LIMITE_IMPORTACAO || oficiais.length > LIMITE_IMPORTACAO) {
      return res.status(400).json({ ok: false, erro: `Envie "pastas" e/ou "oficiais" (até ${LIMITE_IMPORTACAO} cada).` });
    }
    if (typeof dryRun !== 'boolean') return res.status(400).json({ ok: false, erro: 'dry_run deve ser true ou false.' });
    const resultado = await transacao(tx => importar({ conexao: tx, pastas, oficiais, usuarioId: req.user.id, dryRun }));
    await auditar({ usuarioId: req.user.id, acao: dryRun ? 'simular_importacao_reprotocolo' : 'importar_reprotocolo', entidade: 'tarefa',
      valorDepois: { pastas: resultado.pastas.gravadas || resultado.pastas.validas, oficiais: resultado.oficiais.gravadas || resultado.oficiais.validas, recusadas: resultado.pastas.recusadas.length + resultado.oficiais.recusadas.length, dry_run: dryRun }, ip: req._ip });
    res.json({ ok: true, ...resultado });
  });

  return router;
}

export const reprotocoloRouter = criarReprotocoloRouter();
