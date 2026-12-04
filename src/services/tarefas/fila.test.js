import test from 'node:test';
import assert from 'node:assert/strict';
import { montarFila, grupoDoPrazo, textoDoPrazo, acaoDaTarefa, abaDaTarefa } from './fila.js';

const t = (x) => ({ id: x.id || 'i', tipo: 'geral', status: 'pendente', descricao: 'Tarefa', atribuido_a: 'u1', responsavel_nome: 'Ana', dias: 3, prazo: '2026-12-06', ...x });

test('grupo e texto do prazo', () => {
  assert.deepEqual([-3, -1, 0, 1, 7, 8, null].map(grupoDoPrazo), ['Atrasadas', 'Atrasadas', 'Hoje', 'Esta semana', 'Esta semana', 'Depois', 'Sem prazo']);
  assert.deepEqual([-3, -1, 0, 1, null].map(d => textoDoPrazo(d, '2026-12-06')), ['Venceu há 3 dias', 'Venceu ontem', 'Hoje', 'Amanhã', 'Sem prazo']);
  assert.equal(textoDoPrazo(5, '2026-12-08'), '08/12');
});

test('aba: espera, feitas e o resto para fazer', () => {
  assert.deepEqual(['pendente', 'em_execucao', 'devolvida', 'nao_verificada'].map(status => abaDaTarefa({ status })), Array(4).fill('fazer'));
  assert.deepEqual(['aguardando_validacao', 'aguardando_protocolo', 'aguardando_retorno', 'bloqueada'].map(status => abaDaTarefa({ status })), Array(4).fill('aguardando'));
  assert.equal(abaDaTarefa({ status: 'concluida' }), 'feitas');
});

test('ação: Master conclui e valida; Júnior entrega e nunca conclui', () => {
  for (const tipo of ['geral', 'prazo', 'prazo_pagamento']) {
    assert.equal(acaoDaTarefa(t({ tipo }), { master: true }).tipo, 'concluir');
    assert.equal(acaoDaTarefa(t({ tipo }), { master: false }).tipo, 'entregar');
  }
  assert.equal(acaoDaTarefa(t({ status: 'aguardando_validacao' }), { master: true }).tipo, 'validar');
  assert.equal(acaoDaTarefa(t({ status: 'aguardando_validacao' }), { master: false }), null);
  for (const status of ['concluida', 'bloqueada', 'aguardando_retorno']) assert.equal(acaoDaTarefa(t({ status }), { master: true }), null);
});

test('ação: assinatura, confirmação de protocolo e diligência são feitas na própria fila', () => {
  const acao = (x, master = true) => acaoDaTarefa(t(x), { master });
  assert.deepEqual(acao({ tipo: 'assinatura' }), { tipo: 'assinar', rotulo: 'Assinei no PJe' });
  assert.equal(acao({ tipo: 'assinatura' }, false), null);
  assert.deepEqual(acao({ tipo: 'assinatura', status: 'aguardando_protocolo' }), { tipo: 'confirmar_protocolo', rotulo: 'Confirmar protocolo' });
  assert.equal(acao({ tipo: 'assinatura', status: 'aguardando_protocolo' }, false), null);
  assert.deepEqual(acao({ tipo: 'diligencia' }, false), { tipo: 'diligencia', rotulo: 'Registrar resultado' });
  assert.deepEqual(acao({ tipo: 'diligencia', status: 'aguardando_retorno' }), { tipo: 'diligencia', rotulo: 'Registrar retorno' });
});

test('ação: fluxos com formulário abrem a tela completa, nunca concluem aqui', () => {
  const link = (x) => acaoDaTarefa(t({ cliente_nome: 'Maria & Cia', ...x }), { master: true });
  assert.deepEqual(link({ tipo: 'protocolar' }), { tipo: 'link', rotulo: 'Informar número', link: '/tarefas?visao=protocolar_inicial&busca=Maria+%26+Cia' });
  assert.match(link({ tipo: 'protocolar', ciclo_inicio: '2026-01-01' }).link, /visao=reprotocolo/);
  assert.match(link({ tipo: 'cadastro_cliente' }).link, /visao=protocolar_inicial/);
  assert.match(link({ tipo: 'demanda' }).link, /visao=peticoes/);
  assert.match(link({ tipo: 'demanda', status: 'aguardando_protocolo' }).rotulo, /Confirmar protocolo/);
  assert.equal(link({ tipo: 'tipo_novo' }).tipo, 'link');
  assert.equal(acaoDaTarefa(t({ tipo: 'protocolar', cliente_nome: null, processo_numero: null }), { master: true }).link, '/tarefas?visao=protocolar_inicial');
});

test('minhas: grupos na ordem, sem responsável nem resumo de pessoas', () => {
  const f = montarFila({ master: true, abertas: [
    t({ id: 'a', dias: 20 }), t({ id: 'b', dias: -2 }), t({ id: 'c', dias: 0 }), t({ id: 'd', dias: null }),
    t({ id: 'e', status: 'aguardando_retorno' }), t({ id: 'f', status: 'devolvida', observacao_devolucao: 'Rever o pedido' }),
  ], feitas: [t({ id: 'z', status: 'concluida' })] });
  assert.deepEqual(f.fazer.map(g => [g.nome, g.itens.map(i => i.id)]), [['Atrasadas', ['b']], ['Hoje', ['c']], ['Esta semana', ['f']], ['Depois', ['a']], ['Sem prazo', ['d']]]);
  assert.deepEqual(f.totais, { fazer: 5, aguardando: 1, atrasadas: 1 });
  assert.equal(f.aguardando[0].prazo, 'Aguardando retorno');
  assert.equal(f.fazer[2].itens[0].devolvida, 'Rever o pedido');
  assert.deepEqual([f.feitas[0].prazo, f.feitas[0].acao], ['Concluída', null]);
  assert.deepEqual([f.pessoas, f.sem_responsavel, f.fazer[0].itens[0].responsavel], [null, 0, null]);
});

test('escritório: resumo por pessoa, sem dono por último, e filtro que não mexe no resumo', () => {
  const abertas = [
    t({ id: 'a', dias: -1 }), t({ id: 'b' }),
    t({ id: 'c', atribuido_a: 'u2', responsavel_nome: 'Bia' }), t({ id: 'd', atribuido_a: 'u2', responsavel_nome: 'Bia', status: 'aguardando_retorno' }),
    t({ id: 'e', atribuido_a: null, responsavel_nome: null, dias: -4 }),
  ];
  const f = montarFila({ master: true, escritorio: true, abertas });
  assert.deepEqual(f.pessoas, [
    { id: 'u1', nome: 'Ana', abertas: 2, atrasadas: 1 }, { id: 'u2', nome: 'Bia', abertas: 1, atrasadas: 0 },
    { id: 'sem', nome: 'Sem responsável', abertas: 1, atrasadas: 1 }]);
  assert.equal(f.sem_responsavel, 1);
  assert.equal(f.fazer[0].itens.find(i => i.id === 'e').responsavel, 'Sem responsável');
  const bia = montarFila({ master: true, escritorio: true, abertas, pessoa: 'u2' });
  assert.deepEqual([bia.totais.fazer, bia.aguardando.length, bia.pessoas.length], [1, 1, 3]);
  const sem = montarFila({ master: true, escritorio: true, abertas, pessoa: 'sem' });
  assert.deepEqual(sem.fazer.flatMap(g => g.itens.map(i => i.id)), ['e']);
});
