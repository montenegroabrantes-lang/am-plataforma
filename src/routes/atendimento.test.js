// Relatório do atendimento: só Master, só com o escopo "atendimento" no conector, e repassa a
// Camila + resumo do /health. Camila simulada; banco real proibido.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';

process.env.JWT_SECRET = 'segredo-de-teste';

const { db } = await import('../db/index.js');
for (const metodo of ['query', 'queryOne', 'execute']) {
  db[metodo] = async () => { throw new Error('banco real proibido nos testes'); };
}
const { autenticar } = await import('../middleware/auth.js');
const { definirCarregador, carregadorEcoDoToken } = await import('../middleware/sessao.js');
definirCarregador(carregadorEcoDoToken);
const { criarAtendimentoRouter, resumirHealth } = await import('./atendimento.js');
const { CONTA_SERVICO_EMAIL } = await import('../oauth/escopos.js');

const chamadas = [];
let camilaFora = false;
const camilaFalsa = () => ({
  async get(url, opcoes) {
    chamadas.push({ url, opcoes });
    if (camilaFora) throw Object.assign(new Error('ECONNREFUSED'), {});
    if (url === '/api/relatorio-diario') return { data: { ok: true, data: '2026-11-30', funil: [], funil_resumo: {}, erros_coleta: {} } };
    if (url === '/health') return { data: { status: 'ok', versao: 'abc', prompt_versao: 'p1', sync: { ultimoErro: 'falhou' }, outro: { ultimoErro: null } } };
    throw new Error(`inesperado ${url}`);
  },
});

const app = express();
app.use('/api/atendimento', autenticar, criarAtendimentoRouter({ camila: camilaFalsa }));
const servidor = app.listen(0);
const base = `http://127.0.0.1:${servidor.address().port}`;
after(() => servidor.close());

const assinar = p => jwt.sign(p, process.env.JWT_SECRET, { expiresIn: '1h' });
const TOKENS = {
  master: assinar({ id: 'm1', perfil: 'master', email: 'master@exemplo.com' }),
  junior: assinar({ id: 'j1', perfil: 'junior', email: 'junior@exemplo.com' }),
  conectorSemEscopo: assinar({ id: 'svc', perfil: 'master', email: CONTA_SERVICO_EMAIL, escopos: ['acervo', 'comunicacao'] }),
  conector: assinar({ id: 'svc', perfil: 'master', email: CONTA_SERVICO_EMAIL, escopos: ['atendimento'] }),
};
const get = async token => {
  const r = await fetch(`${base}/api/atendimento/relatorio-diario`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: r.status, corpo: await r.json() };
};

test('conector com escopo atendimento recebe o relatório com o health resumido', async () => {
  chamadas.length = 0; camilaFora = false;
  const r = await get(TOKENS.conector);
  assert.equal(r.status, 200);
  assert.equal(r.corpo.ok, true);
  assert.equal(r.corpo.somente_leitura, true);
  assert.equal(r.corpo.data, '2026-11-30');
  assert.deepEqual(r.corpo.health, { status: 'ok', prompt_versao: 'p1', versao: 'abc', erros_jobs: { sync: 'falhou' } });
  assert.deepEqual(chamadas.map(c => c.url), ['/api/relatorio-diario', '/health']);
});

test('sessão Master também lê; Júnior não', async () => {
  assert.equal((await get(TOKENS.master)).status, 200);
  assert.equal((await get(TOKENS.junior)).status, 403);
});

test('conector sem o escopo atendimento é barrado', async () => {
  const r = await get(TOKENS.conectorSemEscopo);
  assert.equal(r.status, 403);
});

test('Camila fora do ar devolve 502 com o motivo', async () => {
  camilaFora = true;
  const r = await get(TOKENS.conector);
  camilaFora = false;
  assert.equal(r.status, 502);
  assert.match(r.corpo.erro, /Camila indisponível/);
});

test('resumirHealth tolera resposta vazia', () => {
  assert.deepEqual(resumirHealth(null), { erro: 'resposta vazia' });
});
