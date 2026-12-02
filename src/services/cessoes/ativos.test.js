import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buscarCessoes, cessoesDoAtivo, resumoCessoes, cessaoNaFicha, marcarFaixas } from './ativos.js';

const C = (extra) => ({ id: 'c1', processo_id: 'p1', precatorio_id: null, cessionario_nome: 'Fulana', percentual_cedido: '100.00',
  honorarios_percentual: '45.00', habilitacao: 'pendente', recebido_em: null, valor_face: null, ...extra });

test('busca: uma consulta só, sem repetir ids; sem ativos não consulta', async () => {
  const chamadas = [];
  const conexao = { query: async (sql, params) => { chamadas.push({ sql, params }); return []; } };
  assert.deepEqual(await buscarCessoes(conexao, { processos: [null, 'p1', 'p1'], precatorios: [] }), []);
  assert.equal(chamadas.length, 1);
  assert.match(chamadas[0].sql, /FROM cessoes_credito\s+WHERE processo_id = ANY\(\$1::uuid\[\]\) OR precatorio_id = ANY\(\$2::uuid\[\]\)/);
  assert.deepEqual(chamadas[0].params, [['p1'], []]);
  await buscarCessoes(conexao, { processos: [null], precatorios: [] });
  assert.equal(chamadas.length, 1);
});

test('cessões do ativo: as do processo e as diretas no precatório, sem repetir', () => {
  const lista = [C(), C({ id: 'c2', processo_id: null, precatorio_id: 'pr1' }), C({ id: 'c3', processo_id: 'p2' })];
  assert.deepEqual(cessoesDoAtivo(lista, { processo_id: 'p1', precatorio_id: 'pr1' }).map(c => c.id), ['c1', 'c2']);
  assert.deepEqual(cessoesDoAtivo(lista, { processo_id: 'p9' }), []);
  assert.deepEqual(cessoesDoAtivo(lista, {}), []);
});

test('resumo: cessionários, percentual somado (até 100), habilitação pendente e quitada', () => {
  assert.equal(resumoCessoes([]), null);
  const r = resumoCessoes([C({ percentual_cedido: '60' }), C({ id: 'c2', cessionario_nome: 'Beltrano', percentual_cedido: '50', habilitacao: 'deferida' })]);
  const { itens, ...resto } = r;
  assert.deepEqual(resto, { total: 2, cessionarios: ['Fulana', 'Beltrano'], percentual_cedido: 100, habilitacao_pendente: true, quitada: false });
  assert.deepEqual(itens[1], { cessionario_nome: 'Beltrano', percentual_cedido: '50', honorarios_percentual: '45.00', habilitacao: 'deferida', valor_face: null, recebido_em: null, recebido_valor: null });
  assert.equal('cessionario_documento' in itens[0], false);
  assert.equal(resumoCessoes([C({ habilitacao: 'protocolada' })]).habilitacao_pendente, false);
  // Já recebida: não cobra mais a habilitação.
  const paga = resumoCessoes([C({ recebido_em: '2026-12-01' })]);
  assert.equal(paga.habilitacao_pendente, false);
  assert.equal(paga.quitada, true);
});

test('ficha: divisão sobre o valor requisitado; sem ele, sobre o valor de face', () => {
  const a = cessaoNaFicha(C({ valor_face: '5000' }), '10000.00');
  assert.equal(a.divisao_sobre, 'valor_requisitado');
  assert.deepEqual(a.divisao.valores, { total: 10000, honorarios: 4500, cessionario: 5500, cedente: 0 });
  const b = cessaoNaFicha(C({ valor_face: '5000' }), null);
  assert.equal(b.divisao_sobre, 'valor_face');
  assert.equal(b.divisao.valores.total, 5000);
  const c = cessaoNaFicha(C(), null);
  assert.equal(c.divisao_sobre, null);
  assert.equal(c.divisao.valores, null);
});

test('faixas: cada item ganha o resumo da cessão do seu processo, ou nulo', () => {
  const faixa = [{ chave: 'x', itens: [{ processo_id: 'p1' }, { processo_id: 'p2' }, { processo_id: null, precatorio_id: 'pr1' }] }];
  marcarFaixas([faixa, null], [C(), C({ id: 'c2', processo_id: null, precatorio_id: 'pr1', cessionario_nome: 'Ciclano' })]);
  assert.deepEqual(faixa[0].itens[0].cessao.cessionarios, ['Fulana']);
  assert.equal(faixa[0].itens[1].cessao, null);
  assert.deepEqual(faixa[0].itens[2].cessao.cessionarios, ['Ciclano']);
});
