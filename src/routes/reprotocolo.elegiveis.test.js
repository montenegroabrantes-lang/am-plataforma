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
const { criarReprotocoloRouter } = await import('./reprotocolo.js');
const { CONTA_SERVICO_EMAIL } = await import('../oauth/escopos.js');

const CP = '11111111-1111-4111-8111-111111111111';
const RESP = '22222222-2222-4222-8222-222222222222';
const auditoria = [], chamadas = [];
let respAtivo = true;

const app = express();
app.use(express.json());
app.use('/api/reprotocolo', autenticar, criarReprotocoloRouter({
  elegiveis: async (o) => ({ recuperaveis: 1, itens: [{ cliente: 'MARIA', cliente_produto_id: CP, ciclo_inicio: '2024-05-01' }], opcoes: o }),
  autorizar: async (o) => { chamadas.push(o); return { criadas: 1, ids: ['t1'], recusadas: [], em_novos_ciclos: false }; },
  responsavelAtivo: async () => (respAtivo ? { id: RESP } : null),
  auditar: async (r) => { auditoria.push(r); },
  limitador: (_q, _s, next) => next(),
}));
app.use((err, _req, res, _next) => res.status(500).json({ ok: false, erro: err.message }));
const servidor = app.listen(0);
const base = `http://127.0.0.1:${servidor.address().port}`;
after(() => servidor.close());

const assinar = p => jwt.sign(p, process.env.JWT_SECRET, { expiresIn: '1h' });
const T = {
  master: assinar({ id: 'm1', perfil: 'master', email: 'master@exemplo.com' }),
  junior: assinar({ id: 'j1', perfil: 'junior', email: 'junior@exemplo.com' }),
  conector: assinar({ id: 'svc', perfil: 'master', email: CONTA_SERVICO_EMAIL, escopos: ['reprotocolo'] }),
};
async function chamar(metodo, caminho, token, corpo) {
  const r = await fetch(`${base}${caminho}`, { method: metodo, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: corpo ? JSON.stringify(corpo) : undefined });
  return { status: r.status, corpo: await r.json() };
}
const corpoOk = { itens: [{ cliente_produto_id: CP, ciclo_inicio: '2024-05-01' }], atribuido_a: RESP, prazo_inicial: '2026-12-07', por_semana: 5 };

test('lista: Master vê com identificadores e a consulta é auditada; júnior e conector não entram', async () => {
  const r = await chamar('GET', '/api/reprotocolo/elegiveis', T.master);
  assert.equal(r.status, 200);
  assert.equal(r.corpo.itens[0].cliente_produto_id, CP);
  assert.equal(r.corpo.opcoes.comIds, true);
  assert.equal(auditoria.at(-1).acao, 'consultar_elegiveis_reprotocolo');
  assert.equal((await chamar('GET', '/api/reprotocolo/elegiveis', T.junior)).status, 403);
  assert.equal((await chamar('GET', '/api/reprotocolo/elegiveis', T.conector)).status, 403);
});

test('autorizar: só sessão de Master; conector e júnior recebem 403 e nada é chamado', async () => {
  chamadas.length = 0;
  assert.equal((await chamar('POST', '/api/reprotocolo/elegiveis/autorizar', T.conector, corpoOk)).status, 403);
  assert.equal((await chamar('POST', '/api/reprotocolo/elegiveis/autorizar', T.junior, corpoOk)).status, 403);
  assert.equal(chamadas.length, 0);
});

test('autorizar: valida itens, responsável e prazo', async () => {
  const ruim = async (mudanca) => (await chamar('POST', '/api/reprotocolo/elegiveis/autorizar', T.master, { ...corpoOk, ...mudanca })).status;
  assert.equal(await ruim({ itens: [] }), 400);
  assert.equal(await ruim({ itens: [{ cliente_produto_id: 'x', ciclo_inicio: '2024-05-01' }] }), 400);
  assert.equal(await ruim({ itens: [{ cliente_produto_id: CP, ciclo_inicio: '2024-13-01' }] }), 400);
  assert.equal(await ruim({ atribuido_a: 'x' }), 400);
  assert.equal(await ruim({ prazo_inicial: '07/12/2026' }), 400);
  respAtivo = false; assert.equal(await ruim({}), 400); respAtivo = true;
});

test('autorizar: repassa o pedido, audita e devolve o resultado', async () => {
  chamadas.length = 0;
  const r = await chamar('POST', '/api/reprotocolo/elegiveis/autorizar', T.master, corpoOk);
  assert.equal(r.status, 200);
  assert.deepEqual([r.corpo.criadas, r.corpo.recusadas.length], [1, 0]);
  assert.deepEqual([chamadas[0].atribuidoA, chamadas[0].prazoInicial, chamadas[0].porSemana, chamadas[0].usuarioId], [RESP, '2026-12-07', 5, 'm1']);
  assert.equal(auditoria.at(-1).acao, 'autorizar_elegiveis_reprotocolo');
});
