import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import 'express-async-errors';
import jwt from 'jsonwebtoken';

process.env.JWT_SECRET = 'segredo-de-teste';
const { db } = await import('../db/index.js');
for (const metodo of ['query', 'queryOne', 'execute']) db[metodo] = async () => { throw new Error('banco real proibido nos testes'); };
const { autenticar } = await import('../middleware/auth.js');
const { definirCarregador, carregadorEcoDoToken } = await import('../middleware/sessao.js');
definirCarregador(carregadorEcoDoToken);
const { criarTarefasFilaRouter, LIMITE_ABERTAS } = await import('./tarefasFila.js');

const U2 = '11111111-1111-4111-8111-111111111111';
let consultas, linhas;
const banco = { async query(sql, params = []) {
  if (sql.includes('FROM usuarios')) return [{ id: 'm9', nome: 'Ana', email: 'x@exemplo.com' }]; // lista de assinantes
  consultas.push({ sql: sql.replace(/\s+/g, ' '), params });
  return sql.includes("t.status = 'concluida'") ? [{ id: 'z', tipo: 'geral', status: 'concluida', atribuido_a: U2, responsavel_nome: 'Bia' }] : linhas;
} };
const app = express();
app.use('/api/tarefas/fila', autenticar, criarTarefasFilaRouter({ banco }));
app.use((err, _q, res, _n) => res.status(500).json({ ok: false, erro: err.message }));
const servidor = app.listen(0);
after(() => servidor.close());
const chamar = async (usuario, query = '') => {
  const token = jwt.sign({ email: 'u@exemplo.com', ...usuario }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const r = await fetch(`http://127.0.0.1:${servidor.address().port}/api/tarefas/fila${query}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: r.status, corpo: await r.json() };
};
beforeEach(() => {
  consultas = [];
  linhas = [{ id: 'a', tipo: 'geral', status: 'pendente', descricao: 'X', atribuido_a: U2, responsavel_nome: 'Bia', dias: -1, prazo: '2026-12-02', cliente_cpf: '123' }];
});

test('sem login: 401', async () => {
  const r = await fetch(`http://127.0.0.1:${servidor.address().port}/api/tarefas/fila`);
  assert.equal(r.status, 401);
});

test('Master, minhas (padrão): filtra pelo dono, esconde restrito e ciclo, não devolve CPF', async () => {
  const { status, corpo } = await chamar({ id: 'm1', perfil: 'master' });
  assert.equal(status, 200);
  assert.deepEqual([corpo.escopo, corpo.pode_escritorio, corpo.pessoas, corpo.cortada], ['minhas', true, null, false]);
  assert.equal(consultas.length, 2);
  for (const c of consultas) {
    assert.match(c.sql, /t\.atribuido_a = \$1/);
    assert.deepEqual(c.params, ['m1']);
    assert.match(c.sql, /p\.visibilidade = 'normal'/);
    assert.match(c.sql, /COALESCE\(t\.subtipo, ''\) <> 'ciclo'/);
    assert.doesNotMatch(c.sql, /cpf/i);
  }
  assert.match(consultas[0].sql, /NOT IN \('concluida', 'cancelada'\)/);
  assert.doesNotMatch(JSON.stringify(corpo), /cpf|123/);
  assert.equal(corpo.fazer[0].itens[0].acao.tipo, 'concluir');
});

test('Master, escritório: sem filtro de dono, com pessoas; Master 01 vê restrito', async () => {
  const { corpo } = await chamar({ id: 'm1', perfil: 'master', pode_marcar_restrito: true }, '?escopo=escritorio');
  assert.equal(corpo.escopo, 'escritorio');
  assert.deepEqual(corpo.pessoas, [{ id: U2, nome: 'Bia', abertas: 1, atrasadas: 1 }]);
  for (const c of consultas) {
    assert.doesNotMatch(c.sql, /atribuido_a = \$1/);
    assert.deepEqual(c.params, []);
    assert.doesNotMatch(c.sql, /visibilidade = 'normal'/);
  }
});

test('Master, escritório com pessoa: filtra a lista; pessoa inválida dá 400', async () => {
  const outra = await chamar({ id: 'm1', perfil: 'master' }, '?escopo=escritorio&pessoa=22222222-2222-4222-8222-222222222222');
  assert.deepEqual([outra.corpo.totais.fazer, outra.corpo.feitas.length, outra.corpo.pessoas.length], [0, 0, 1]);
  const bia = await chamar({ id: 'm1', perfil: 'master' }, `?escopo=escritorio&pessoa=${U2}`);
  assert.deepEqual([bia.corpo.totais.fazer, bia.corpo.feitas.length], [1, 1]);
  assert.equal((await chamar({ id: 'm1', perfil: 'master' }, "?escopo=escritorio&pessoa=x'--")).status, 400);
});

test('Júnior: escritório é ignorado, só as próprias, e a ação é entregar', async () => {
  const { corpo } = await chamar({ id: 'j1', perfil: 'junior' }, `?escopo=escritorio&pessoa=${U2}`);
  assert.deepEqual([corpo.escopo, corpo.pode_escritorio, corpo.pessoas, corpo.pessoa], ['minhas', false, null, null]);
  for (const c of consultas) assert.deepEqual(c.params, ['j1']);
  assert.equal(corpo.fazer[0].itens[0].acao.tipo, 'entregar');
});

test('mais tarefas que o limite: corta e avisa', async () => {
  linhas = Array.from({ length: LIMITE_ABERTAS + 1 }, (_, n) => ({ id: `t${n}`, tipo: 'geral', status: 'pendente', atribuido_a: 'm1', dias: 1 }));
  const { corpo } = await chamar({ id: 'm1', perfil: 'master' });
  assert.deepEqual([corpo.cortada, corpo.totais.fazer], [true, LIMITE_ABERTAS]);
});

test('rotinas: só Master; junta despachos, decisões, precatórios e recursos, respeitando o sigilo', async () => {
  assert.equal((await chamar({ id: 'j1', perfil: 'junior' }, '/rotinas')).status, 403);
  const bancoRotinas = {
    async queryOne() { return { id: 'v1', executada_em: '2026-12-04T18:00:00Z' }; },
    async query(sql, params = []) {
      consultas.push({ sql: sql.replace(/\s+/g, ' '), params });
      if (sql.includes('despachos_itens')) return [{ id: 1, folha: 'assinaturas', observacao: 'Peça', processo_numero: 'N', cliente_nome: 'MARIA', cliente_cpf: '123' }];
      if (sql.includes('FROM publicacoes')) return [{ id: 2, tipo_documento: 'Sentença' }];
      if (sql.includes('FROM precatorios')) throw new Error('coluna inexistente');
      return [{ processo_id: 'p1', processo_numero: 'N2', cliente_nome: 'JOSE' }];
    },
  };
  const app2 = express();
  app2.use('/api/tarefas/fila', autenticar, criarTarefasFilaRouter({ banco: bancoRotinas, agora: () => new Date('2026-12-04T15:00:00Z') }));
  const s2 = app2.listen(0);
  try {
    const token = jwt.sign({ id: 'm1', perfil: 'master', email: 'm@exemplo.com' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const r = await fetch(`http://127.0.0.1:${s2.address().port}/api/tarefas/fila/rotinas`, { headers: { Authorization: `Bearer ${token}` } });
    const corpo = await r.json();
    assert.equal(r.status, 200);
    assert.deepEqual(corpo.grupos.map(g => [g.chave, g.total]), [['assinar', 1], ['decisao', 1], ['recurso', 1]]);
    assert.deepEqual(corpo.falhas, ['precatorios']); // uma fonte fora não derruba as outras
    assert.equal(JSON.stringify(corpo).includes('cpf'), false);
    const despacho = consultas.find(c => c.sql.includes('despachos_itens'));
    assert.deepEqual(despacho.params, ['v1', 'Conferir antes de despachar']);
    assert.match(despacho.sql, /visibilidade/); // Master comum não vê processo restrito
  } finally { s2.close(); }
});

test('fila traz quem pode assinar (só id e nome) e os dados do formulário de protocolo', async () => {
  linhas = [{ id: 'p', tipo: 'protocolar', status: 'pendente', descricao: 'Protocolar', atribuido_a: U2, cliente_ref: 'c1', ciclo_inicio: '2024-05-01', drive_numeros_encontrados: ['0800000-00.2026.8.15.2001'] }];
  const { corpo } = await chamar({ id: U2, perfil: 'master' });
  assert.deepEqual(corpo.assinantes, [{ id: 'm9', nome: 'Ana' }]);
  assert.equal(corpo.eu, U2);
  const i = corpo.fazer[0].itens[0];
  assert.deepEqual([i.acao.tipo, i.cliente_id, i.ciclo_inicio, i.numeros_drive.length], ['protocolo', 'c1', '2024-05', 1]);
});
