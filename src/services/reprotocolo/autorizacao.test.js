import test from 'node:test';
import assert from 'node:assert/strict';
import { autorizarElegiveis, prazoEscalonado } from './autorizacao.js';

const CP = n => `0000000${n}-0000-4000-8000-000000000000`;
const item = (n, extra = {}) => ({
  cliente_produto_id: CP(n), cliente_id: `c${n}`, produto_id: 'p', ciclo_inicio: `202${n}-01-01`, cliente: `CLIENTE ${n}`, tese: 'FGTS',
  situacao: 'cancelado', vinculo_encerrado: false, cadastro_contraditorio: false, ...extra,
});

function cenario(itens, { abertas = [], exigeConfirmacao = false } = {}) {
  const inseridas = [], demandas = [];
  const banco = {
    async queryOne(_sql, [cp]) { return abertas.includes(cp) || inseridas.some(i => i[0] === cp) ? { id: 'x' } : null; },
    async query(_sql, params) { inseridas.push(params); return [{ id: `t${inseridas.length}` }]; },
  };
  const rodar = (pedidos) => autorizarElegiveis({
    pedidos, atribuidoA: 'resp', prazoInicial: '2026-12-07', porSemana: 2, usuarioId: 'master', banco, exigeConfirmacao,
    levantar: async (o) => { assert.equal(o.comIds, true); return { itens }; },
    resolverDemanda: async (d) => { demandas.push(d); return 'dem'; },
    vinculoUnico: async (id) => ({ id: `v-${id}` }),
  });
  return { rodar, inseridas, demandas };
}
const pedido = (n) => ({ cliente_produto_id: CP(n), ciclo_inicio: `202${n}-01-01` });

test('prazo escalonado por semana', () => {
  assert.deepEqual([0, 1, 2, 5].map(i => prazoEscalonado('2026-12-07', i, 2)), ['2026-12-07', '2026-12-07', '2026-12-14', '2026-12-21']);
});

test('cria a tarefa já aceita, mais antigo primeiro, com responsável, prazo e quem autorizou', async () => {
  const c = cenario([item(3), item(1), item(2)]);
  const r = await c.rodar([pedido(3), pedido(1), pedido(2), pedido(1)]); // repetido conta uma vez
  assert.equal(r.criadas, 3);
  assert.deepEqual(c.inseridas.map(p => [p[0], p[1], p[4], p[5], p[6], p[9]]), [
    [CP(1), 'ciclo_aceito', '2021-01-01', 'resp', '2026-12-07', 'master'],
    [CP(2), 'ciclo_aceito', '2022-01-01', 'resp', '2026-12-07', 'master'],
    [CP(3), 'ciclo_aceito', '2023-01-01', 'resp', '2026-12-14', 'master'],
  ]);
  assert.equal(c.inseridas[0][2], 'Re-protocolo — FGTS — CLIENTE 1');
  assert.deepEqual(c.demandas[0], { clienteId: 'c1', produtoId: 'p', clienteVinculoId: 'v-c1', periodoInicio: '2021-01-01' });
});

test('recusa o que não está mais elegível, o período divergente, o cadastro contraditório e a tarefa a conferir', async () => {
  const c = cenario([item(1, { cadastro_contraditorio: true }), item(2, { situacao: 'concluido_sem_processo' }), item(3)]);
  const r = await c.rodar([pedido(1), pedido(2), { cliente_produto_id: CP(3), ciclo_inicio: '2020-01-01' }, pedido(9)]);
  assert.equal(r.criadas, 0);
  assert.equal(r.recusadas.length, 4);
  assert.equal(c.inseridas.length, 0);
});

test('não duplica quando já existe tarefa de protocolo aberta', async () => {
  const c = cenario([item(1), item(2)], { abertas: [CP(1)] });
  const r = await c.rodar([pedido(1), pedido(2)]);
  assert.equal(r.criadas, 1);
  assert.match(r.recusadas[0].motivo, /aberta/);
});

test('vínculo encerrado: sem vínculo automático e com aviso na descrição', async () => {
  const c = cenario([item(1, { vinculo_encerrado: true })]);
  await c.rodar([pedido(1)]);
  assert.match(c.inseridas[0][2], /vínculo encerrado/);
  assert.equal(c.inseridas[0][7], null);
});

test('confirmação obrigatória ligada: nasce em Novos ciclos, sem responsável nem prazo', async () => {
  const c = cenario([item(1)], { exigeConfirmacao: true });
  const r = await c.rodar([pedido(1)]);
  assert.equal(r.em_novos_ciclos, true);
  assert.deepEqual([c.inseridas[0][1], c.inseridas[0][5], c.inseridas[0][6], c.inseridas[0][9]], ['ciclo', null, null, null]);
  assert.match(c.inseridas[0][2], /^Novo ciclo — /);
});
