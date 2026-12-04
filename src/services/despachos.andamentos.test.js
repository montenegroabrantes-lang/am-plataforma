import test from 'node:test';
import assert from 'node:assert/strict';
import { chaveAndamento, gravarAndamentos, normalizarAndamentos, validarVarredura } from './despachos.js';

const NUM = '0880640-03.2025.8.15.2001';

test('chave do andamento ignora caixa, acento e nome do documento', () => {
  assert.equal(chaveAndamento('CONCLUSOS PARA DESPACHO'), chaveAndamento('Conclusos para despacho'));
  assert.equal(chaveAndamento('JUNTADA DE PETIÇÃO DE PETIÇÃO [doc: Petição (x.pdf)]'), chaveAndamento('Juntada de Petição de petição'));
});

test('andamentos recebem horário fixo, do mais antigo para o mais recente no dia', () => {
  const saida = normalizarAndamentos([
    { numero: NUM, linhas: [{ data: '2026-12-02', texto: 'B' }, { data: '2026-12-02', texto: 'A' }, { data: '02/12/2026', texto: 'ruim' }, { data: '2026-12-01', texto: ' ' }] },
    { numero: 'lixo', linhas: [{ data: '2026-12-02', texto: 'X' }] },
  ]);
  assert.deepEqual(saida.map(l => [l.texto, l.momento]), [['B', '2026-12-02T12:01:00-03:00'], ['A', '2026-12-02T12:00:00-03:00']]);
  const ok = validarVarredura({ executada_em: '2026-12-04T15:00:00Z', itens: [], andamentos: [{ numero: NUM, linhas: [{ data: '2026-12-02', texto: 'A' }] }] });
  assert.equal(ok.andamentos.length, 1);
  assert.deepEqual(validarVarredura({ executada_em: '2026-12-04T15:00:00Z', itens: [] }).andamentos, []);
});

test('grava só o andamento que o processo ainda não tem naquele dia', async () => {
  const chamadas = [];
  const tx = {
    async query() { return [{ processo_id: 'p1', dia: '2026-12-02', texto: 'Conclusos para despacho' }]; },
    async execute(sql, params) { chamadas.push({ sql, params }); return { rowCount: sql.includes('INSERT') ? JSON.parse(params[0]).length : 1 }; },
  };
  const andamentos = normalizarAndamentos([{ numero: NUM, linhas: [
    { data: '2026-12-02', texto: 'JUNTADA DE PETIÇÃO [doc: Petição]' },
    { data: '2026-12-02', texto: 'JUNTADA DE PETIÇÃO [doc: Outra]' },
    { data: '2026-12-02', texto: 'CONCLUSOS PARA DESPACHO' },
  ] }, { numero: '0802840-47.2026.8.15.2005', linhas: [{ data: '2026-12-02', texto: 'fora do AM' }] }]);
  const gravados = await gravarAndamentos(tx, andamentos, new Map([[NUM, 'p1']]));
  assert.equal(gravados, 2);
  const inseridos = JSON.parse(chamadas[0].params[0]);
  assert.deepEqual(inseridos.map(i => i.texto), ['JUNTADA DE PETIÇÃO [doc: Petição]', 'JUNTADA DE PETIÇÃO [doc: Outra]']);
  assert.match(chamadas[0].sql, /'pje_1g'/);
  assert.equal(await gravarAndamentos(tx, [], new Map()), 0);
});
