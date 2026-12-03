import test from 'node:test';
import assert from 'node:assert/strict';
import { classificarElegivel, levantarElegiveis } from './elegiveis.js';

const hoje = new Date('2026-12-03T12:00:00Z');
const ativo = { vinculo_inicio: '2015-03-10', vinculo_fim: null, vinculo_ativo: true };
const c = (x) => classificarElegivel({ vinculo: ativo, intervaloMeses: 25, hoje, ...x });

test('início do ciclo: mês seguinte ao último processo; sem processo, o início do vínculo', () => {
  assert.equal(c({ ultimoFim: '2024-04-30' }).ciclo_inicio, '2024-05-01');
  assert.equal(c({}).ciclo_inicio, '2015-03-01');
  assert.equal(c({}).primeira_vez, true);
  assert.equal(classificarElegivel({ vinculo: { vinculo_ativo: true }, intervaloMeses: 25, hoje }).situacao, 'sem_referencia');
});

test('intervalo: 25 meses completos no mês atual já vale; um mês a menos, não', () => {
  assert.equal(c({ ultimoFim: '2024-11-30' }).situacao, 'sem_sugestao');           // dez/24 + 24 = dez/26
  assert.deepEqual([c({ ultimoFim: '2024-12-31' }).situacao, c({ ultimoFim: '2024-12-31' }).completa_intervalo_em], ['intervalo_incompleto', '2027-01']);
});

test('período, meses e competências com mais de 5 anos', () => {
  const r = c({ ultimoFim: '2024-04-30' });
  assert.deepEqual([r.periodo_fim, r.meses, r.meses_mais_5_anos], ['2026-12', 32, 0]);
  const antigo = c({ ultimoFim: '2020-12-31' }); // jan/21 a dez/26 = 72; antes de jan/22 = 12
  assert.deepEqual([antigo.meses, antigo.meses_mais_5_anos], [72, 12]);
});

test('vínculo encerrado: conta até o desligamento; sem período novo sai', () => {
  const fim = { vinculo_inicio: '2015-01-01', vinculo_fim: '2025-06-15', vinculo_ativo: false };
  const r = classificarElegivel({ vinculo: fim, intervaloMeses: 12, ultimoFim: '2023-12-31', hoje });
  assert.deepEqual([r.situacao, r.periodo_fim, r.meses, r.vinculo_encerrado], ['sem_sugestao', '2025-06', 18, true]);
  assert.equal(classificarElegivel({ vinculo: fim, intervaloMeses: 12, ultimoFim: '2025-06-30', hoje }).situacao, 'vinculo_encerrado_sem_periodo');
});

test('processo cobrindo: sem fim ou com fim depois do início; arquivado não conta', () => {
  const p = (x) => c({ ultimoFim: '2024-04-30', processos: [{ status: 'ativo', periodo_fim: '2024-04-30' }, x] }).situacao;
  assert.equal(p({ status: 'ativo', periodo_fim: null }), 'processo_cobrindo');
  assert.equal(p({ status: 'arquivado', periodo_fim: null }), 'sem_sugestao');
  assert.equal(p({ status: 'ativo', periodo_fim: '2024-03-31' }), 'sem_sugestao');
});

test('tarefas: aberta = na fila; cancelada no mesmo início = cancelado; de outro início não esconde', () => {
  const t = (...tarefas) => c({ ultimoFim: '2024-04-30', tarefas }).situacao;
  assert.equal(t({ status: 'pendente', ciclo_inicio: '2022-01-01' }), 'na_fila');
  assert.equal(t({ status: 'cancelada', ciclo_inicio: '2024-05-01' }), 'cancelado');
  assert.equal(t({ status: 'cancelada', ciclo_inicio: '2022-04-01' }), 'sem_sugestao');
  assert.equal(t({ status: 'concluida', ciclo_inicio: '2024-05-01' }), 'concluido_sem_processo');
  assert.equal(t({ status: 'cancelada', ciclo_inicio: '2024-05-01' }, { status: 'bloqueada', ciclo_inicio: null }), 'na_fila');
});

test('levantarElegiveis: totais, por tese, itens sem CPF e processo restrito oculto', async () => {
  const v = (n, extra = {}) => ({ cliente_produto_id: `cp${n}`, cliente_id: `c${n}`, produto_id: 'fgts', tese: 'FGTS', intervalo_meses: 25, cliente_nome: `Cliente ${n}`, polo_passivo: 'Estado da Paraíba', vinculo_ativo: true, vinculo_inicio: '2015-01-01', vinculo_fim: null, ...extra });
  const sqls = [];
  const banco = { async query(sql) {
    sqls.push(sql);
    if (sql.includes('FROM cliente_produtos')) return [v(1), v(2), v(3), v(4), v(5, { polo_passivo: null })];
    if (sql.includes('FROM processos')) return [
      { cliente_id: 'c1', produto_id: 'fgts', status: 'arquivado', visibilidade: 'normal', periodo_fim: '2024-04-30' },
      { cliente_id: 'c2', produto_id: 'fgts', status: 'ativo', visibilidade: 'normal', periodo_fim: null },
      { cliente_id: 'c3', produto_id: 'fgts', status: 'arquivado', visibilidade: 'restrito', periodo_fim: '2023-01-31' },
      { cliente_id: 'c4', produto_id: 'fgts', status: 'arquivado', visibilidade: 'normal', periodo_fim: '2026-06-30' }];
    return [{ cliente_produto_id: 'cp1', status: 'cancelada', subtipo: 'ciclo', ciclo_inicio: '2024-05-01' }];
  } };
  const r = await levantarElegiveis({ banco, hoje, limite: 20 });
  assert.deepEqual([r.vinculos_avaliados, r.recuperaveis], [4, 2]);
  assert.deepEqual([r.totais.cancelado, r.totais.sem_sugestao, r.totais.processo_cobrindo, r.totais.intervalo_incompleto], [1, 1, 1, 1]);
  assert.deepEqual(r.por_tese, [{ tese: 'FGTS', intervalo_meses: 25, cancelado: 1, sem_sugestao: 1, concluido_sem_processo: 0, meses: 32 + 144, com_meses_mais_5_anos: 1, vinculo_encerrado: 0 }]);
  assert.deepEqual(r.itens.map(i => [i.cliente, i.situacao, i.periodo]), [['Cliente 5', 'sem_sugestao', '2015-01 a 2026-12'], ['Cliente 1', 'cancelado', '2024-05 a 2026-12']]);
  assert.deepEqual(r.por_ente, [{ ente: 'Sem ente no cadastro', total: 1 }, { ente: 'Estado da Paraíba', total: 1 }]);
  assert.doesNotMatch(JSON.stringify(r) + sqls.join(' '), /cpf/i);
  for (const s of sqls) assert.match(s.trim(), /^SELECT/);
  const comRestrito = await levantarElegiveis({ banco, hoje, podeVerRestrito: true, limite: 0 });
  assert.deepEqual([comRestrito.vinculos_avaliados, comRestrito.recuperaveis, comRestrito.itens, comRestrito.itens_omitidos], [5, 3, undefined, 3]);
});
