import { Router } from 'express';
import { db }      from '../db/index.js';
import { registrarAuditoria } from '../middleware/auditoria.js';
import { apenasMaster }       from '../middleware/auth.js';
import {
  ehMaster, protegerDadosDoJunior, condicaoBuscaCpf, temTarefaNoProcesso, idsProcessosEditaveis,
  liberarEdicaoDoJunior, liberarClassificacaoDoJunior, MSG_SO_RESPONSAVEL,
} from '../middleware/perfilJunior.js';
import { ETAPA_WHERE, ETAPA_CASE } from '../utils/etapas.js';
import { criarEventoCalendar, atualizarEventoCalendar, deletarEventoCalendar } from '../services/calendar/index.js';
import { uuidValido, paginacaoSegura } from '../utils/validacao.js';
import { extrairIdProcessoPje, obterAcessoTribunal } from '../services/acessoTribunal.js';
import { preservarRequisicaoManual } from '../services/ai/tasks/classificacao.js';
import { daTabela } from '../utils/tabelaSegura.js';
import { valorOpcional } from '../utils/valorOpcional.js';
import { trocarClienteDoProcesso, ErroTroca } from '../services/trocarClienteProcesso.js';
import { erroInterno } from '../middleware/erros.js';
import { celulaCsv } from '../utils/csv.js';
import { diferenca } from '../utils/auditoriaCampos.js';
import { filtroVisibilidade, usuarioVeVisibilidade, podeVerProcesso } from '../utils/visibilidade.js';
import { criarLimiteIA } from '../middleware/limites.js';
import { lerCessao, divisaoCessao, cessaoQuitada, CAMPOS_EDITAVEIS_CESSAO as CAMPOS_CESSAO } from '../services/cessoes/regras.js';
import { dadosInstrumento } from '../services/cessoes/instrumento.js';
// A cessão sai com a conta de quem recebe o quê (sobre o valor de face, quando lançado) e a marca de quitada.
const comDivisao = c => ({
  ...c,
  divisao: divisaoCessao({ valor: c.valor_face, percentual_cedido: c.percentual_cedido ?? undefined, honorarios_percentual: c.honorarios_percentual ?? undefined }),
  quitada: cessaoQuitada(c),
});

export const processosRouter = Router();

// S-27: júnior recebe o CPF mascarado em qualquer resposta JSON deste router.
processosRouter.use(protegerDadosDoJunior);

// Rejeita :id malformado antes de bater no banco (evita 500 cru do Postgres — ver auditoria de segurança)
processosRouter.param('id', (req, res, next, id) => {
  if (!uuidValido(id)) return res.status(400).json({ ok: false, erro: 'ID inválido.' });
  next();
});

// Visibilidade (S-21): a regra mora em utils/visibilidade.js — restrito só para o Master 01. Quem não
// pode ver recebe 404, igual a um id inexistente (não revela que o processo existe).
const processoNaoEncontrado = (res) => res.status(404).json({ ok: false, erro: 'Processo não encontrado.' });
// S-20: chamada paga de IA — 20 por hora por usuário
const limiteClassificar = criarLimiteIA('classificar');

// Todos os usuários veem todos os processos (filtroVisibilidade já bloqueia os restritos)

// Última atualização do processo = a mais recente entre movimentação (DataJud) e publicação
// (Comunica/DJEN) não cancelada. Ordena a lista e alimenta "dias parado" e os filtros de período.
// data_disponibilizacao é DATE: vira meia-noite de Brasília (sem isso, meia-noite UTC = dia anterior na tela).
const PUB_EM = `(data_disponibilizacao::timestamp AT TIME ZONE 'America/Sao_Paulo')`;
const ULT_PUBLICACAO = `(SELECT MAX(${PUB_EM}) FROM publicacoes WHERE processo_id = p.id AND cancelada IS NOT TRUE)`;
const ULT_ATUALIZACAO = `GREATEST((SELECT MAX(data_movimentacao) FROM movimentacoes WHERE processo_id = p.id), ${ULT_PUBLICACAO})`;

const FILTROS_PERIODO = {
  'hoje':   `AND ${ULT_ATUALIZACAO} >= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date`,
  '7d':     `AND ${ULT_ATUALIZACAO} >= NOW() - INTERVAL '7 days'`,
  '30d':    `AND ${ULT_ATUALIZACAO} >= NOW() - INTERVAL '30 days'`,
  'sem30d': `AND ${ULT_ATUALIZACAO} < NOW() - INTERVAL '30 days'`,
  'sem60d': `AND ${ULT_ATUALIZACAO} < NOW() - INTERVAL '60 days'`,
};

// Formato CNJ: NNNNNNN-DD.AAAA.J.TR.OOOO (com pontuação) ou só dígitos (20 chars)
const CNJ_FORMATADO = /^\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}$/;
const CNJ_PURO      = /^\d{20}$/;
function validarNumeroCNJ(numero) {
  const limpo = String(numero || '').trim();
  return CNJ_FORMATADO.test(limpo) || CNJ_PURO.test(limpo.replace(/\D/g, ''));
}

// GET /api/processos
processosRouter.get('/', async (req, res) => {
  const {
    status, tribunal, vara, polo_passivo, ano, busca, situacao_atual, urgente,
    localizacao_processual, tipo_requisicao, periodo,
    produto_id, etapa, tempo_parado_min, funcao_cliente, movimentacao_pendente, cessao,
    limite = 30,
  } = req.query;
  const { pagina: page, limite: limiteSeguro, offset } = paginacaoSegura(req.query.page || req.query.pagina, limite);

  const params    = [];
  const condicoes = ['1=1', filtroVisibilidade(req.user)];

  if (status)                { params.push(status);                condicoes.push(`AND p.status = $${params.length}`); }
  if (tribunal)              { params.push(tribunal);              condicoes.push(`AND p.tribunal = $${params.length}`); }
  if (vara)                  { params.push(`%${vara}%`);           condicoes.push(`AND p.vara ILIKE $${params.length}`); }
  if (polo_passivo)          { params.push(`%${polo_passivo}%`);   condicoes.push(`AND p.polo_passivo ILIKE $${params.length}`); }
  const anoNum = Number(ano);
  const anoAtual = new Date().getFullYear();
  if (ano && Number.isInteger(anoNum) && anoNum >= 1990 && anoNum <= anoAtual + 1) {
    params.push(anoNum); condicoes.push(`AND EXTRACT(YEAR FROM p.data_distribuicao) = $${params.length}`);
  }
  if (situacao_atual)        { params.push(situacao_atual);        condicoes.push(`AND p.situacao_atual = $${params.length}`); }
  if (localizacao_processual){ params.push(localizacao_processual);condicoes.push(`AND p.localizacao_processual = $${params.length}`); }
  if (tipo_requisicao)       { params.push(tipo_requisicao);       condicoes.push(`AND p.tipo_requisicao = $${params.length}`); }
  if (produto_id)            { params.push(produto_id);            condicoes.push(`AND p.produto_id = $${params.length}`); }
  if (urgente === 'true') condicoes.push(`AND p.urgente = true`);
  if (daTabela(FILTROS_PERIODO, periodo)) condicoes.push(FILTROS_PERIODO[periodo]);
  if (etapa) {
    // etapa_atual é texto livre (gerado pela IA) e nunca é igual a um rótulo fixo de
    // ETAPA_WHERE — o fallback abaixo só entra quando `etapa` é uma etapa customizada
    // (salva via /api/processos/etapas-custom), que não tem entrada em ETAPA_WHERE.
    // Só empurra o parâmetro quando o fallback de fato o usa, senão o bind do
    // Postgres quebra por parâmetro sobrando sem placeholder correspondente.
    if (daTabela(ETAPA_WHERE, etapa)) {
      condicoes.push(`AND ${ETAPA_WHERE[etapa]}`);
    } else {
      params.push(etapa);
      condicoes.push(`AND p.etapa_atual = $${params.length}`);
    }
  }
  if (movimentacao_pendente === 'true') condicoes.push(`AND p.requer_revisao = true`);
  if (cessao === 'true') condicoes.push(`AND EXISTS (SELECT 1 FROM cessoes_credito cc WHERE cc.processo_id = p.id)`);
  const tempoNum = Number(tempo_parado_min);
  if (tempo_parado_min && !isNaN(tempoNum)) {
    params.push(tempoNum);
    condicoes.push(`AND EXTRACT(DAY FROM NOW() - ${ULT_ATUALIZACAO}) >= $${params.length}`);
  }
  if (funcao_cliente)         { params.push(`%${funcao_cliente}%`);  condicoes.push(`AND c.cargo ILIKE $${params.length}`); }
  if (busca) {
    const t = `%${busca}%`;
    params.push(t); const iNum   = params.length;
    params.push(t); const iNome  = params.length;
    params.push(t); const iPAtiv = params.length;
    params.push(t); const iPPass = params.length;
    // S-27: o júnior só busca por CPF inteiro (senão a busca parcial desmascara o CPF).
    const cpfCond = condicaoBuscaCpf(req, busca.replace(/\D/g, ''), params);
    condicoes.push(`AND (p.numero ILIKE $${iNum} OR c.nome ILIKE $${iNome} OR p.polo_ativo ILIKE $${iPAtiv} OR p.polo_passivo ILIKE $${iPPass}${cpfCond})`);
  }

  const where = condicoes.filter(Boolean).join(' ');

  const [{ total }] = await db.query(
    `SELECT COUNT(*) AS total
     FROM processos p
     LEFT JOIN clientes c ON c.id = p.cliente_id
     WHERE ${where}`,
    params
  );

  params.push(limiteSeguro, offset);

  // JOIN LATERAL evita 3 subqueries por linha — uma única busca da última movimentação e da última publicação.
  // Empate no dia fica com a movimentação (a publicação só tem a data, sem hora).
  const rows = await db.query(
    `SELECT p.id, p.numero, p.tribunal, p.vara, p.status, p.acao, p.grau, p.pje_id_processo,
            p.polo_ativo, p.polo_passivo,
            p.visibilidade, p.compartilhado, p.master_responsavel_id,
            p.situacao_atual, p.urgente, p.etapa_atual, p.localizacao_processual,
            p.status_rpv, p.status_precatorio, p.status_alvara, p.tipo_requisicao,
            p.requer_revisao, p.classificado_por, p.classificado_em, p.criado_em, p.classificacao,
            p.data_distribuicao,
            EXTRACT(YEAR FROM p.data_distribuicao)::int AS ano,
            p.data_conclusao_bloqueio, p.data_limite_pagamento,
            CASE WHEN p.situacao_atual = 'concluso_para_bloqueio' AND p.data_conclusao_bloqueio IS NOT NULL
                 THEN EXTRACT(DAY FROM NOW() - p.data_conclusao_bloqueio)::int
                 ELSE NULL END AS dias_concluso,
            c.nome AS cliente_nome, c.cargo AS cliente_cargo,
            pr.nome AS produto_nome,
            ult.data_movimentacao AS ultima_movimentacao,
            ult.texto             AS ultima_mov_texto,
            GREATEST(ult.data_movimentacao, pub.data_disponibilizacao) AS ultima_atualizacao,
            CASE WHEN pub.data_disponibilizacao > ult.data_movimentacao
                   OR (ult.data_movimentacao IS NULL AND pub.data_disponibilizacao IS NOT NULL)
                 THEN 'publicacao' WHEN ult.data_movimentacao IS NOT NULL THEN 'movimentacao' END AS ultima_atualizacao_origem,
            pub.resumo            AS ultima_pub_resumo,
            EXTRACT(DAY FROM NOW() - GREATEST(ult.data_movimentacao, pub.data_disponibilizacao))::int AS dias_parado,
            ${ETAPA_CASE} AS etapa,
            EXISTS (SELECT 1 FROM cessoes_credito cc WHERE cc.processo_id = p.id) AS tem_cessao
     FROM processos p
     LEFT JOIN clientes c  ON c.id  = p.cliente_id
     LEFT JOIN produtos  pr ON pr.id = p.produto_id
     LEFT JOIN LATERAL (
       SELECT data_movimentacao, texto
       FROM movimentacoes
       WHERE processo_id = p.id
       ORDER BY data_movimentacao DESC
       LIMIT 1
     ) ult ON true
     LEFT JOIN LATERAL (
       SELECT ${PUB_EM} AS data_disponibilizacao,
              CONCAT_WS(' — ', NULLIF(tipo_documento, ''), NULLIF(LEFT(REGEXP_REPLACE(texto, '\\s+', ' ', 'g'), 200), '')) AS resumo
       FROM publicacoes
       WHERE processo_id = p.id AND cancelada IS NOT TRUE
       ORDER BY data_disponibilizacao DESC
       LIMIT 1
     ) pub ON true
     WHERE ${where}
     ORDER BY p.urgente DESC, GREATEST(ult.data_movimentacao, pub.data_disponibilizacao) DESC NULLS LAST
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  // Botão "abrir no PJe" da lista: mesmo destino da tela do processo. O identificador interno não sai na lista.
  for (const r of rows) { r.acesso_tribunal = obterAcessoTribunal(r); delete r.pje_id_processo; }

  // Buscar valores de classificação para os processos retornados
  const ids = rows.map(r => r.id);
  let classificacoes = [];
  if (ids.length > 0) {
    classificacoes = await db.query(
      `SELECT processo_id, campo_id, valor FROM processo_classif WHERE processo_id = ANY($1)`,
      [ids]
    );
  }
  const classifMap = {};
  for (const c of classificacoes) {
    if (!classifMap[c.processo_id]) classifMap[c.processo_id] = {};
    classifMap[c.processo_id][c.campo_id] = c.valor;
  }
  // S-27: o júnior só marca urgência (e edita) onde tem tarefa; a tela usa isso para não oferecer o botão.
  const editaveis = await idsProcessosEditaveis(req, ids);
  const processosComClassif = rows.map(r => ({
    ...r, classif_valores: classifMap[r.id] || {}, pode_editar: editaveis ? editaveis.has(r.id) : true,
  }));

  res.json({ ok: true, processos: processosComClassif, total: Number(total), page, limite: limiteSeguro });
});

// Monta as condições SQL compartilhadas pelos exports (WhatsApp e Excel)
function construirFiltrosExportar(query, user) {
  const { status, situacao_atual, urgente, tribunal, busca, localizacao_processual, tipo_requisicao, periodo,
          vara, polo_passivo, produto_id, etapa, tempo_parado_min, funcao_cliente, ano, movimentacao_pendente, cessao } = query;
  const params    = [];
  const condicoes = ['1=1', filtroVisibilidade(user)];

  if (status)                { params.push(status);                condicoes.push(`AND p.status = $${params.length}`); }
  if (tribunal)              { params.push(tribunal);              condicoes.push(`AND p.tribunal = $${params.length}`); }
  if (situacao_atual)        { params.push(situacao_atual);        condicoes.push(`AND p.situacao_atual = $${params.length}`); }
  if (localizacao_processual){ params.push(localizacao_processual);condicoes.push(`AND p.localizacao_processual = $${params.length}`); }
  if (tipo_requisicao)       { params.push(tipo_requisicao);       condicoes.push(`AND p.tipo_requisicao = $${params.length}`); }
  if (vara)                  { params.push(`%${vara}%`);           condicoes.push(`AND p.vara ILIKE $${params.length}`); }
  if (polo_passivo)          { params.push(`%${polo_passivo}%`);   condicoes.push(`AND p.polo_passivo ILIKE $${params.length}`); }
  if (produto_id)            { params.push(produto_id);            condicoes.push(`AND p.produto_id = $${params.length}`); }
  if (etapa) {
    // etapa_atual é texto livre (gerado pela IA) e nunca é igual a um rótulo fixo de
    // ETAPA_WHERE — o fallback abaixo só entra quando `etapa` é uma etapa customizada
    // (salva via /api/processos/etapas-custom), que não tem entrada em ETAPA_WHERE.
    // Só empurra o parâmetro quando o fallback de fato o usa, senão o bind do
    // Postgres quebra por parâmetro sobrando sem placeholder correspondente.
    if (daTabela(ETAPA_WHERE, etapa)) {
      condicoes.push(`AND ${ETAPA_WHERE[etapa]}`);
    } else {
      params.push(etapa);
      condicoes.push(`AND p.etapa_atual = $${params.length}`);
    }
  }
  if (ano)                   { params.push(ano);                   condicoes.push(`AND EXTRACT(YEAR FROM p.data_distribuicao) = $${params.length}`); }
  if (funcao_cliente)        { params.push(`%${funcao_cliente}%`); condicoes.push(`AND c.cargo ILIKE $${params.length}`); }
  const tempoNum = Number(tempo_parado_min);
  if (tempo_parado_min && !isNaN(tempoNum)) {
    params.push(tempoNum);
    condicoes.push(`AND EXTRACT(DAY FROM NOW() - ${ULT_ATUALIZACAO}) >= $${params.length}`);
  }
  if (urgente === 'true') condicoes.push(`AND p.urgente = true`);
  if (daTabela(FILTROS_PERIODO, periodo)) condicoes.push(FILTROS_PERIODO[periodo]);
  if (movimentacao_pendente === 'true') condicoes.push(`AND p.requer_revisao = true`);
  if (cessao === 'true') condicoes.push(`AND EXISTS (SELECT 1 FROM cessoes_credito cc WHERE cc.processo_id = p.id)`);
  if (busca) {
    const t2 = `%${busca}%`;
    params.push(t2); const iNum2   = params.length;
    params.push(t2); const iNome2  = params.length;
    params.push(t2); const iPAtiv2 = params.length;
    params.push(t2); const iPPass2 = params.length;
    const cpfCond2 = condicaoBuscaCpf({ user }, busca.replace(/\D/g, ''), params);
    condicoes.push(`AND (p.numero ILIKE $${iNum2} OR c.nome ILIKE $${iNome2} OR p.polo_ativo ILIKE $${iPAtiv2} OR p.polo_passivo ILIKE $${iPPass2}${cpfCond2})`);
  }

  return { condicoes, params };
}

function formatarSituacao(situacao) {
  return situacao
    ? situacao.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase())
    : 'Sem classificação';
}

// GET /api/processos/exportar — lista filtrada em texto para WhatsApp
processosRouter.get('/exportar', async (req, res) => {
  const { condicoes, params } = construirFiltrosExportar(req.query, req.user);

  const rows = await db.query(
    `SELECT p.numero, c.nome AS cliente_nome, p.situacao_atual, p.vara,
            EXISTS (SELECT 1 FROM cessoes_credito cc WHERE cc.processo_id = p.id) AS tem_cessao,
            ${ULT_ATUALIZACAO} AS ultima_movimentacao
     FROM processos p
     LEFT JOIN clientes c ON c.id = p.cliente_id
     WHERE ${condicoes.filter(Boolean).join(' ')}
     ORDER BY p.urgente DESC, ultima_movimentacao DESC NULLS LAST
     LIMIT 500`,
    params
  );

  const linhas = rows.map(r => `${r.numero} | ${r.cliente_nome || '—'} | ${r.vara || 'Vara não informada'} | ${formatarSituacao(r.situacao_atual)}${r.tem_cessao ? ' | CESSÃO DE CRÉDITO' : ''}`);

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(linhas.join('\n'));
});

// GET /api/processos/exportar-excel — lista filtrada em CSV (abre no Excel)
processosRouter.get('/exportar-excel', async (req, res) => {
  const { condicoes, params } = construirFiltrosExportar(req.query, req.user);
  // S-27: o CSV do júnior sai sem a coluna CPF (a coluna some, não fica em branco).
  const comCpf = ehMaster(req);

  const rows = await db.query(
    `SELECT p.numero, c.nome AS cliente_nome, ${comCpf ? 'c.cpf AS cliente_cpf,' : ''} p.situacao_atual, p.tribunal, p.vara,
            p.polo_passivo, p.urgente, p.data_distribuicao,
            EXISTS (SELECT 1 FROM cessoes_credito cc WHERE cc.processo_id = p.id) AS tem_cessao,
            ${ULT_ATUALIZACAO} AS ultima_movimentacao
     FROM processos p
     LEFT JOIN clientes c ON c.id = p.cliente_id
     WHERE ${condicoes.filter(Boolean).join(' ')}
     ORDER BY p.urgente DESC, ultima_movimentacao DESC NULLS LAST
     LIMIT 500`,
    params
  );

  const colunas = ['Número', 'Cliente', ...(comCpf ? ['CPF'] : []), 'Situação', 'Tribunal', 'Vara', 'Polo Passivo', 'Urgente', 'Cessão de Crédito', 'Distribuição', 'Última Atualização'];
  const escapar = celulaCsv; // S-25: neutraliza células que começam como fórmula (= + - @)
  const linhas = rows.map(r => [
    r.numero, r.cliente_nome, ...(comCpf ? [r.cliente_cpf] : []), formatarSituacao(r.situacao_atual), r.tribunal, r.vara,
    r.polo_passivo, r.urgente ? 'Sim' : 'Não', r.tem_cessao ? 'Sim' : 'Não',
    r.data_distribuicao ? new Date(r.data_distribuicao).toLocaleDateString('pt-BR') : '',
    r.ultima_movimentacao ? new Date(r.ultima_movimentacao).toLocaleDateString('pt-BR') : '',
  ].map(escapar).join(';'));

  const csv = '﻿' + [colunas.map(escapar).join(';'), ...linhas].join('\r\n');

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="processos-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(csv);
});

// GET /api/processos/sync-status — status atual do sync (lock + última execução)
processosRouter.get('/sync-status', apenasMaster, async (req, res) => {
  try {
    const { redis } = await import('../cache/redis.js');
    const lockAtivo = await redis.exists('sync:global:lock').catch(() => 0);
    const ultima = await db.queryOne(
      `SELECT iniciado_em, concluido_em, total, via_datajud, falhas, novas_movimentacoes
       FROM sync_execucoes ORDER BY iniciado_em DESC LIMIT 1`
    ).catch(() => null);
    const emAndamento = lockAtivo && ultima && !ultima.concluido_em;
    const travado     = lockAtivo && (!ultima || ultima.concluido_em);
    res.json({ ok: true, lock_ativo: !!lockAtivo, em_andamento: emAndamento, travado, ultima_execucao: ultima || null });
  } catch (err) {
    res.json({ ok: false, lock_ativo: false, em_andamento: false, travado: false, ultima_execucao: null });
  }
});

// GET /api/processos/preview-datajud?numero=X&tribunal=Y
// Consulta o DataJud sem salvar — usado pelo modal de cadastro para pré-preencher campos
processosRouter.get('/preview-datajud', async (req, res) => {
  const { numero, tribunal } = req.query;
  if (!numero || !tribunal) {
    return res.status(400).json({ ok: false, erro: 'numero e tribunal são obrigatórios.' });
  }
  if (!validarNumeroCNJ(numero)) {
    return res.status(400).json({ ok: false, erro: 'Número fora do padrão CNJ.' });
  }
  try {
    const { consultarProcesso } = await import('../services/tribunal/datajud.js');
    const resultado = await consultarProcesso(tribunal, numero.trim());
    if (!resultado) return res.json({ ok: true, encontrado: false });
    res.json({ ok: true, encontrado: true, dados: resultado.dados });
  } catch (err) {
    console.warn('[Preview DataJud]', err.message);
    const sobrecarregado = err.message?.includes('429') || err.message?.includes('sobrecarregado');
    const mensagem = sobrecarregado
      ? 'DataJud sobrecarregado — aguarde alguns minutos e tente novamente.'
      : 'Falha ao consultar DataJud.';
    res.status(502).json({ ok: false, erro: mensagem });
  }
});

// GET /api/processos/etapas-custom — lista etapas customizadas do escritório
processosRouter.get('/etapas-custom', async (req, res) => {
  try {
    const masterId = req.user.perfil === 'master' ? req.user.id : req.user.master_id;
    const row = await db.queryOne(
      `SELECT valor FROM configuracoes WHERE categoria = 'etapas' AND chave = $1`,
      [`custom_${masterId}`]
    );
    const opcoes = row?.valor ? JSON.parse(row.valor) : [];
    res.json({ ok: true, opcoes });
  } catch (err) {
    console.error('[etapas-custom GET]', err.message);
    res.json({ ok: true, opcoes: [] });
  }
});

// POST /api/processos/etapas-custom — adiciona etapa customizada permanente
processosRouter.post('/etapas-custom', async (req, res) => {
  try {
    const masterId = req.user.perfil === 'master' ? req.user.id : req.user.master_id;
    const { label } = req.body;
    if (!label?.trim()) return res.status(400).json({ ok: false, erro: 'label obrigatório' });

    const chave = `custom_${masterId}`;
    const row = await db.queryOne(
      `SELECT valor FROM configuracoes WHERE categoria = 'etapas' AND chave = $1`, [chave]
    );
    const opcoes = row?.valor ? JSON.parse(row.valor) : [];
    if (!opcoes.includes(label.trim())) {
      opcoes.push(label.trim());
      const novoValor = JSON.stringify(opcoes);
      if (row) {
        await db.execute(`UPDATE configuracoes SET valor = $1 WHERE categoria = 'etapas' AND chave = $2`, [novoValor, chave]);
      } else {
        await db.execute(`INSERT INTO configuracoes (categoria, chave, valor) VALUES ('etapas', $1, $2)`, [chave, novoValor]);
      }
    }
    res.json({ ok: true, opcoes });
  } catch (err) {
    erroInterno(res, err);
  }
});

// GET /api/processos/:id
processosRouter.get('/:id', async (req, res) => {
  const p = await db.queryOne(
    `SELECT p.*, c.nome AS cliente_nome, c.cpf AS cliente_cpf, c.whatsapp AS cliente_whatsapp,
            pr.nome AS produto_nome, u.nome AS master_nome
     FROM processos p
     LEFT JOIN clientes c  ON c.id = p.cliente_id
     LEFT JOIN produtos  pr ON pr.id = p.produto_id
     LEFT JOIN usuarios  u  ON u.id = p.master_responsavel_id
     WHERE p.id = $1`,
    [req.params.id]
  );

  if (!p) return res.status(404).json({ ok: false, erro: 'Processo não encontrado.' });

  if (!usuarioVeVisibilidade(req.user, p.visibilidade)) return processoNaoEncontrado(res);

  const [cessoes, tesesCliente] = await Promise.all([
    db.query(
      `SELECT cc.*, u.nome AS criado_por_nome
       FROM cessoes_credito cc
       LEFT JOIN usuarios u ON u.id = cc.criado_por
       WHERE cc.processo_id = $1
       ORDER BY cc.criado_em DESC`,
      [req.params.id]
    ).catch(() => []),
    p.cliente_id
      ? db.query(
          `SELECT cp.id AS cliente_produto_id, cp.produto_id, cp.honorarios_pct,
                  pr.nome AS produto_nome
           FROM cliente_produtos cp
           JOIN produtos pr ON pr.id = cp.produto_id
           WHERE cp.cliente_id = $1 AND pr.ativo = true
           ORDER BY pr.nome`,
          [p.cliente_id]
        )
      : Promise.resolve([]),
  ]);

  // S-27: a ficha diz se o usuário pode editar (Master sempre; júnior só com tarefa no processo).
  const podeEditar = ehMaster(req) || await temTarefaNoProcesso(req.user?.id, req.params.id);

  res.json({
    ok: true,
    processo: { ...p, tem_cessao: cessoes.length > 0, pode_editar: podeEditar, acesso_tribunal: obterAcessoTribunal(p) },
    cessoes: cessoes.map(comDivisao),
    teses_cliente: tesesCliente,
  });
});

// POST /api/processos/:id/cessao — registra cessão de crédito e gera tarefa de habilitação
processosRouter.post('/:id/cessao', apenasMaster, async (req, res) => {
  const { erro, dados } = lerCessao(req.body, { criando: true });
  if (erro) return res.status(400).json({ ok: false, erro });
  const { atribuido_a } = req.body;

  const proc = await db.queryOne(`SELECT id, numero, visibilidade FROM processos WHERE id = $1`, [req.params.id]);
  if (!proc || !usuarioVeVisibilidade(req.user, proc.visibilidade)) return processoNaoEncontrado(res);

  const [cessao] = await db.query(
    `INSERT INTO cessoes_credito
       (processo_id, cessionario_nome, cessionario_documento, valor_face, valor_cessao,
        percentual_cedido, data_cessao, observacoes, criado_por,
        honorarios_percentual, habilitacao, instrumento_link, recebido_em, recebido_valor)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     RETURNING *`,
    [req.params.id, dados.cessionario_nome, dados.cessionario_documento,
     dados.valor_face, dados.valor_cessao, dados.percentual_cedido,
     dados.data_cessao, dados.observacoes, req.user.id,
     dados.honorarios_percentual, dados.habilitacao, dados.instrumento_link, dados.recebido_em, dados.recebido_valor]
  );

  // Gera automaticamente a tarefa de habilitação do cessionário (entra no fluxo de assinatura)
  const [tarefa] = await db.query(
    `INSERT INTO tarefas (processo_id, tipo, descricao, instrucao, atribuido_a, validado_por, urgencia)
     VALUES ($1, 'assinatura', $2, $3, $4, $5, 'ALTO')
     RETURNING *`,
    [req.params.id,
     `Habilitação do cessionário — ${dados.cessionario_nome} — ${proc.numero}`,
     'Preparar e juntar no PJe a petição de habilitação do cessionário; depois conferir e assinar.',
     atribuido_a || null, req.user.id]
  ).catch(() => [null]);

  await registrarAuditoria({
    usuarioId: req.user.id, acao: 'criar', entidade: 'cessao_credito',
    entidadeId: cessao.id, valorDepois: cessao, ip: req._ip,
  }).catch(() => {});

  res.status(201).json({ ok: true, cessao: comDivisao(cessao), tarefa });
});

// PATCH /api/processos/:id/cessao/:cessaoId — corrige a cessão e lança habilitação, instrumento e recebimento
processosRouter.patch('/:id/cessao/:cessaoId', apenasMaster, async (req, res) => {
  if (!uuidValido(req.params.id) || !uuidValido(req.params.cessaoId)) return res.status(400).json({ ok: false, erro: 'Id inválido.' });
  if (await podeVerProcesso(req.user, req.params.id) !== true) return processoNaoEncontrado(res);
  const antes = await db.queryOne(
    `SELECT * FROM cessoes_credito WHERE id = $1 AND processo_id = $2`,
    [req.params.cessaoId, req.params.id]
  );
  if (!antes) return res.status(404).json({ ok: false, erro: 'Cessão não encontrada.' });

  const { erro, dados } = lerCessao(req.body);
  if (erro) return res.status(400).json({ ok: false, erro });
  const campos = CAMPOS_CESSAO.filter(c => dados[c] !== undefined);
  if (!campos.length) return res.status(400).json({ ok: false, erro: 'Nenhum campo para alterar.' });

  const [depois] = await db.query(
    `UPDATE cessoes_credito SET ${campos.map((c, i) => `${c} = $${i + 1}`).join(', ')}, atualizado_em = NOW()
      WHERE id = $${campos.length + 1} AND processo_id = $${campos.length + 2}
      RETURNING *`,
    [...campos.map(c => dados[c]), req.params.cessaoId, req.params.id]
  );
  await registrarAuditoria({
    usuarioId: req.user.id, acao: 'editar', entidade: 'cessao_credito',
    entidadeId: req.params.cessaoId, valorAntes: antes, valorDepois: depois, ip: req._ip,
  }).catch(() => {});

  res.json({ ok: true, cessao: comDivisao(depois) });
});

// GET /api/processos/:id/cessao/:cessaoId/instrumento — dados prontos para gerar o instrumento de cessão (Parte 6)
processosRouter.get('/:id/cessao/:cessaoId/instrumento', apenasMaster, async (req, res) => {
  if (!uuidValido(req.params.id) || !uuidValido(req.params.cessaoId)) return res.status(400).json({ ok: false, erro: 'Id inválido.' });
  if (await podeVerProcesso(req.user, req.params.id) !== true) return processoNaoEncontrado(res);
  const cessao = await db.queryOne(`SELECT * FROM cessoes_credito WHERE id = $1 AND processo_id = $2`, [req.params.cessaoId, req.params.id]);
  if (!cessao) return res.status(404).json({ ok: false, erro: 'Cessão não encontrada.' });
  const processo = await db.queryOne(
    `SELECT p.numero, p.vara, p.polo_passivo, p.situacao_atual, c.nome AS cliente_nome, c.cpf AS cliente_cpf, c.cargo AS cliente_cargo, c.drive_pasta_url
       FROM processos p LEFT JOIN clientes c ON c.id = p.cliente_id WHERE p.id = $1`, [req.params.id]);
  const precatorio = await db.queryOne(
    `SELECT numero FROM precatorios WHERE (processo_origem_id = $1 OR id = $2) AND numero IS NOT NULL ORDER BY criado_em LIMIT 1`,
    [req.params.id, cessao.precatorio_id]);
  const cliente = processo?.cliente_nome
    ? { nome: processo.cliente_nome, cpf: processo.cliente_cpf, cargo: processo.cliente_cargo, drive_pasta_url: processo.drive_pasta_url } : null;
  res.json({ ok: true, ...dadosInstrumento({ cessao, processo, cliente, precatorio }) });
});

// DELETE /api/processos/:id/cessao/:cessaoId — remove registro de cessão
processosRouter.delete('/:id/cessao/:cessaoId', apenasMaster, async (req, res) => {
  if (await podeVerProcesso(req.user, req.params.id) !== true) return processoNaoEncontrado(res);
  const cessao = await db.queryOne(
    `SELECT * FROM cessoes_credito WHERE id = $1 AND processo_id = $2`,
    [req.params.cessaoId, req.params.id]
  );
  if (!cessao) return res.status(404).json({ ok: false, erro: 'Cessão não encontrada.' });

  await db.execute(`DELETE FROM cessoes_credito WHERE id = $1`, [req.params.cessaoId]);
  await registrarAuditoria({
    usuarioId: req.user.id, acao: 'excluir', entidade: 'cessao_credito',
    entidadeId: req.params.cessaoId, valorAntes: cessao, ip: req._ip,
  }).catch(() => {});

  res.json({ ok: true });
});

// POST /api/processos — cadastro manual por número
processosRouter.post('/', async (req, res) => {
  const { numero, tribunal, sistema, grau = '1', cliente_id, produto_id, master_responsavel_id,
          vara, acao, polo_ativo, polo_passivo, periodo_inicio, periodo_fim } = req.body;
  // Só o Master grava estes valores (como valor da causa/RPV); do júnior são ignorados no cadastro.
  const podeValores = req.user?.perfil === 'master';
  const valoresIniciais = {
    valor_estimativa: podeValores ? valorOpcional(req.body.valor_estimativa) : null,
    valor_proposta: podeValores ? valorOpcional(req.body.valor_proposta) : null,
  };
  if (valoresIniciais.valor_estimativa === false || valoresIniciais.valor_proposta === false) {
    return res.status(400).json({ ok: false, erro: 'Valor da estimativa ou da proposta inválido.' });
  }

  if (!numero || !tribunal) {
    return res.status(400).json({ ok: false, erro: 'numero e tribunal são obrigatórios.' });
  }
  if (!validarNumeroCNJ(numero)) {
    return res.status(400).json({ ok: false, erro: 'Número fora do padrão CNJ (NNNNNNN-DD.AAAA.J.TR.OOOO).' });
  }
  if (!['1','2'].includes(grau)) {
    return res.status(400).json({ ok: false, erro: 'grau deve ser 1 ou 2.' });
  }
  // Inferir sistema pelo tribunal se não enviado. TRF1, TRF3 e TRF5 operam PJe;
  // TRF4 e TRF6, eproc. Tribunais estaduais caem em PJe.
  const SISTEMA_TRF = { TRF1: 'pje', TRF3: 'pje', TRF4: 'eproc', TRF5: 'pje', TRF6: 'eproc' };
  const sistemaFinal = sistema || SISTEMA_TRF[tribunal] || 'pje';
  if (!['pje','eproc'].includes(sistemaFinal)) {
    return res.status(400).json({ ok: false, erro: 'sistema deve ser pje ou eproc.' });
  }

  // Master responsável: quem cadastrou (ou o informado, se Master 01)
  const masterId = req.user.pode_marcar_restrito && master_responsavel_id
    ? master_responsavel_id
    : (req.user.perfil === 'master' ? req.user.id : req.user.master_id);

  try {
    const [novo] = await db.query(
      `INSERT INTO processos (numero, tribunal, sistema, grau, vara, acao, polo_ativo, polo_passivo,
                              cliente_id, produto_id, master_responsavel_id, periodo_inicio, periodo_fim,
                              valor_estimativa, valor_proposta)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING id, numero, tribunal, sistema, grau`,
      [numero.trim(), tribunal, sistemaFinal, grau, vara ?? null, acao ?? null,
       polo_ativo ?? null, polo_passivo ?? null,
       cliente_id ?? null, produto_id ?? null, masterId,
       periodo_inicio || null, periodo_fim || null,
       valoresIniciais.valor_estimativa ?? null, valoresIniciais.valor_proposta ?? null]
    );

    await registrarAuditoria({
      usuarioId: req.user.id, acao: 'criar', entidade: 'processo',
      entidadeId: novo.id, valorDepois: novo, ip: req._ip,
    });

    // Religa publicações e tarefas de prazo órfãs que chegaram antes do cadastro deste processo
    try {
      const numeroLimpo = numero.replace(/\D/g, '');
      await db.query(
        `UPDATE publicacoes SET processo_id = $1
         WHERE processo_id IS NULL AND numero_processo_raw = $2`,
        [novo.id, numeroLimpo]
      );
      await db.query(
        `UPDATE tarefas t SET processo_id = $1
         FROM publicacoes pub
         WHERE t.publicacao_id = pub.id AND t.processo_id IS NULL AND pub.processo_id = $1`,
        [novo.id]
      );
    } catch (e) { console.warn('[Processos] Religamento de publicações/tarefas falhou:', e.message); }

    // Enfileira sync individual imediato pelo DataJud (fila separada, não bloqueia o lote)
    try {
      const { enfileirarSincronizarProcesso } = await import('../workers/index.js');
      await enfileirarSincronizarProcesso(novo.id);
    } catch { /* Redis indisponível — sync acontece no próximo ciclo horário */ }

    res.status(201).json({ ok: true, processo: novo });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ ok: false, erro: 'Número de processo já cadastrado.' });
    throw e;
  }
});

// PATCH /api/processos/:id
// PUT /api/processos/:id/cliente — troca o cliente vinculado ao processo (só Master). O campo de texto
// "polo ativo" da ficha NÃO troca o cliente; esta rota troca, com auditoria (ver services/trocarClienteProcesso.js).
processosRouter.put('/:id/cliente', apenasMaster, async (req, res) => {
  if (!uuidValido(req.params.id) || !uuidValido(req.body?.cliente_id)) {
    return res.status(400).json({ ok: false, erro: 'Processo ou cliente inválido.' });
  }
  const dono = await db.queryOne('SELECT visibilidade FROM processos WHERE id = $1', [req.params.id]);
  if (!dono || !usuarioVeVisibilidade(req.user, dono.visibilidade)) return processoNaoEncontrado(res);
  try {
    const r = await trocarClienteDoProcesso({ processoId: req.params.id, clienteId: req.body.cliente_id, usuarioId: req.user.id, ip: req._ip });
    res.json({ ok: true, ...r });
  } catch (err) {
    if (err instanceof ErroTroca) return res.status(err.status).json({ ok: false, erro: err.message });
    throw err;
  }
});

processosRouter.patch('/:id', async (req, res) => {
  const dono = await db.queryOne('SELECT master_responsavel_id, compartilhado, visibilidade, tribunal, grau FROM processos WHERE id = $1', [req.params.id]);
  if (!dono || !usuarioVeVisibilidade(req.user, dono.visibilidade)) return processoNaoEncontrado(res);

  // S-27 (IDOR de 11/07): júnior só edita processo em que tem tarefa, e sem valor da causa/RPV/status.
  if (!(await liberarEdicaoDoJunior(req, res, req.params.id))) return;

  const campos      = ['status', 'vara', 'juiz', 'valor_causa', 'valor_rpv', 'valor_estimativa', 'valor_proposta', 'tipo_execucao', 'polo_passivo', 'polo_ativo', 'acao', 'notas', 'periodo_inicio', 'periodo_fim', 'classificacao'];
  const camposData  = new Set(['periodo_inicio', 'periodo_fim']);
  // Valores da estimativa e da proposta: aceita "9.565,98"; vazio limpa; lixo é recusado.
  for (const campo of ['valor_estimativa', 'valor_proposta']) {
    if (req.body[campo] === undefined) continue;
    const v = valorOpcional(req.body[campo]);
    if (v === false) return res.status(400).json({ ok: false, erro: 'Valor inválido. Use um número maior que zero (ex.: 9.565,98).' });
    req.body[campo] = v;
  }
  const updates = [];
  const params  = [];

  for (const campo of campos) {
    if (req.body[campo] !== undefined) {
      const valor = camposData.has(campo) ? (req.body[campo] || null) : req.body[campo];
      params.push(valor);
      updates.push(`${campo} = $${params.length}`);
    }
  }

  if (req.body.pje_id_processo !== undefined) {
    let idProcesso;
    try {
      idProcesso = extrairIdProcessoPje(req.body.pje_id_processo, dono);
    } catch (err) {
      return res.status(400).json({ ok: false, erro: err.message });
    }
    params.push(idProcesso);
    updates.push(`pje_id_processo = $${params.length}`);
  }

  // Visibilidade: só Master 01 pode marcar restrito
  if (req.body.visibilidade !== undefined) {
    if (!['normal', 'restrito'].includes(req.body.visibilidade)) {
      return res.status(400).json({ ok: false, erro: 'visibilidade deve ser normal ou restrito.' });
    }
    if (req.body.visibilidade === 'restrito' && !req.user.pode_marcar_restrito) {
      return res.status(403).json({ ok: false, erro: 'Apenas Master 01 pode marcar processos como restritos.' });
    }
    params.push(req.body.visibilidade);
    updates.push(`visibilidade = $${params.length}`);
  }

  if (updates.length === 0) return res.status(400).json({ ok: false, erro: 'Nenhum campo para atualizar.' });

  // S-13: retrato dos campos que vão mudar, para o log trazer só o antes e o depois deles. Os nomes
  // das colunas saem dos próprios `updates` montados acima (literais do código, nada do cliente), e
  // os valores são os de fato gravados (ex.: o id extraído de `pje_id_processo`).
  const gravados = Object.fromEntries(updates.map(u => { const [campo, marca] = u.split(' = $'); return [campo, params[Number(marca) - 1]]; }));
  const camposGravados = Object.keys(gravados);
  const antes = await db.queryOne(`SELECT ${camposGravados.join(', ')} FROM processos WHERE id = $1`, [req.params.id]);

  params.push(req.params.id);
  updates.push(`atualizado_em = NOW()`);

  await db.execute(
    `UPDATE processos SET ${updates.join(', ')} WHERE id = $${params.length}`,
    params
  );

  // `notas` é texto livre: o log só marca que mudou. O resto entra com antes e depois.
  const mudancas = diferenca(antes, gravados, camposGravados, { ocultar: ['notas'] });
  if (mudancas.mudou) {
    await registrarAuditoria({
      usuarioId: req.user.id, acao: 'editar', entidade: 'processo', entidadeId: req.params.id,
      valorAntes: mudancas.antes, valorDepois: mudancas.depois, ip: req._ip,
    });
  }

  res.json({ ok: true });
});

// POST /api/processos/importar-painel — desativado (Puppeteer bloqueado pelos tribunais)
processosRouter.post('/importar-painel', apenasMaster, (req, res) => {
  res.status(410).json({ ok: false, erro: 'Importação via PJe desativada. Cadastre processos manualmente pelo número.' });
});

// POST /api/processos/sync-todos — dispara sync de todos os processos ativos imediatamente
processosRouter.post('/sync-todos', apenasMaster, async (req, res) => {
  const forcar = req.body?.force === true || req.query?.force === 'true';

  if (forcar) {
    try {
      // R-06: "forçar" só tira um lock PARADO (sem batimento). Apagar o de uma execução viva deixava
      // dois syncs rodando ao mesmo tempo; com o lock vivo, o job enfileirado abaixo espera ou é ignorado.
      const { redis } = await import('../cache/redis.js');
      const { liberarLockSeInativo } = await import('../services/tribunal/syncLock.js');
      const liberou = await liberarLockSeInativo(redis);
      console.log(liberou
        ? '[Sync] Lock parado removido por solicitação manual (force=true)'
        : '[Sync] force=true: não há lock parado (nada removido)');
    } catch { /* Redis indisponível */ }
  }

  try {
    const { syncQueue } = await import('../workers/index.js');
    if (syncQueue) {
      // Remove jobs manuais pendentes (nunca toca nos jobs do scheduler — têm ID com prefixo 'repeat:')
      const pendentes = await syncQueue.getJobs(['waiting', 'delayed']).catch(() => []);
      for (const j of pendentes) {
        if (j.name === 'sincronizar-todos' && !String(j.id).startsWith('repeat:')) {
          await j.remove().catch(() => {});
        }
      }
      await syncQueue.add('sincronizar-todos', {}, { removeOnComplete: 5, removeOnFail: 5 });
      console.log('[Sync] Sync manual de todos os processos enfileirado');
      return res.json({ ok: true, status: 'enfileirado', mensagem: 'Sync iniciado. Pode levar alguns minutos dependendo do número de processos.' });
    }
  } catch (err) {
    console.warn('[Sync] Redis indisponível para enfileirar:', err.message);
  }

  // Fallback: roda direto (bloqueia a requisição — evitar em produção com 800+ processos)
  try {
    const { sincronizarTodos } = await import('../services/tribunal/sync.js');
    const resultado = await sincronizarTodos();
    if (resultado?.ignorado) return res.json({ ok: true, ignorado: true, motivo: resultado.motivo });
    const ok   = resultado.filter(r => r.ok).length;
    const fail = resultado.filter(r => !r.ok).length;
    res.json({ ok: true, total: resultado.length, sincronizados: ok, falhas: fail });
  } catch (err) {
    erroInterno(res, err);
  }
});

// POST /api/processos/:id/sync — enfileira sync individual (não bloqueia — Puppeteer leva 60-90s)
processosRouter.post('/:id/sync', async (req, res) => {
  const { id } = req.params;
  if (await podeVerProcesso(req.user, id) !== true) return processoNaoEncontrado(res);
  try {
    const { enfileirarSincronizarProcesso } = await import('../workers/index.js');
    await enfileirarSincronizarProcesso(id);
    console.log(`[Sync individual] enfileirado: ${id}`);
    return res.json({ ok: true, status: 'enfileirado' });
  } catch { /* Redis indisponível — fallback síncrono */ }

  // Fallback sem Redis: roda direto mas pode exceder timeout HTTP do proxy
  try {
    const { sincronizarProcesso } = await import('../services/tribunal/sync.js');
    const resultado = await sincronizarProcesso(id);
    res.json({ ok: true, ...resultado });
  } catch (err) {
    erroInterno(res, err);
  }
});

// PATCH /api/processos/:id/urgente — marcar/desmarcar urgência
processosRouter.patch('/:id/urgente', async (req, res) => {
  const dono = await db.queryOne('SELECT master_responsavel_id, compartilhado, visibilidade FROM processos WHERE id = $1', [req.params.id]);
  if (!dono || !usuarioVeVisibilidade(req.user, dono.visibilidade)) return processoNaoEncontrado(res);

  // S-27 (IDOR de 11/07): júnior só marca urgência em processo em que tem tarefa atribuída.
  if (!ehMaster(req) && !(await temTarefaNoProcesso(req.user?.id, req.params.id))) {
    return res.status(403).json({ ok: false, erro: MSG_SO_RESPONSAVEL });
  }

  const { urgente } = req.body;
  const antes = await db.queryOne('SELECT urgente FROM processos WHERE id = $1', [req.params.id]);
  await db.execute(
    `UPDATE processos SET urgente = $1, classificado_por = $2, classificado_em = NOW(), atualizado_em = NOW() WHERE id = $3`,
    [!!urgente, req.user.id, req.params.id]
  );
  await registrarAuditoria({
    usuarioId: req.user.id, acao: 'urgente', entidade: 'processo', entidadeId: req.params.id,
    valorAntes: { urgente: !!antes?.urgente }, valorDepois: { urgente: !!urgente }, ip: req._ip,
  });
  res.json({ ok: true });
});

// PATCH /api/processos/:id/situacao — classificação manual
processosRouter.patch('/:id/situacao', async (req, res, next) => {
 try {
  const dono = await db.queryOne(
    `SELECT master_responsavel_id, compartilhado, situacao_atual, etapa_atual, numero, tribunal, vara,
            data_limite_pagamento, status_rpv, status_precatorio, valor_homologado, cliente_id, produto_id,
            visibilidade, (SELECT nome FROM produtos WHERE id = processos.produto_id) AS produto_nome
     FROM processos WHERE id = $1`,
    [req.params.id]
  );
  if (!dono || !usuarioVeVisibilidade(req.user, dono.visibilidade)) return processoNaoEncontrado(res);

  // S-27: a classificação segue aberta ao júnior, mas sem o valor homologado e com urgência só nos processos dele.
  if (!(await liberarClassificacaoDoJunior(req, res, req.params.id))) return;

  const campos  = ['situacao_atual','etapa_atual','localizacao_processual','tipo_requisicao',
                   'status_rpv','status_precatorio','status_alvara','valor_homologado','urgente',
                   'data_conclusao_bloqueio','data_limite_pagamento','classificacao'];
  // Colunas DATE/NUMERIC não aceitam string vazia — o frontend manda '' para "campo limpo".
  const camposVazioViraNull = new Set(['valor_homologado', 'data_conclusao_bloqueio', 'data_limite_pagamento']);
  const updates = [];
  const params  = [];
  let produtoAlterado = false;
  let produtoNovo = null;

  for (const campo of campos) {
    if (req.body[campo] !== undefined) {
      const valor = camposVazioViraNull.has(campo) && req.body[campo] === '' ? null : req.body[campo];
      params.push(valor);
      updates.push(`${campo} = $${params.length}`);
    }
  }

  // A tese jurídica é o produto efetivamente contratado pelo cliente. Alterá-la
  // impacta protocolo e honorários, portanto exige Master e vínculo contratual.
  if (req.body.produto_id !== undefined) {
    if (req.user.perfil !== 'master') {
      return res.status(403).json({ ok: false, erro: 'Apenas Masters podem alterar a tese jurídica do processo.' });
    }

    const produtoId = req.body.produto_id || null;
    if (produtoId && !uuidValido(produtoId)) {
      return res.status(400).json({ ok: false, erro: 'Tese jurídica inválida.' });
    }

    if (produtoId !== dono.produto_id) {
      if (produtoId) {
        produtoNovo = await db.queryOne(
          `SELECT id, nome FROM produtos WHERE id = $1 AND ativo = true`,
          [produtoId]
        );
        if (!produtoNovo) {
          return res.status(400).json({ ok: false, erro: 'Tese jurídica inexistente ou inativa.' });
        }
        if (!dono.cliente_id) {
          return res.status(409).json({ ok: false, erro: 'Vincule um cliente ao processo antes de definir a tese jurídica.' });
        }

        const vinculo = await db.queryOne(
          `SELECT id FROM cliente_produtos WHERE cliente_id = $1 AND produto_id = $2`,
          [dono.cliente_id, produtoId]
        );
        if (!vinculo) {
          return res.status(409).json({ ok: false, erro: 'Esta tese ainda não está contratada por este cliente. Vincule-a ao contrato antes de aplicá-la ao processo.' });
        }
      }

      params.push(produtoId);
      updates.push(`produto_id = $${params.length}`);
      // Mantém o campo legado coerente enquanto relatórios antigos ainda o utilizam.
      params.push(produtoNovo?.nome || null);
      updates.push(`classificacao = $${params.length}`);
      produtoAlterado = true;
    }
  }

  if (updates.length === 0) return res.status(400).json({ ok: false, erro: 'Nenhum campo para atualizar.' });

  // Detecta mudança de situação para registrar início
  if (req.body.situacao_atual && req.body.situacao_atual !== dono.situacao_atual) {
    updates.push(`data_inicio_situacao = NOW()`);
  }

  params.push(req.user.id);
  updates.push(`classificado_por = $${params.length}`);
  updates.push(`classificado_em = NOW()`);
  // Qualquer revisão manual (mudando ou confirmando o valor) satisfaz o pedido de revisão
  updates.push(`requer_revisao = false`);
  updates.push(`atualizado_em = NOW()`);
  params.push(req.params.id);

  await db.execute(`UPDATE processos SET ${updates.join(', ')} WHERE id = $${params.length}`, params);

  if (produtoAlterado) {
    await registrarAuditoria({
      usuarioId: req.user.id,
      acao: 'alterar_tese_processo',
      entidade: 'processo',
      entidadeId: req.params.id,
      valorAntes: { produto_id: dono.produto_id, produto_nome: dono.produto_nome },
      valorDepois: { produto_id: produtoNovo?.id || null, produto_nome: produtoNovo?.nome || null },
      ip: req._ip,
    });
  }

  // Registra histórico se mudou situação
  if (req.body.situacao_atual && req.body.situacao_atual !== dono.situacao_atual) {
    await db.execute(
      `INSERT INTO historico_situacao (processo_id, situacao_anterior, situacao_nova, etapa_anterior, etapa_nova, usuario_id, fonte)
       VALUES ($1,$2,$3,$4,$5,$6,'manual')`,
      [req.params.id, dono.situacao_atual, req.body.situacao_atual, dono.etapa_atual, req.body.etapa_atual || null, req.user.id]
    ).catch(err => console.warn(`[Situacao] historico_situacao falhou ${req.params.id}:`, err.message));
  }

  // Prazo limite de pagamento (RPV/Precatório): mantém uma única tarefa de prazo por processo,
  // criando/atualizando o evento no Calendar quando a data muda.
  if (req.body.data_limite_pagamento !== undefined && req.body.data_limite_pagamento !== dono.data_limite_pagamento) {
    const novaData = req.body.data_limite_pagamento;
    const tarefaExistente = await db.queryOne(
      `SELECT id, calendar_event_id FROM tarefas WHERE processo_id = $1 AND tipo = 'prazo_pagamento' AND status NOT IN ('concluida','cancelada')`,
      [req.params.id]
    );

    if (!novaData) {
      // Prazo removido: cancela a tarefa e apaga o evento
      if (tarefaExistente) {
        await db.execute(`UPDATE tarefas SET status = 'cancelada' WHERE id = $1`, [tarefaExistente.id]);
        if (tarefaExistente.calendar_event_id) deletarEventoCalendar(tarefaExistente.calendar_event_id).catch(() => {});
      }
    } else if (tarefaExistente) {
      await db.execute(`UPDATE tarefas SET prazo_data = $1 WHERE id = $2`, [novaData, tarefaExistente.id]);
      if (tarefaExistente.calendar_event_id) {
        atualizarEventoCalendar(tarefaExistente.calendar_event_id, { dataHora: new Date(`${novaData}T08:00:00`) }).catch(() => {});
      }
    } else {
      const [novaTarefa] = await db.query(
        `INSERT INTO tarefas (processo_id, tipo, descricao, urgencia, prazo_data, validado_por, status)
         VALUES ($1, 'prazo_pagamento', $2, 'ALTO', $3::date, $4, 'pendente')
         RETURNING id`,
        [req.params.id, `Prazo limite de pagamento — ${dono.numero}`, novaData, req.user.id]
      );
      criarEventoCalendar({
        titulo:    `Prazo de Pagamento — ${dono.numero}`,
        dataHora:  new Date(`${novaData}T08:00:00`),
        tipo:      'Prazo de Pagamento',
        vara:      dono.vara,
        tribunal:  dono.tribunal,
        processoId: req.params.id,
        descricao: `Prazo limite para pagamento de RPV/Precatório do processo ${dono.numero}.`,
      }).then(eventId => {
        if (eventId) db.execute(`UPDATE tarefas SET calendar_event_id = $1 WHERE id = $2`, [eventId, novaTarefa.id]).catch(() => {});
      }).catch(() => {});
    }
  }

  // RPV paga / precatório com pagamento disponibilizado: gera o honorário automaticamente,
  // usando o percentual já contratado (cliente_produtos.honorarios_pct) — evita lançamento
  // manual duplicado e mantém o Financeiro em dia com o que já foi homologado.
  const rpvVirouPaga        = req.body.status_rpv === 'paga' && dono.status_rpv !== 'paga';
  const precatorioVirouPago = req.body.status_precatorio === 'pagamento_disponibilizado' && dono.status_precatorio !== 'pagamento_disponibilizado';
  const valorHomologado     = req.body.valor_homologado !== undefined ? req.body.valor_homologado : dono.valor_homologado;

  const produtoIdEfetivo = req.body.produto_id !== undefined ? (req.body.produto_id || null) : dono.produto_id;

  if ((rpvVirouPaga || precatorioVirouPago) && valorHomologado && dono.cliente_id && produtoIdEfetivo) {
    const tipoHonorario = rpvVirouPaga ? 'rpv' : 'precatorio';
    const jaExiste = await db.queryOne(
      `SELECT id FROM honorarios WHERE processo_id = $1 AND tipo = $2`,
      [req.params.id, tipoHonorario]
    ).catch(() => null);

    if (!jaExiste) {
      const vinculo = await db.queryOne(
        `SELECT honorarios_pct FROM cliente_produtos WHERE cliente_id = $1 AND produto_id = $2`,
        [dono.cliente_id, produtoIdEfetivo]
      ).catch(() => null);

      if (vinculo?.honorarios_pct) {
        const valorHonorario = (Number(valorHomologado) * Number(vinculo.honorarios_pct)) / 100;
        await db.query(
          `INSERT INTO honorarios (processo_id, master_responsavel_id, tipo, valor_bruto, percentual, valor_honorario, registrado_por)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [req.params.id, req.user.perfil === 'master' ? req.user.id : req.user.master_id,
           tipoHonorario, valorHomologado, vinculo.honorarios_pct, valorHonorario, req.user.id]
        ).catch(err => console.warn(`[Financeiro] Honorário automático falhou ${req.params.id}:`, err.message));
      }
    }
  }

  res.json({ ok: true });
 } catch (err) { next(err); }
});

// R-07: relê tipo e status da requisição logo antes de gravar (a chamada da IA demora) e deixa a IA só
// avançar o que já existe, nunca rebaixar nem sobrescrever o que foi definido à mão.
async function requisicaoPreservandoManual(processoId, resultado) {
  const atual = await db.queryOne(
    `SELECT tipo_requisicao, status_rpv, status_precatorio, status_alvara FROM processos WHERE id = $1`,
    [processoId]
  );
  return preservarRequisicaoManual(atual, resultado);
}

// POST /api/processos/:id/classificar — classifica com Claude (chamada paga: só Master)
processosRouter.post('/:id/classificar', apenasMaster, limiteClassificar, async (req, res) => {
  const processo = await db.queryOne(
    `SELECT p.*, pr.nome AS produto_nome FROM processos p LEFT JOIN produtos pr ON pr.id = p.produto_id WHERE p.id = $1`,
    [req.params.id]
  );
  if (!processo || !usuarioVeVisibilidade(req.user, processo.visibilidade)) return processoNaoEncontrado(res);

  const movimentacoes = await db.query(
    `SELECT texto, data_movimentacao FROM movimentacoes WHERE processo_id = $1 ORDER BY data_movimentacao DESC LIMIT 15`,
    [req.params.id]
  );

  const { ai } = await import('../services/ai/index.js');
  const resultado = await ai.classificar({
    numero: processo.numero, tribunal: processo.tribunal,
    produto: processo.produto_nome, movimentacoes,
    situacao_atual: processo.situacao_atual,
  });

  // Resposta ilegível da IA: não grava nada (antes, o fallback gravava 'nao_iniciado'/'a_definir' por cima do manual)
  if (!resultado) {
    return res.status(502).json({ ok: false, erro: 'A IA não devolveu uma classificação utilizável. Nada foi alterado no processo.' });
  }
  const requisicao = await requisicaoPreservandoManual(req.params.id, resultado);

  const situacaoMudou = resultado.situacao_atual && resultado.situacao_atual !== processo.situacao_atual;

  await db.execute(
    `UPDATE processos SET
       situacao_atual = COALESCE($1, situacao_atual),
       etapa_atual = COALESCE($2, etapa_atual),
       localizacao_processual = COALESCE($3, localizacao_processual),
       tipo_requisicao = COALESCE($4, tipo_requisicao),
       status_rpv = COALESCE($5, status_rpv),
       status_precatorio = COALESCE($6, status_precatorio),
       status_alvara = COALESCE($7, status_alvara),
       requer_revisao = $8,
       classificado_por = 'claude',
       classificado_em = NOW(),
       data_inicio_situacao = CASE WHEN $9 THEN NOW()::date ELSE data_inicio_situacao END,
       atualizado_em = NOW()
     WHERE id = $10`,
    [
      resultado.situacao_atual, resultado.etapa_atual, resultado.localizacao_processual,
      requisicao.tipo_requisicao, requisicao.status_rpv, requisicao.status_precatorio,
      requisicao.status_alvara, resultado.confianca === 'BAIXA',
      situacaoMudou, req.params.id,
    ]
  );

  if (situacaoMudou) {
    await db.execute(
      `INSERT INTO historico_situacao (processo_id, situacao_anterior, situacao_nova, etapa_anterior, etapa_nova, usuario_id, fonte)
       VALUES ($1,$2,$3,$4,$5,'claude','claude')`,
      [req.params.id, processo.situacao_atual, resultado.situacao_atual, processo.etapa_atual, resultado.etapa_atual]
    ).catch(err => console.warn(`[Classificar] historico_situacao falhou ${req.params.id}:`, err.message));
  }

  res.json({ ok: true, resultado, requer_revisao: resultado.confianca === 'BAIXA' });
});

// ── COMPLETAR POLOS ──────────────────────────────────────────
// Estado persistido em Redis com TTL — sobrevive a restart e funciona com múltiplas instâncias.
const POLOS_KEY = 'polos:progress';
const POLOS_TTL = 24 * 3600; // 24h

async function lerPolosProgress() {
  try {
    const { redis } = await import('../cache/redis.js');
    const raw = await redis.get(POLOS_KEY);
    if (!raw) return { rodando: false, total: 0, ok: 0, erros: 0, iniciado_em: null, finalizado_em: null };
    return JSON.parse(raw);
  } catch {
    return { rodando: false, total: 0, ok: 0, erros: 0, iniciado_em: null, finalizado_em: null };
  }
}
async function salvarPolosProgress(estado) {
  try {
    const { redis } = await import('../cache/redis.js');
    await redis.set(POLOS_KEY, JSON.stringify(estado), 'EX', POLOS_TTL);
  } catch (err) { console.warn('[Polos] Falha ao salvar progresso:', err.message); }
}

processosRouter.get('/completar-polos/progresso', apenasMaster, async (req, res) => {
  res.json({ ok: true, progresso: await lerPolosProgress() });
});

// Força destravar o flag se travado (job pendurado por crash do puppeteer, etc)
processosRouter.post('/completar-polos/reset', apenasMaster, async (req, res) => {
  try {
    const { redis } = await import('../cache/redis.js');
    await redis.del('polos:progress');
    res.json({ ok: true, mensagem: 'Flag de polos resetado.' });
  } catch (err) {
    erroInterno(res, err);
  }
});

// Completa polo_ativo/passivo via DataJud (sem browser, sem Puppeteer)
processosRouter.post('/completar-polos', apenasMaster, async (req, res) => {
  const force = req.body?.force === true || req.query?.force === 'true';
  const atual = await lerPolosProgress();
  if (atual.rodando && !force) {
    return res.json({ ok: false, mensagem: 'Já em andamento. Use force=true para destravar.', progresso: atual });
  }

  const estadoInicial = {
    rodando: true, etapa: 'datajud', total: 0, ok: 0, erros: 0, sem_dados: 0,
    iniciado_em: new Date(), finalizado_em: null,
  };
  await salvarPolosProgress(estadoInicial);
  res.json({ ok: true, mensagem: 'Completar polos via DataJud iniciado.' });

  setImmediate(async () => {
    let snapshot = estadoInicial;
    try {
      const { preencherPolosDataJud } = await import('../services/tribunal/sync.js');
      const resultado = await preencherPolosDataJud(async (prog) => {
        snapshot = { ...snapshot, ...prog, etapa: 'datajud' };
        await salvarPolosProgress(snapshot);
      });
      snapshot = { ...snapshot, ...resultado };
      console.log(`[Polos] DataJud: ${resultado.ok} OK, ${resultado.sem_dados} sem dados`);
    } catch (e) {
      console.error('[Polos] Erro:', e.message);
    } finally {
      await salvarPolosProgress({ ...snapshot, rodando: false, etapa: 'concluido', finalizado_em: new Date() });
    }
  });
});

// Estado de classificação em lote — também persistido em Redis
const CLASSIF_KEY = 'classif:progress';
const CLASSIF_TTL = 24 * 3600;

async function lerClassifProgress() {
  try {
    const { redis } = await import('../cache/redis.js');
    const raw = await redis.get(CLASSIF_KEY);
    if (!raw) return { rodando: false, total: 0, ok: 0, erros: 0, pulados: 0, iniciado_em: null, finalizado_em: null, ultimo_erro: null };
    return JSON.parse(raw);
  } catch {
    return { rodando: false, total: 0, ok: 0, erros: 0, pulados: 0, iniciado_em: null, finalizado_em: null, ultimo_erro: null };
  }
}
async function salvarClassifProgress(estado) {
  try {
    const { redis } = await import('../cache/redis.js');
    await redis.set(CLASSIF_KEY, JSON.stringify(estado), 'EX', CLASSIF_TTL);
  } catch (err) { console.warn('[Classif] Falha ao salvar progresso:', err.message); }
}

// GET /api/processos/classificar-lote/progresso
processosRouter.get('/classificar-lote/progresso', apenasMaster, async (req, res) => {
  res.json({ ok: true, progresso: await lerClassifProgress() });
});

// POST /api/processos/classificar-lote — classifica em paralelo com rastreamento de progresso
processosRouter.post('/classificar-lote', apenasMaster, async (req, res) => {
  const atual = await lerClassifProgress();
  if (atual.rodando) {
    return res.json({ ok: false, mensagem: 'Classificação já em andamento.', progresso: atual });
  }

  const estadoInicial = { rodando: true, total: 0, ok: 0, erros: 0, pulados: 0, iniciado_em: new Date(), finalizado_em: null, ultimo_erro: null };
  await salvarClassifProgress(estadoInicial);

  const forcar       = req.body?.forcar === true;
  const concorrencia = Math.min(Number(req.body?.concorrencia) || 5, 10);

  res.json({ ok: true, mensagem: 'Classificação em lote iniciada.', forcar, concorrencia });

  setImmediate(async () => {
    let snapshot = estadoInicial;
    let inflightWrite = Promise.resolve();
    function persistir() {
      inflightWrite = inflightWrite.then(() => salvarClassifProgress(snapshot)).catch(() => {});
    }

    try {
      const loteParams = [];
      const filtroM    = '';
      const filtroPend = forcar ? '' : `AND (p.classificado_em IS NULL OR p.requer_revisao = true)`;

      const processos = await db.query(
        `SELECT p.id, p.numero, p.tribunal, p.situacao_atual, p.etapa_atual, pr.nome AS produto_nome
         FROM processos p
         LEFT JOIN produtos pr ON pr.id = p.produto_id
         WHERE p.status IN ('ativo','suspenso') ${filtroM} ${filtroPend}
         ORDER BY p.classificado_em ASC NULLS FIRST
         LIMIT 500`,
        loteParams
      );

      snapshot = { ...snapshot, total: processos.length };
      persistir();
      const { ai } = await import('../services/ai/index.js');

      for (let i = 0; i < processos.length; i += concorrencia) {
        const chunk = processos.slice(i, i + concorrencia);

        await Promise.allSettled(chunk.map(async (proc) => {
          try {
            const movs = await db.query(
              `SELECT texto, data_movimentacao FROM movimentacoes WHERE processo_id = $1 ORDER BY data_movimentacao DESC LIMIT 15`,
              [proc.id]
            );

            const resultado = await ai.classificar({
              numero: proc.numero, tribunal: proc.tribunal,
              produto: proc.produto_nome, movimentacoes: movs,
              situacao_atual: proc.situacao_atual,
            });

            if (!resultado) throw new Error('A IA não devolveu uma classificação utilizável.');
            const requisicao = await requisicaoPreservandoManual(proc.id, resultado);

            const mudou = resultado.situacao_atual && resultado.situacao_atual !== proc.situacao_atual;

            await db.execute(
              `UPDATE processos SET
                 situacao_atual = COALESCE($1, situacao_atual),
                 etapa_atual = COALESCE($2, etapa_atual),
                 localizacao_processual = COALESCE($3, localizacao_processual),
                 tipo_requisicao = COALESCE($4, tipo_requisicao),
                 status_rpv = COALESCE($5, status_rpv),
                 status_precatorio = COALESCE($6, status_precatorio),
                 status_alvara = COALESCE($7, status_alvara),
                 requer_revisao = $8,
                 classificado_por = 'claude',
                 classificado_em = NOW(),
                 data_inicio_situacao = CASE WHEN $9 THEN NOW()::date ELSE data_inicio_situacao END,
                 atualizado_em = NOW()
               WHERE id = $10`,
              [
                resultado.situacao_atual, resultado.etapa_atual, resultado.localizacao_processual,
                requisicao.tipo_requisicao, requisicao.status_rpv, requisicao.status_precatorio,
                requisicao.status_alvara, resultado.confianca === 'BAIXA', mudou, proc.id,
              ]
            );

            if (mudou) {
              await db.execute(
                `INSERT INTO historico_situacao (processo_id, situacao_anterior, situacao_nova, etapa_anterior, etapa_nova, usuario_id, fonte)
                 VALUES ($1,$2,$3,$4,$5,'claude','claude')`,
                [proc.id, proc.situacao_atual, resultado.situacao_atual, proc.etapa_atual, resultado.etapa_atual]
              ).catch(err => console.warn(`[Lote] historico_situacao falhou ${proc.numero}:`, err.message));
            }

            snapshot.ok++;
          } catch (e) {
            console.error(`[Lote] Erro em ${proc.numero}:`, e.message);
            snapshot.erros++;
            snapshot.ultimo_erro = `${proc.numero}: ${e.message}`;
          }
        }));

        persistir();
        if (i + concorrencia < processos.length) {
          await new Promise(r => setTimeout(r, 100));
        }
      }

      console.log(`[Lote] Concluído: ${snapshot.ok} ok, ${snapshot.erros} erros de ${processos.length} processos`);
    } catch (e) {
      console.error('[Lote] Erro geral:', e.message);
      snapshot.ultimo_erro = e.message;
    } finally {
      snapshot = { ...snapshot, rodando: false, finalizado_em: new Date() };
      await inflightWrite.catch(() => {});
      await salvarClassifProgress(snapshot);
    }
  });
});

// DELETE /api/processos/:id — apenas Master
processosRouter.delete('/:id', apenasMaster, async (req, res) => {
  const antes = await db.queryOne('SELECT * FROM processos WHERE id = $1', [req.params.id]);
  if (!antes || !usuarioVeVisibilidade(req.user, antes.visibilidade)) return processoNaoEncontrado(res);

  const pid = req.params.id;
  try {
    await db.execute('DELETE FROM movimentacoes WHERE processo_id = $1', [pid]).catch(e => console.error('[DEL] movimentacoes:', e.message));
    await db.execute('DELETE FROM agenda WHERE processo_id = $1', [pid]).catch(e => console.error('[DEL] agenda:', e.message));
    await db.execute('DELETE FROM prazos WHERE processo_id = $1', [pid]).catch(e => console.error('[DEL] prazos:', e.message));
    await db.execute('DELETE FROM pecas WHERE processo_id = $1', [pid]).catch(e => console.error('[DEL] pecas:', e.message));
    await db.execute('DELETE FROM honorarios WHERE processo_id = $1', [pid]).catch(e => console.error('[DEL] honorarios:', e.message));
    await db.execute('DELETE FROM notas WHERE processo_id = $1', [pid]).catch(e => console.error('[DEL] notas:', e.message));
    await db.execute('DELETE FROM audiencias WHERE processo_id = $1', [pid]).catch(e => console.error('[DEL] audiencias:', e.message));
    await db.execute('DELETE FROM documentos WHERE processo_id = $1', [pid]).catch(e => console.error('[DEL] documentos:', e.message));
    await db.execute('UPDATE tarefas SET processo_id = NULL WHERE processo_id = $1', [pid]).catch(e => console.error('[DEL] tarefas:', e.message));
    await db.execute('DELETE FROM processos WHERE id = $1', [pid]);
  } catch(e) {
    return erroInterno(res, e);
  }

  await registrarAuditoria({
    usuarioId: req.user.id, acao: 'excluir', entidade: 'processo',
    entidadeId: req.params.id, valorAntes: antes, ip: req._ip,
  });

  res.json({ ok: true });
});
