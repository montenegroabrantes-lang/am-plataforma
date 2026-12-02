import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lerCessao, divisaoCessao, lerPercentual, lerData, lerLink, cessaoQuitada } from './regras.js';

test('divisão padrão: 100% cedido com 45% de honorários', () => {
  const d = divisaoCessao({ valor: 10000 });
  assert.deepEqual(d.percentuais, { honorarios: 45, cessionario: 55, cedente: 0 });
  assert.deepEqual(d.valores, { total: 10000, honorarios: 4500, cessionario: 5500, cedente: 0 });
});

test('divisão parcial: 50% cedido com 40% de honorários; a soma fecha no centavo', () => {
  const d = divisaoCessao({ valor: 12345.67, percentual_cedido: 50, honorarios_percentual: 40 });
  assert.deepEqual(d.percentuais, { honorarios: 40, cessionario: 30, cedente: 30 });
  const { total, honorarios, cessionario, cedente } = d.valores;
  assert.equal(Math.round((honorarios + cessionario + cedente) * 100), Math.round(total * 100));
  assert.equal(honorarios, 4938.27);
});

test('divisão sem valor devolve só os percentuais; percentual fora de 0 a 100 devolve nulo', () => {
  assert.equal(divisaoCessao({ percentual_cedido: 100, honorarios_percentual: 30 }).valores, null);
  assert.equal(divisaoCessao({ percentual_cedido: 120 }), null);
  assert.equal(divisaoCessao({ honorarios_percentual: 'abc' }), null);
});

test('leitores: percentual, data e link', () => {
  assert.equal(lerPercentual('45,5%'), 45.5);
  assert.equal(lerPercentual(''), null);
  assert.equal(lerPercentual(101), false);
  assert.equal(lerData('2026-12-01'), '2026-12-01');
  assert.equal(lerData('2026-02-30'), false);
  assert.equal(lerData('01/12/2026'), false);
  assert.equal(lerLink('https://drive.google.com/file/d/abc/view'), 'https://drive.google.com/file/d/abc/view');
  assert.equal(lerLink('http://exemplo.com/x'), false);
  assert.equal(lerLink('javascript:alert(1)'), false);
  assert.equal(lerLink('  '), null);
});

test('criar: nome obrigatório e padrões do escritório', () => {
  assert.equal(lerCessao({}, { criando: true }).erro, 'Nome do cessionário é obrigatório.');
  const { dados } = lerCessao({ cessionario_nome: '  Fulana de Tal ', valor_face: '1.234,56' }, { criando: true });
  assert.equal(dados.cessionario_nome, 'Fulana de Tal');
  assert.equal(dados.valor_face, 1234.56);
  assert.equal(dados.percentual_cedido, 100);
  assert.equal(dados.honorarios_percentual, 45);
  assert.equal(dados.habilitacao, 'pendente');
  assert.equal(dados.instrumento_link, null);
  assert.equal(dados.recebido_em, null);
});

test('criar: recusa valores, percentuais, habilitação e link inválidos', () => {
  const base = { cessionario_nome: 'Fulana' };
  assert.match(lerCessao({ ...base, valor_face: 'abc' }, { criando: true }).erro, /Valor de face inválido/);
  assert.match(lerCessao({ ...base, percentual_cedido: 0 }, { criando: true }).erro, /maior que zero/);
  assert.match(lerCessao({ ...base, honorarios_percentual: 150 }, { criando: true }).erro, /honorários inválido/);
  assert.match(lerCessao({ ...base, habilitacao: 'feita' }, { criando: true }).erro, /habilitação inválida/);
  assert.match(lerCessao({ ...base, instrumento_link: 'drive' }, { criando: true }).erro, /Link do instrumento inválido/);
});

test('editar: só os campos enviados; vazio limpa; nome não pode ficar em branco', () => {
  const { dados } = lerCessao({ habilitacao: 'protocolada', recebido_em: '', recebido_valor: null });
  assert.deepEqual(dados, { habilitacao: 'protocolada', recebido_em: null, recebido_valor: null });
  assert.equal(lerCessao({ cessionario_nome: ' ' }).erro, 'Nome do cessionário é obrigatório.');
  assert.deepEqual(lerCessao({}).dados, {});
});

test('quitada quando há data de recebimento', () => {
  assert.equal(cessaoQuitada({ recebido_em: '2026-12-01' }), true);
  assert.equal(cessaoQuitada({ recebido_em: null }), false);
});

test('cessão de 100%: a sobra do cedente é zero, nunca zero negativo', () => {
  const d = divisaoCessao({ valor: 16218.82 });
  assert.ok(Object.is(d.valores.cedente, 0));
  assert.ok(Object.is(d.percentuais.cedente, 0));
});
