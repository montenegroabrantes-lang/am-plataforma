import { Router } from 'express';
import { db } from '../db/index.js';
import { apenasMaster } from '../middleware/auth.js';
import { uuidValido } from '../utils/validacao.js';
import { registrarAuditoria } from '../middleware/auditoria.js';
import { registrarErroInterno, mensagemErroInterno } from '../middleware/erros.js';
import {
  AVISO_ESTIMATIVA, AVISO_HOMONIMO, padraoBusca, chaveNome, estimar, enteParaResposta,
  vinculoParaResposta, melhorContato, validarLinhaCarga,
} from '../services/campanha.js';

// Base da campanha dos Temas 551 e 916 (04/12/2026). Montado em /api/acervo/campanha (e, pela chave
// do acervo, em /api/integracoes/v1/acervo/campanha). Leitura para a equipe; valores da estimativa e
// remuneração só para Masters; carga e edição de entes só para Masters.
export const campanhaRouter = Router();

const ehMaster = req => req.user?.perfil === 'master';
function erro(res, err) {
  if (err.status) return res.status(err.status).json({ ok: false, erro: 'validacao', mensagem: err.message });
  res.status(500).json({ ok: false, erro: 'interno', mensagem: mensagemErroInterno(registrarErroInterno(err, res.req)) });
}
const CARGA_ID = /^[a-zA-Z0-9_-]{6,60}$/;
const CODIGO_ENTE = /^[A-Z]{2}-[A-Z-]{2,40}$/;
const MAX_LINHAS = 1000;

let cacheResumo = null; // { em, dados }
const invalidarResumo = () => { cacheResumo = null; };

async function entesPorCodigo() {
  const rows = await db.query('SELECT * FROM campanha_entes ORDER BY uf, codigo');
  return new Map(rows.map(e => [e.codigo, e]));
}

// ── Busca por nome ───────────────────────────────────────────────────────────
campanhaRouter.get('/pessoas', async (req, res) => { try {
  const padrao = padraoBusca(req.query.nome);
  if (!padrao || chaveNome(req.query.nome).length < 3) {
    const e = new Error('Informe o nome (completo, ou primeiro e último nome).'); e.status = 422; throw e;
  }
  const limite = Math.max(1, Math.min(50, Number.parseInt(req.query.limite, 10) || 20));
  const pessoas = await db.query(
    `SELECT p.id, p.nome, p.chave FROM campanha_pessoas p WHERE p.chave LIKE $1
     ORDER BY (p.chave = $2) DESC, p.chave LIMIT $3`,
    [padrao, chaveNome(req.query.nome), limite + 1],
  );
  const mais = pessoas.length > limite;
  const lista = pessoas.slice(0, limite);
  const vinculos = lista.length
    ? await db.query('SELECT * FROM campanha_vinculos WHERE pessoa_id = ANY($1::uuid[])', [lista.map(p => p.id)])
    : [];
  const entes = await entesPorCodigo();
  const master = ehMaster(req);
  const resultados = lista.map(p => {
    const vs = vinculos.filter(v => v.pessoa_id === p.id);
    const ufs = new Set(vs.map(v => entes.get(v.ente_codigo)?.uf));
    const codigos = [...new Set(vs.map(v => v.ente_codigo))];
    const r = {
      id: p.id, nome: p.nome, vinculos: vs.length, entes: codigos.map(c => entes.get(c)?.nome || c),
      possivel_homonimo: codigos.length > 1 || ufs.size > 1,
      contato: melhorContato(vs.map(v => v.contato)),
      situacao: vs.some(v => v.situacao === 'ativo') ? 'ativo' : (vs.some(v => v.situacao === 'desligado') ? 'desligado' : null),
    };
    if (master) {
      const ests = vs.map(v => estimar(v, entes.get(v.ente_codigo))).filter(e => e.valor !== null);
      const melhor = ests.sort((a, b) => b.valor - a.valor)[0];
      r.estimativa = melhor ? { faixa_min: melhor.faixa_min, faixa_max: melhor.faixa_max, rpv: melhor.rpv } : null;
    }
    return r;
  });
  res.json({ ok: true, total: resultados.length, mais_resultados: mais, resultados,
    aviso: 'Busca por nome: confira o vínculo antes de falar com a pessoa. ' + AVISO_ESTIMATIVA });
} catch (e) { erro(res, e); } });

// ── Ficha da pessoa ──────────────────────────────────────────────────────────
campanhaRouter.get('/pessoas/:id', async (req, res) => { try {
  if (!uuidValido(req.params.id)) return res.status(400).json({ ok: false, erro: 'ID inválido.' });
  const p = await db.queryOne('SELECT id, nome, chave FROM campanha_pessoas WHERE id = $1', [req.params.id]);
  if (!p) return res.status(404).json({ ok: false, erro: 'Pessoa não encontrada na base da campanha.' });
  const vs = await db.query('SELECT * FROM campanha_vinculos WHERE pessoa_id = $1 ORDER BY situacao NULLS LAST, ultimo_visto DESC NULLS LAST', [p.id]);
  const entes = await entesPorCodigo();
  const master = ehMaster(req);
  const vinculos = vs.map(v => vinculoParaResposta(v, entes.get(v.ente_codigo), { master }));
  const ufs = new Set(vs.map(v => entes.get(v.ente_codigo)?.uf));
  const homonimo = new Set(vs.map(v => v.ente_codigo)).size > 1 || ufs.size > 1;
  res.json({
    ok: true,
    pessoa: { id: p.id, nome: p.nome, contato: melhorContato(vs.map(v => v.contato)), possivel_homonimo: homonimo },
    vinculos,
    avisos: [AVISO_ESTIMATIVA, ...(homonimo ? [AVISO_HOMONIMO] : []),
      'Telefone, e-mail e CPF não ficam no AM: estão nos arquivos RETORNO da Assertiva no Drive (pasta CAMPANHAS).'],
  });
} catch (e) { erro(res, e); } });

// ── Entes: lei local e teto de RPV ───────────────────────────────────────────
campanhaRouter.get('/entes', async (_req, res) => { try {
  const entes = [...(await entesPorCodigo()).values()];
  const contagem = await db.query('SELECT ente_codigo, COUNT(*)::int AS n FROM campanha_vinculos GROUP BY ente_codigo');
  const n = new Map(contagem.map(c => [c.ente_codigo, c.n]));
  res.json({ ok: true, entes: entes.map(e => ({ ...enteParaResposta(e), vinculos: n.get(e.codigo) || 0, atualizado_em: e.atualizado_em })) });
} catch (e) { erro(res, e); } });

campanhaRouter.patch('/entes/:codigo', apenasMaster, async (req, res) => { try {
  if (!CODIGO_ENTE.test(req.params.codigo)) return res.status(400).json({ ok: false, erro: 'Código de ente inválido.' });
  const antes = await db.queryOne('SELECT * FROM campanha_entes WHERE codigo = $1', [req.params.codigo]);
  if (!antes) return res.status(404).json({ ok: false, erro: 'Ente não encontrado.' });
  const b = req.body || {};
  const campos = {};
  const texto = (c, max = 500) => { if (b[c] !== undefined) campos[c] = b[c] === null || b[c] === '' ? null : String(b[c]).slice(0, max); };
  const valor = (c) => {
    if (b[c] === undefined) return;
    if (b[c] === null || b[c] === '') { campos[c] = null; return; }
    const v = Number(b[c]);
    if (!Number.isFinite(v) || v <= 0 || v > 10_000_000) { const e = new Error(`${c} inválido.`); e.status = 422; throw e; }
    campos[c] = v;
  };
  const booleano = (c) => { if (b[c] !== undefined) campos[c] = b[c] === true; };
  ['lei', 'artigo_prazo', 'lei_obs', 'teto_base'].forEach(c => texto(c));
  valor('teto_rpv'); valor('remuneracao_referencia');
  if (b.prazo_meses !== undefined) {
    const v = b.prazo_meses === null || b.prazo_meses === '' ? null : Number(b.prazo_meses);
    if (v !== null && (!Number.isInteger(v) || v < 1 || v > 240)) { const e = new Error('prazo_meses inválido.'); e.status = 422; throw e; }
    campos.prazo_meses = v;
  }
  booleano('lei_conferida'); booleano('teto_conferido');
  const tetoFinal = campos.teto_rpv !== undefined ? campos.teto_rpv : antes.teto_rpv;
  const conferidoFinal = campos.teto_conferido !== undefined ? campos.teto_conferido : antes.teto_conferido;
  if (conferidoFinal && (tetoFinal === null || tetoFinal === undefined)) {
    const e = new Error('Teto conferido precisa do valor do teto (teto_rpv).'); e.status = 422; throw e;
  }
  const nomes = Object.keys(campos);
  if (!nomes.length) return res.status(422).json({ ok: false, erro: 'validacao', mensagem: 'Nada para alterar.' });
  const sets = nomes.map((c, i) => `${c} = $${i + 2}`).join(', ');
  const ente = await db.queryOne(
    `UPDATE campanha_entes SET ${sets}, atualizado_em = NOW(), atualizado_por = $${nomes.length + 2} WHERE codigo = $1 RETURNING *`,
    [req.params.codigo, ...nomes.map(c => campos[c]), req.user.id],
  );
  invalidarResumo();
  await registrarAuditoria({ usuarioId: req.user.id, acao: 'atualizar', entidade: 'campanha_ente', entidadeId: null,
    valorAntes: { codigo: antes.codigo, ...Object.fromEntries(nomes.map(c => [c, antes[c]])) },
    valorDepois: { codigo: ente.codigo, ...campos, ...(req.user.via_chave ? { via_chave: req.user.via_chave } : {}) }, ip: req._ip });
  res.json({ ok: true, ente: enteParaResposta(ente) });
} catch (e) { erro(res, e); } });

// ── Resumo ───────────────────────────────────────────────────────────────────
campanhaRouter.get('/resumo', async (req, res) => { try {
  const master = ehMaster(req);
  if (!cacheResumo || Date.now() - cacheResumo.em > 10 * 60_000) {
    const entes = await entesPorCodigo();
    const [pessoas] = await db.query('SELECT COUNT(*)::int AS n FROM campanha_pessoas');
    const vinculos = await db.query(`SELECT ente_codigo, lista, contato, situacao, inicio, inicio_e_primeiro_visto, saida, ultimo_visto,
      meses_vinculo, meses_minimo, remuneracao, remuneracao_fonte FROM campanha_vinculos`);
    const porEnte = {}; const porLista = {}; const porContato = {}; const rpv = {};
    for (const v of vinculos) {
      const e = entes.get(v.ente_codigo);
      const pe = porEnte[v.ente_codigo] ||= { ente: e?.nome || v.ente_codigo, vinculos: 0, teto: e?.teto_conferido ? 'conferido' : 'não conferido', valor_estimado: 0, por_rpv: {} };
      pe.vinculos += 1;
      porLista[v.lista || 'sem lista'] = (porLista[v.lista || 'sem lista'] || 0) + 1;
      porContato[v.contato] = (porContato[v.contato] || 0) + 1;
      const est = estimar(v, e);
      const chaveRpv = est.rpv.replace(/ \(com o salário mínimo.*\)$/, ' (com o salário mínimo)');
      rpv[chaveRpv] = (rpv[chaveRpv] || 0) + 1;
      pe.por_rpv[chaveRpv] = (pe.por_rpv[chaveRpv] || 0) + 1;
      if (est.valor) pe.valor_estimado += est.valor;
    }
    for (const pe of Object.values(porEnte)) pe.valor_estimado = Math.round(pe.valor_estimado);
    cacheResumo = { em: Date.now(), dados: { pessoas: pessoas?.n || 0, vinculos: vinculos.length, por_ente: porEnte, por_lista: porLista, por_contato: porContato, por_rpv: rpv } };
  }
  const d = structuredClone(cacheResumo.dados);
  if (!master) {
    delete d.por_rpv;
    for (const pe of Object.values(d.por_ente)) { delete pe.valor_estimado; delete pe.por_rpv; }
  }
  res.json({ ok: true, ...d, aviso: AVISO_ESTIMATIVA });
} catch (e) { erro(res, e); } });

// ── Carga (script do Drive, BASE CONSOLIDADA - SISTEMA AM/_consolidar.py) ─────
// Lotes de até 1.000 vínculos com o mesmo carga_id; depois POST /carga/concluir apaga o que não
// veio nesta carga. Refazer a carga não duplica: a chave é pessoa (nome normalizado) + ente + cargo.
campanhaRouter.post('/carga', apenasMaster, async (req, res) => { try {
  const { carga_id: cargaId, linhas } = req.body || {};
  if (!CARGA_ID.test(String(cargaId || ''))) return res.status(422).json({ ok: false, erro: 'validacao', mensagem: 'carga_id inválido.' });
  if (!Array.isArray(linhas) || !linhas.length || linhas.length > MAX_LINHAS) {
    return res.status(422).json({ ok: false, erro: 'validacao', mensagem: `Envie de 1 a ${MAX_LINHAS} linhas.` });
  }
  const entes = await entesPorCodigo();
  const validos = new Set(entes.keys());
  const limpas = [];
  const vistas = new Set();
  for (const [i, l] of linhas.entries()) {
    let x;
    try { x = validarLinhaCarga(l, validos); } catch (e) { e.message = `Linha ${i + 1}: ${e.message}`; throw e; }
    const k = `${x.chave}|${x.ente}|${x.cargo_chave}`;
    if (vistas.has(k)) continue;
    vistas.add(k);
    limpas.push(x);
  }
  const resultado = await db.transaction(async tx => {
    const pessoasLote = [...new Map(limpas.map(x => [x.chave, x.nome])).entries()];
    const ids = await tx.query(
      `INSERT INTO campanha_pessoas (chave, nome) SELECT * FROM unnest($1::text[], $2::text[])
       ON CONFLICT (chave) DO UPDATE SET nome = EXCLUDED.nome RETURNING id, chave`,
      [pessoasLote.map(p => p[0]), pessoasLote.map(p => p[1])],
    );
    const idPorChave = new Map(ids.map(r => [r.chave, r.id]));
    const registros = limpas.map(x => ({ ...x, pessoa_id: idPorChave.get(x.chave), carga_id: cargaId }));
    const gravados = await tx.query(
      `INSERT INTO campanha_vinculos (pessoa_id, ente_codigo, cargo_chave, municipio, categoria, cargo, orgao, situacao, inicio,
         inicio_e_primeiro_visto, saida, ultimo_visto, meses_vinculo, meses_minimo, faixa_lista, prioridade, lista, lote, enviado,
         contato, remuneracao, remuneracao_fonte, periodo_fonte, observacao, fonte, carga_id)
       SELECT pessoa_id, ente, cargo_chave, municipio, categoria, cargo, orgao, situacao, inicio, inicio_e_primeiro_visto, saida,
         ultimo_visto, meses_vinculo, meses_minimo, faixa_lista, prioridade, lista, lote, enviado, contato, remuneracao,
         remuneracao_fonte, periodo_fonte, observacao, fonte, carga_id
       FROM jsonb_to_recordset($1::jsonb) AS x(pessoa_id uuid, ente text, cargo_chave text, municipio text, categoria text, cargo text,
         orgao text, situacao text, inicio date, inicio_e_primeiro_visto boolean, saida date, ultimo_visto date, meses_vinculo int,
         meses_minimo int, faixa_lista text, prioridade text, lista text, lote text, enviado boolean, contato text, remuneracao numeric,
         remuneracao_fonte text, periodo_fonte text, observacao text, fonte text, carga_id text)
       ON CONFLICT (pessoa_id, ente_codigo, cargo_chave) DO UPDATE SET
         municipio = EXCLUDED.municipio, categoria = EXCLUDED.categoria, cargo = EXCLUDED.cargo, orgao = EXCLUDED.orgao,
         situacao = EXCLUDED.situacao, inicio = EXCLUDED.inicio, inicio_e_primeiro_visto = EXCLUDED.inicio_e_primeiro_visto,
         saida = EXCLUDED.saida, ultimo_visto = EXCLUDED.ultimo_visto, meses_vinculo = EXCLUDED.meses_vinculo,
         meses_minimo = EXCLUDED.meses_minimo, faixa_lista = EXCLUDED.faixa_lista, prioridade = EXCLUDED.prioridade,
         lista = EXCLUDED.lista, lote = EXCLUDED.lote, enviado = EXCLUDED.enviado, contato = EXCLUDED.contato,
         remuneracao = EXCLUDED.remuneracao, remuneracao_fonte = EXCLUDED.remuneracao_fonte, periodo_fonte = EXCLUDED.periodo_fonte,
         observacao = EXCLUDED.observacao, fonte = EXCLUDED.fonte, carga_id = EXCLUDED.carga_id, atualizado_em = NOW()
       RETURNING (xmax = 0) AS novo`,
      [JSON.stringify(registros)],
    );
    return { pessoas: ids.length, vinculos: gravados.length, novos: gravados.filter(g => g.novo).length };
  });
  invalidarResumo();
  res.json({ ok: true, carga_id: cargaId, recebidas: linhas.length, ignoradas_repetidas: linhas.length - limpas.length, ...resultado });
} catch (e) { erro(res, e); } });

campanhaRouter.post('/carga/concluir', apenasMaster, async (req, res) => { try {
  const { carga_id: cargaId, total_esperado: esperado } = req.body || {};
  if (!CARGA_ID.test(String(cargaId || ''))) return res.status(422).json({ ok: false, erro: 'validacao', mensagem: 'carga_id inválido.' });
  const desta = await db.queryOne('SELECT COUNT(*)::int AS n FROM campanha_vinculos WHERE carga_id = $1', [cargaId]);
  if (!Number.isInteger(esperado) || desta.n !== esperado) {
    return res.status(409).json({ ok: false, erro: 'carga_incompleta',
      mensagem: `Esta carga tem ${desta.n} vínculos no AM e o script esperava ${esperado}. Nada foi apagado.` });
  }
  const r = await db.transaction(async tx => {
    const apagados = await tx.query('DELETE FROM campanha_vinculos WHERE carga_id <> $1 RETURNING id', [cargaId]);
    const orfas = await tx.query('DELETE FROM campanha_pessoas p WHERE NOT EXISTS (SELECT 1 FROM campanha_vinculos v WHERE v.pessoa_id = p.id) RETURNING id');
    return { vinculos_removidos: apagados.length, pessoas_removidas: orfas.length };
  });
  const [tot] = await db.query('SELECT (SELECT COUNT(*) FROM campanha_pessoas)::int AS pessoas, (SELECT COUNT(*) FROM campanha_vinculos)::int AS vinculos');
  invalidarResumo();
  await registrarAuditoria({ usuarioId: req.user.id, acao: 'carga', entidade: 'campanha', entidadeId: null,
    valorDepois: { carga_id: cargaId, ...tot, ...r, ...(req.user.via_chave ? { via_chave: req.user.via_chave } : {}) }, ip: req._ip });
  res.json({ ok: true, carga_id: cargaId, ...tot, ...r });
} catch (e) { erro(res, e); } });

