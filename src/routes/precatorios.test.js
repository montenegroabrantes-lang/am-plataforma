import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import 'express-async-errors';
import jwt from 'jsonwebtoken';

process.env.JWT_SECRET = 'segredo-de-teste';

const { db } = await import('../db/index.js');
for (const metodo of ['query', 'queryOne', 'execute']) {
  db[metodo] = async () => { throw new Error('banco real proibido nos testes'); };
}
const { autenticar } = await import('../middleware/auth.js');
const { definirCarregador, carregadorEcoDoToken } = await import('../middleware/sessao.js');
definirCarregador(carregadorEcoDoToken);
const { criarPrecatoriosRouter } = await import('./precatorios.js');

const PREC = '99999999-9999-4999-8999-999999999999';
const PROC = '33333333-3333-4333-8333-333333333333';
const CLI = '11111111-1111-4111-8111-111111111111';
const NUM = '0826410-63.2026.8.15.0000';
const ORIGEM = '0809017-10.2024.8.15.2001';

let linhas, existente, processo, duplicado, cessoesFalsas, consultasCessao = [], fichaCessao, cessaoDireta, fichaInstrumento;
const execucoes = [], auditoria = [], inserts = [];
const banco = {
  async execute(sql, params) { execucoes.push({ sql: sql.replace(/\s+/g, ' ').trim(), params }); },
  async query(sql, params) {
    if (sql.includes('INSERT INTO precatorios')) { inserts.push(params); return [{ id: PREC }]; }
    if (sql.includes('FROM precatorio_eventos')) return [{ campo: 'etapa', de: 'autuado', para: 'incluido_orcamento' }];
    if (sql.includes('WHERE a.precatorio_id = $1')) return [{ data: '2026-06-11', texto: 'JUNTADA DE PETIÇÃO DE PETIÇÃO' }];
    if (sql.includes('FROM precatorios pr')) return linhas;
    if (sql.includes('INSERT INTO cessoes_credito')) { inserts.push({ sql: sql.replace(/\s+/g, ' '), params }); return [{ id: 'nova', precatorio_id: params[0], cessionario_nome: params[2], percentual_cedido: params[6], honorarios_percentual: params[7], habilitacao: params[10] }]; }
    if (sql.includes('UPDATE cessoes_credito')) { inserts.push({ sql: sql.replace(/\s+/g, ' '), params }); return [{ ...cessaoDireta, habilitacao: params[0] }]; }
    if (sql.includes('FROM cessoes_credito')) { consultasCessao.push(params); return cessoesFalsas; }
    throw new Error(`inesperado: ${sql.slice(0, 60)}`);
  },
  async queryOne(sql) {
    if (sql.includes('SELECT id, processo_origem_id, valor_requisitado FROM precatorios')) return fichaCessao;
    if (sql.includes('FROM precatorios pr LEFT JOIN processos p ON p.id = pr.processo_origem_id WHERE pr.id')) return fichaInstrumento;
    if (sql.includes('FROM clientes WHERE id')) { consultasCessao.push(['cliente']); return { nome: 'MARIA EXEMPLO', cpf: '111.111.111-11', cargo: 'Professora', drive_pasta_url: null }; }
    if (sql.includes('FROM cessoes_credito WHERE id')) return cessaoDireta;
    if (sql.includes('FROM segundo_grau_varreduras')) return { executada_em: '2026-11-27T12:00:00Z', precatorios_lidos: 16, precatorios_sem_acesso: 26, recursos_lidos: 40, andamentos_novos: 9 };
    if (sql.includes('FROM processos WHERE numero')) return processo;
    if (sql.includes('SELECT id FROM precatorios WHERE numero')) return duplicado ? { id: 'outro' } : null;
    if (sql.includes('SELECT * FROM precatorios WHERE id')) return existente;
    throw new Error(`inesperado: ${sql.slice(0, 60)}`);
  },
};

const app = express();
app.use(express.json());
app.use('/api/precatorios', autenticar, criarPrecatoriosRouter({ banco, auditar: async r => { auditoria.push(r); }, anoAtual: () => 2026 }));
app.use((err, _req, res, _next) => res.status(500).json({ ok: false, erro: err.message }));
const servidor = app.listen(0);
const base = `http://127.0.0.1:${servidor.address().port}`;
after(() => servidor.close());

const assinar = p => jwt.sign(p, process.env.JWT_SECRET, { expiresIn: '1h' });
const TOKENS = {
  master: assinar({ id: 'm1', perfil: 'master', email: 'master@exemplo.com' }),
  master01: assinar({ id: 'm0', perfil: 'master', email: 'm01@exemplo.com', pode_marcar_restrito: true }),
  junior: assinar({ id: 'j1', perfil: 'junior', email: 'junior@exemplo.com' }),
};
const chamar = async (metodo, caminho, corpo, token = TOKENS.master) => {
  const r = await fetch(`${base}/api/precatorios${caminho}`, {
    method: metodo, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: corpo ? JSON.stringify(corpo) : undefined,
  });
  return { status: r.status, corpo: await r.json() };
};

const linha = extra => ({ id: PREC, numero: NUM, credor_nome: 'MARIA EXEMPLO', devedor: 'Mun. João Pessoa', cliente_id: CLI,
  processo_origem_id: PROC, numero_origem: ORIGEM, origem_numero: ORIGEM, origem_visibilidade: 'normal', regime_especial: false,
  exercicio: 2027, etapa: 'incluido_orcamento', valor_requisitado: '1000.00', habilitacao_ramon: 'habilitado', habilitacao_luciano: 'pendente', ...extra });

beforeEach(() => {
  execucoes.length = 0; auditoria.length = 0; inserts.length = 0;
  linhas = [linha(), linha({ id: 'b', exercicio: null, etapa: 'autuado', valor_requisitado: null })];
  existente = linha(); processo = { id: PROC, cliente_id: CLI, visibilidade: 'normal' }; duplicado = false;
  cessoesFalsas = []; consultasCessao.length = 0;
});

test('acesso: só Master', async () => {
  assert.equal((await chamar('GET', '', null, TOKENS.junior)).status, 403);
  assert.equal((await chamar('POST', '', { numero: NUM }, TOKENS.junior)).status, 403);
  assert.equal((await chamar('GET', '')).status, 200);
});

test('lista: grupo, pendências e resumo por exercício', async () => {
  const { corpo } = await chamar('GET', '');
  assert.equal(corpo.precatorios[0].grupo.chave, '2027');
  assert.deepEqual(corpo.precatorios[0].pendencias.map(p => p.tipo), ['habilitacao']);
  assert.deepEqual(corpo.precatorios[1].pendencias.map(p => p.tipo), ['habilitacao', 'sem_decisao']);
  assert.deepEqual(corpo.resumo.map(g => [g.chave, g.total, g.valor]), [['2027', 1, 1000], ['sem_decisao', 1, 0]]);
  assert.equal(corpo.precatorios[0].origem_visibilidade, undefined);
});

test('lista: origem restrita some para o Master comum, sem virar pendência de origem', async () => {
  linhas = [linha({ origem_visibilidade: 'restrito' })];
  const comum = (await chamar('GET', '')).corpo.precatorios[0];
  assert.equal(comum.processo_origem_id, null);
  assert.equal(comum.origem_numero, null);
  assert.equal(comum.numero_origem, null);
  assert.deepEqual(comum.pendencias.map(p => p.tipo), ['habilitacao']);
  assert.equal((await chamar('GET', '', null, TOKENS.master01)).corpo.precatorios[0].origem_numero, ORIGEM);
});

test('ficha: devolve o histórico; id inválido e inexistente', async () => {
  assert.equal((await chamar('GET', '/x')).status, 400);
  const r = await chamar('GET', `/${PREC}`);
  assert.equal(r.corpo.eventos.length, 1);
  linhas = [];
  assert.equal((await chamar('GET', `/${PREC}`)).status, 404);
});

test('cadastrar: valida, recusa número repetido, vincula a origem e audita', async () => {
  assert.equal((await chamar('POST', '', { numero: '123', credor_nome: 'A', devedor: 'B' })).status, 400);
  assert.equal((await chamar('POST', '', { numero: NUM, devedor: 'B' })).status, 400);
  assert.equal((await chamar('POST', '', { numero: NUM, credor_nome: 'A', devedor: 'B', etapa: 'zzz' })).status, 400);
  assert.equal((await chamar('POST', '', { numero: NUM, credor_nome: 'A', devedor: 'B', valor_requisitado: 'abc' })).status, 400);
  const r = await chamar('POST', '', { numero: NUM, credor_nome: 'Maria', devedor: 'EMLUR', numero_origem: ORIGEM, exercicio: 2027, valor_requisitado: '184.300,00', habilitacao_ramon: 'habilitado' });
  assert.equal(r.status, 201);
  assert.equal(r.corpo.origem_vinculada, true);
  assert.deepEqual(inserts[0].slice(0, 10), [NUM, 'Maria', 'EMLUR', CLI, PROC, ORIGEM, false, 2027, 'autuado', 184300]);
  assert.deepEqual(inserts[0].slice(12, 14), ['habilitado', 'pendente']);
  assert.equal(auditoria[0].entidade, 'precatorio');
  duplicado = true;
  assert.equal((await chamar('POST', '', { numero: NUM, credor_nome: 'A', devedor: 'B' })).status, 409);
});

test('cadastrar: origem inexistente ou restrita não vincula, mas guarda o número digitado', async () => {
  processo = { id: PROC, cliente_id: CLI, visibilidade: 'restrito' };
  const r = await chamar('POST', '', { numero: NUM, credor_nome: 'Maria', devedor: 'EMLUR', numero_origem: ORIGEM });
  assert.equal(r.corpo.origem_vinculada, false);
  assert.deepEqual(inserts[0].slice(3, 6), [null, null, ORIGEM]);
});

test('editar: grava só o que veio, registra evento de etapa e habilitação e audita', async () => {
  const r = await chamar('PATCH', `/${PREC}`, { etapa: 'aguardando_pagamento', habilitacao_luciano: 'protocolada', observacao: 'ok', exercicio: 2027 });
  assert.equal(r.status, 200);
  assert.match(execucoes[0].sql, /^UPDATE precatorios SET exercicio = \$2, etapa = \$3, habilitacao_luciano = \$4, observacao = \$5, atualizado_em = NOW\(\) WHERE id = \$1$/);
  const eventos = execucoes.filter(e => e.sql.startsWith('INSERT INTO precatorio_eventos')).map(e => e.params.slice(1, 4));
  assert.deepEqual(eventos, [['etapa', 'incluido_orcamento', 'aguardando_pagamento'], ['habilitacao_luciano', 'pendente', 'protocolada']]);
  assert.deepEqual(auditoria[0].valorDepois, { etapa: 'aguardando_pagamento', habilitacao_luciano: 'protocolada', observacao: 'ok' });
});

test('editar: campo desconhecido é ignorado; inválido é recusado; inexistente dá 404', async () => {
  assert.equal((await chamar('PATCH', `/${PREC}`, { id: 'x', criado_por: 'y' })).corpo.alterado, false);
  assert.equal(execucoes.length, 0);
  assert.equal((await chamar('PATCH', `/${PREC}`, { habilitacao_ramon: 'sim' })).status, 400);
  assert.equal((await chamar('PATCH', `/${PREC}`, { exercicio: 1900 })).status, 400);
  existente = null;
  assert.equal((await chamar('PATCH', `/${PREC}`, { etapa: 'autuado' })).status, 404);
});

test('editar: trocar o número de origem refaz o vínculo', async () => {
  processo = null;
  await chamar('PATCH', `/${PREC}`, { numero_origem: '0800001-11.2026.8.15.2001' });
  assert.match(execucoes[0].sql, /SET numero_origem = \$2, processo_origem_id = \$3, atualizado_em/);
  assert.deepEqual(execucoes[0].params.slice(1), ['0800001-11.2026.8.15.2001', null]);
});

test('lista traz a última leitura do 2º grau; ficha traz os andamentos', async () => {
  linhas = [{ id: PREC, numero: NUM, credor_nome: 'A', devedor: 'B', etapa: 'autuado', habilitacao_ramon: 'habilitado', habilitacao_luciano: 'habilitado',
    pje_acesso: 'ok', pje_lido_em: '2026-11-27T12:00:00Z', ultimo_andamento: 'JUNTADA DE PETIÇÃO DE PETIÇÃO', ultimo_andamento_em: '2026-06-11' }];
  const lista = await chamar('GET', '/');
  assert.equal(lista.corpo.leitura_2grau.precatorios_lidos, 16);
  assert.deepEqual([lista.corpo.precatorios[0].pje_acesso, lista.corpo.precatorios[0].ultimo_andamento], ['ok', 'JUNTADA DE PETIÇÃO DE PETIÇÃO']);
  const ficha = await chamar('GET', `/${PREC}`);
  assert.deepEqual(ficha.corpo.andamentos, [{ data: '2026-06-11', texto: 'JUNTADA DE PETIÇÃO DE PETIÇÃO' }]);
});

// Parte 3 da cessão (01/12/2026): o precatório herda a cessão do processo de origem.
const CESSAO = { id: 'c1', processo_id: PROC, precatorio_id: null, cessionario_nome: 'CESSIONÁRIA EXEMPLO', percentual_cedido: '100.00',
  honorarios_percentual: '45.00', habilitacao: 'pendente', recebido_em: null, valor_face: null };

test('lista: o precatório ganha a etiqueta da cessão do processo de origem; sem cessão, nulo', async () => {
  cessoesFalsas = [CESSAO];
  linhas = [linha(), linha({ id: 'b', processo_origem_id: null, origem_numero: null })];
  const r = await chamar('GET', '/');
  assert.equal(r.status, 200);
  const { itens, ...resumo } = r.corpo.precatorios[0].cessao;
  assert.deepEqual(resumo, { total: 1, cessionarios: ['CESSIONÁRIA EXEMPLO'], percentual_cedido: 100, habilitacao_pendente: true, quitada: false });
  assert.equal(itens.length, 1);
  assert.equal(r.corpo.precatorios[1].cessao, null);
  assert.equal(consultasCessao.length, 1);
});

test('lista: origem restrita não leva a cessão para o Master comum', async () => {
  cessoesFalsas = [CESSAO];
  linhas = [linha({ origem_visibilidade: 'restrito' })];
  await chamar('GET', '/');
  assert.deepEqual(consultasCessao[0][0], []);
  const r = await chamar('GET', '/', null, TOKENS.master01);
  assert.equal(r.corpo.precatorios[0].cessao.total, 1);
});

test('ficha: devolve as cessões com a divisão sobre o valor requisitado', async () => {
  cessoesFalsas = [CESSAO];
  const r = await chamar('GET', `/${PREC}`);
  assert.equal(r.status, 200);
  assert.equal(r.corpo.cessoes.length, 1);
  assert.equal(r.corpo.cessoes[0].divisao_sobre, 'valor_requisitado');
  assert.deepEqual(r.corpo.cessoes[0].divisao.valores, { total: 1000, honorarios: 450, cessionario: 550, cedente: 0 });
  assert.equal(r.corpo.precatorio.cessao.habilitacao_pendente, true);
});

// Parte 4 da cessão (01/12/2026): cessão lançada direto na ficha de precatório sem processo de origem.
const CID = '44444444-4444-4444-8444-444444444444';

test('cessão na ficha: sem origem registra e audita; com origem manda para o processo', async () => {
  fichaCessao = { id: PREC, processo_origem_id: null, valor_requisitado: '10000.00' };
  const ok = await chamar('POST', `/${PREC}/cessao`, { cessionario_nome: 'Fulana', percentual_cedido: 100 });
  assert.equal(ok.status, 201);
  assert.match(inserts[0].sql, /INSERT INTO cessoes_credito \(precatorio_id, criado_por, cessionario_nome,/);
  assert.equal(inserts[0].params[0], PREC);
  assert.equal(ok.corpo.cessao.divisao_sobre, 'valor_requisitado');
  assert.equal(auditoria.at(-1).acao, 'criar');
  assert.equal(auditoria.at(-1).entidade, 'cessao_credito');
  assert.equal((await chamar('POST', `/${PREC}/cessao`, {})).status, 400);
  fichaCessao = { id: PREC, processo_origem_id: PROC, valor_requisitado: null };
  const conflito = await chamar('POST', `/${PREC}/cessao`, { cessionario_nome: 'Fulana' });
  assert.equal(conflito.status, 409);
  assert.match(conflito.corpo.erro, /aba Cessão do processo/);
  fichaCessao = null;
  assert.equal((await chamar('POST', `/${PREC}/cessao`, { cessionario_nome: 'Fulana' })).status, 404);
  assert.equal((await chamar('POST', '/abc/cessao', { cessionario_nome: 'Fulana' }, TOKENS.junior)).status, 403);
});

test('cessão na ficha: editar e remover só a da própria ficha, com auditoria', async () => {
  fichaCessao = { id: PREC, processo_origem_id: null, valor_requisitado: null };
  cessaoDireta = { id: CID, precatorio_id: PREC, processo_id: null, cessionario_nome: 'Fulana', percentual_cedido: '100', honorarios_percentual: '45', habilitacao: 'pendente' };
  const ed = await chamar('PATCH', `/${PREC}/cessao/${CID}`, { habilitacao: 'protocolada', precatorio_id: 'outro' });
  assert.equal(ed.status, 200);
  assert.match(inserts.at(-1).sql, /UPDATE cessoes_credito SET habilitacao = \$1, atualizado_em = NOW\(\) WHERE id = \$2 AND precatorio_id = \$3/);
  assert.equal(auditoria.at(-1).acao, 'editar');
  assert.equal((await chamar('PATCH', `/${PREC}/cessao/${CID}`, { habilitacao: 'feita' })).status, 400);
  const rm = await chamar('DELETE', `/${PREC}/cessao/${CID}`);
  assert.equal(rm.status, 200);
  assert.ok(execucoes.some(e => /DELETE FROM cessoes_credito WHERE id = \$1 AND precatorio_id = \$2/.test(e.sql)));
  assert.equal(auditoria.at(-1).acao, 'excluir');
  cessaoDireta = null;
  assert.equal((await chamar('PATCH', `/${PREC}/cessao/${CID}`, { habilitacao: 'deferida' })).status, 404);
  assert.equal((await chamar('PATCH', `/${PREC}/cessao/xyz`, { habilitacao: 'deferida' })).status, 400);
});

test('ficha ganha origem: a cessão lançada nela passa a pertencer também ao processo', async () => {
  processo = { id: PROC, cliente_id: CLI, visibilidade: 'normal' };
  existente = linha({ processo_origem_id: null, numero_origem: null, origem_numero: null });
  const r = await chamar('PATCH', `/${PREC}`, { numero_origem: ORIGEM });
  assert.equal(r.status, 200);
  const adocao = execucoes.find(e => /UPDATE cessoes_credito SET processo_id = \$2/.test(e.sql));
  assert.ok(adocao);
  assert.deepEqual(adocao.params, [PREC, PROC]);
});

// Parte 6: dados para o instrumento de cessão.
test('instrumento pela ficha: texto pronto com cliente, precatório e o que falta; origem restrita não leva o cliente', async () => {
  cessaoDireta = { id: CID, precatorio_id: PREC, processo_id: null, cessionario_nome: 'FULANA', percentual_cedido: '100', honorarios_percentual: '40', valor_cessao: null };
  fichaInstrumento = { numero: NUM, credor_nome: 'MARIA EXEMPLO', devedor: 'Mun. João Pessoa', numero_origem: null, processo_origem_id: null, cliente_id: CLI };
  const r = await chamar('GET', `/${PREC}/cessao/${CID}/instrumento`);
  assert.equal(r.status, 200);
  assert.match(r.corpo.texto, /CEDENTE: MARIA EXEMPLO — CPF 111\.111\.111-11/);
  assert.match(r.corpo.texto, new RegExp(`PRECATÓRIO NO TJPB: ${NUM.replace(/\./g, '\\.')}`));
  assert.match(r.corpo.texto, /HONORÁRIOS RESSALVADOS: 40%/);
  assert.ok(r.corpo.faltando.includes('valor pago ao cedente'));
  consultasCessao.length = 0;
  fichaInstrumento = { ...fichaInstrumento, processo_origem_id: PROC, origem_numero: ORIGEM, origem_visibilidade: 'restrito', vara: '1ª Vara' };
  const restrito = await chamar('GET', `/${PREC}/cessao/${CID}/instrumento`);
  assert.equal(restrito.status, 200);
  assert.match(restrito.corpo.texto, /CEDENTE: MARIA EXEMPLO — CPF a completar/);   // nome vem da ficha; CPF do cliente não
  assert.doesNotMatch(restrito.corpo.texto, /1ª Vara/);
  assert.equal(consultasCessao.length, 0);
  cessaoDireta = null;
  assert.equal((await chamar('GET', `/${PREC}/cessao/${CID}/instrumento`)).status, 404);
  assert.equal((await chamar('GET', `/${PREC}/cessao/${CID}/instrumento`, null, TOKENS.junior)).status, 403);
});

// 02/12/2026 — frente 4, parte 3: vínculo direto do PJe de 2º grau na ficha.
test('vínculo PJe: com o ID o botão abre os autos do 2º grau direto; o ID não sai na resposta', async () => {
  linhas = [linha({ pje_id_processo: '1234567' }), linha({ id: 'b', pje_id_processo: null })];
  const lista = await chamar('GET', '/');
  const [com, sem] = lista.corpo.precatorios;
  assert.equal(com.acesso_tribunal.url, 'https://pjesg.tjpb.jus.br/pje2g/Processo/ConsultaProcesso/Detalhe/listAutosDigitais.seam?idProcesso=1234567');
  assert.deepEqual([com.acesso_tribunal.direto_aos_autos, com.vinculo_pje, 'pje_id_processo' in com], [true, true, false]);
  assert.deepEqual([sem.acesso_tribunal.url, sem.acesso_tribunal.direto_aos_autos, sem.vinculo_pje], ['https://pjesg.tjpb.jus.br/pje2g/', false, false]);
  const ficha = await chamar('GET', `/${PREC}`);
  assert.equal(ficha.corpo.precatorio.acesso_tribunal.direto_aos_autos, true);
});

test('vínculo PJe: a ficha aceita o ID ou a URL dos autos do 2º grau; recusa outro endereço; vazio limpa', async () => {
  await chamar('PATCH', `/${PREC}`, { pje_id_processo: 'https://pjesg.tjpb.jus.br/pje2g/Processo/ConsultaProcesso/Detalhe/listProcessoCompletoAdvogado.seam?id=1234567&ca=abc' });
  assert.match(execucoes[0].sql, /SET pje_id_processo = \$2, atualizado_em/);
  assert.equal(execucoes[0].params[1], '1234567');
  assert.deepEqual(auditoria[0].valorDepois, { pje_id_processo: '1234567' });
  execucoes.length = 0;
  assert.equal((await chamar('PATCH', `/${PREC}`, { pje_id_processo: 'https://pje.tjpb.jus.br/pje/Processo/ConsultaProcesso/Detalhe/listAutosDigitais.seam?idProcesso=1' })).status, 400);
  assert.equal((await chamar('PATCH', `/${PREC}`, { pje_id_processo: 'https://malicioso.invalid/?idProcesso=1' })).status, 400);
  assert.equal(execucoes.length, 0);
  await chamar('PATCH', `/${PREC}`, { pje_id_processo: '' });
  assert.equal(execucoes[0].params[1], null);
});
