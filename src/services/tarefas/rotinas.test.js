import test from 'node:test';
import assert from 'node:assert/strict';
import { montarRotinas, POR_GRUPO } from './rotinas.js';

const d = (id, folha, extra = {}) => ({ id, folha, bloco: null, observacao: null, local: '1º Juizado', processo_numero: '0800000-00.2024.8.15.2001', cliente_nome: 'MARIA', ...extra });

test('sem nada das rotinas: nenhum grupo', () => {
  assert.deepEqual(montarRotinas({}), { grupos: [], total: 0, varredura_em: null });
});

test('despachos: assinaturas, conferências do balcão e diligências viram grupos separados', () => {
  const r = montarRotinas({
    varredura: { executada_em: '2026-12-04T18:05:00Z' },
    despachos: [d(1, 'assinaturas', { observacao: 'Impugnação pronta' }), d(2, 'gabinete', { bloco: 'Conferir antes de despachar' }),
      d(3, 'gabinete', { bloco: 'Despachar (conferido)' }), d(4, 'diligencia'), d(5, 'assinaturas', { bloco: 'Conferir antes de despachar' })],
  });
  assert.deepEqual(r.grupos.map(g => [g.chave, g.total]), [['assinar', 2], ['conferir', 1], ['diligencia', 1]]);
  assert.equal(r.total, 4);
  assert.equal(r.grupos[0].itens[0].titulo, 'Impugnação pronta');
  assert.match(r.grupos[0].origem, /04\/12/);
  assert.equal(r.grupos[0].itens[0].sub, 'MARIA · 0800000-00.2024.8.15.2001 · 1º Juizado');
});

test('decisões: só sentença, decisão e acórdão', () => {
  const r = montarRotinas({ publicacoes: [{ id: 1, tipo_documento: 'Sentença' }, { id: 2, tipo_documento: 'Despacho' }, { id: 3, tipo_documento: 'ACÓRDÃO' }] });
  assert.deepEqual(r.grupos.map(g => [g.chave, g.total]), [['decisao', 2]]);
});

test('precatórios: uma linha por tipo de pendência, com a contagem; origem ausente não entra', () => {
  const r = montarRotinas({ ano: 2026, precatorios: [
    { numero: '1', etapa: 'autuado', exercicio: 2027, habilitacao_ramon: 'pendente', processo_origem_id: 'x' },
    { numero: '2', etapa: 'autuado', exercicio: 2027, habilitacao_ramon: 'pendente', processo_origem_id: null },
    { numero: '3', etapa: 'pagamento_disponibilizado', exercicio: 2027, processo_origem_id: 'x' },
  ] });
  const g = r.grupos.find(x => x.chave === 'precatorio');
  assert.deepEqual(g.itens.map(i => [i.id, i.sub]), [['precatorio:habilitacao', '2 precatórios'], ['precatorio:alvara', '1 precatório']]);
});

test('recursos baixados levam ao processo; grupo grande é cortado com aviso', () => {
  const r = montarRotinas({
    recursos: [{ processo_id: 'p1', processo_numero: 'N', cliente_nome: 'JOSE' }],
    despachos: Array.from({ length: POR_GRUPO + 5 }, (_, i) => d(i, 'assinaturas')),
  });
  assert.equal(r.grupos.find(g => g.chave === 'recurso').itens[0].link, '/processos/p1');
  const a = r.grupos.find(g => g.chave === 'assinar');
  assert.deepEqual([a.total, a.itens.length, a.omitidos], [POR_GRUPO + 5, POR_GRUPO, 5]);
});
