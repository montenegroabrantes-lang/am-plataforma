import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chaveNome, padraoBusca, estimar, vinculoParaResposta, validarLinhaCarga, faixaPrazo, melhorContato, enteParaResposta } from './campanha.js';
import { permissaoNecessaria } from '../routes/acervoExterno.js';
import { ENTES_INICIAIS } from '../db/migracoes/campanha.js';

const HOJE = new Date(Date.UTC(2026, 11, 4)); // dez/2026 → janela jan/2022 a dez/2026
const PB = { codigo: 'PB-ESTADO', uf: 'PB', nome: 'Estado da Paraíba', prazo_meses: 24, teto_rpv: '16210.00', teto_conferido: true, lei_conferida: true, lei: 'Lei 13.532/2024' };
const JP = { codigo: 'PB-JOAO-PESSOA', uf: 'PB', nome: 'Município de João Pessoa', prazo_meses: null, teto_rpv: null, teto_conferido: false, lei_conferida: false };
const AL = { codigo: 'AL-ESTADO', uf: 'AL', nome: 'Estado de Alagoas', prazo_meses: 24, teto_rpv: '8475.55', teto_conferido: true, lei_conferida: true };

test('chave do nome igual à das skills (sem acento, maiúsculas, só letras)', () => {
  assert.equal(chaveNome("  José  d'Ávila-Conceição "), 'JOSE D AVILA CONCEICAO');
  assert.equal(padraoBusca('maria silva'), 'MARIA%SILVA%');
  assert.equal(padraoBusca('  '), null);
});

test('ativo desde 2019: conta só os 60 meses não prescritos', () => {
  const e = estimar({ situacao: 'ativo', inicio: '2019-01-01', remuneracao: 4000 }, PB, HOJE);
  assert.equal(e.periodo_considerado.meses, 60);
  assert.equal(e.periodo_considerado.de, '01/2022');
  assert.equal(e.valor, 4000 * 60 * 0.06);
  assert.equal(e.faixa_min, 12000); // 14.400 × 0,85 = 12.240 → 12.000
  assert.equal(e.faixa_max, 19000); // 14.400 × 1,30 = 18.720 → 19.000
  assert.equal(e.rpv, 'perto do teto de RPV');
  assert.match(e.aviso, /indicativa/);
});

test('desligado: conta até a saída; saída antiga = provavelmente prescrito', () => {
  const e = estimar({ situacao: 'desligado', inicio: '2020-03-01', saida: '2023-04-01', remuneracao: 2000 }, PB, HOJE);
  assert.equal(e.periodo_considerado.meses, 16); // jan/2022 a abr/2023
  assert.equal(e.rpv, 'cabe em RPV');
  const p = estimar({ situacao: 'desligado', inicio: '2015-01-01', saida: '2021-06-01', remuneracao: 2000 }, PB, HOJE);
  assert.equal(p.periodo_considerado.meses, 0);
  assert.match(p.rpv, /prescrito/);
});

test('teto não conferido nunca vira valor presumido', () => {
  const e = estimar({ situacao: 'ativo', inicio: '2023-01-01', remuneracao: 3000 }, JP, HOJE);
  assert.equal(e.teto_rpv, null);
  assert.equal(e.rpv, 'teto de RPV não conferido');
  assert.equal(e.remuneracao_limite_rpv, null);
  assert.equal(enteParaResposta(JP).teto_situacao, 'não conferido');
});

test('sem datas nem remuneração (Alagoas): mínimo do critério e salário mínimo, com aviso', () => {
  const e = estimar({ meses_minimo: 25 }, AL, HOJE);
  assert.equal(e.periodo_considerado.meses, 25);
  assert.match(e.periodo_considerado.metodo, /critério da lista/);
  assert.equal(e.remuneracao_usada, 1621);
  assert.match(e.remuneracao_fonte, /salário mínimo/);
  assert.match(e.rpv, /^cabe em RPV \(com o salário mínimo/);
  assert.equal(e.remuneracao_limite_rpv, Math.round((8475.55 / (25 * 0.06 * 1.3)) * 100) / 100);
});

test('remuneração de referência do ente substitui o salário mínimo', () => {
  const e = estimar({ meses_minimo: 25 }, { ...AL, remuneracao_referencia: '3000' }, HOJE);
  assert.equal(e.remuneracao_usada, 3000);
  assert.equal(e.remuneracao_fonte, 'remuneração de referência do ente');
});

test('sem período: sem estimativa', () => {
  const e = estimar({ situacao: 'ativo', remuneracao: 3000 }, PB, HOJE);
  assert.equal(e.valor, null);
  assert.match(e.rpv, /falta o período/);
});

test('SAGRES: início = primeiro mês visto; meses medidos limitam a contagem', () => {
  const e = estimar({ situacao: 'desligado', inicio: '2022-03-01', saida: '2023-12-01', meses_vinculo: 10, inicio_e_primeiro_visto: true, remuneracao: 1500 }, JP, HOJE);
  assert.equal(e.periodo_considerado.meses, 10);
});

test('júnior não vê remuneração nem valores', () => {
  const v = { situacao: 'ativo', inicio: '2019-01-01', remuneracao: '4000', remuneracao_fonte: 'folha', contato: 'com contato' };
  const j = vinculoParaResposta(v, PB, { master: false, hoje: HOJE });
  assert.equal(j.remuneracao, undefined);
  assert.equal(j.estimativa.valor, undefined);
  const m = vinculoParaResposta(v, PB, { master: true, hoje: HOJE });
  assert.equal(m.remuneracao, 4000);
  assert.equal(m.estimativa.valor, 14400);
});

test('faixa em relação ao prazo legal e melhor contato', () => {
  assert.equal(faixaPrazo({ meses_vinculo: 30 }, PB), '30 meses: acima do prazo legal (24)');
  assert.equal(faixaPrazo({ meses_vinculo: 30 }, JP), '30 meses (prazo legal não conferido)');
  assert.equal(faixaPrazo({ faixa_lista: 'acima de 48 meses' }, PB), 'acima de 48 meses');
  assert.equal(melhorContato(['não enviado', 'com contato', null]), 'com contato');
});

test('carga: valida ente, meses e situação; não aceita data fora de AAAA-MM', () => {
  const validos = new Set(['PB-ESTADO']);
  const l = validarLinhaCarga({ nome: 'Ana Souza', ente: 'PB-ESTADO', cargo: 'Professor', inicio: '2019-01', situacao: 'ativo', remuneracao: 3847.97, enviado: true, contato: 'com contato' }, validos);
  assert.equal(l.chave, 'ANA SOUZA');
  assert.equal(l.inicio, '2019-01-01');
  assert.equal(l.cargo_chave, 'PROFESSOR');
  assert.throws(() => validarLinhaCarga({ nome: 'Ana', ente: 'XX-NADA' }, validos), /Ente desconhecido/);
  assert.throws(() => validarLinhaCarga({ nome: 'Ana', ente: 'PB-ESTADO', inicio: '01/2019' }, validos), /AAAA-MM/);
  assert.throws(() => validarLinhaCarga({ nome: 'Ana', ente: 'PB-ESTADO', situacao: 'saiu' }, validos), /situacao/);
  assert.throws(() => validarLinhaCarga({ nome: '', ente: 'PB-ESTADO' }, validos), /sem nome/);
});

test('chave do acervo: leitura e carga da campanha liberadas só nas rotas certas', () => {
  assert.equal(permissaoNecessaria('GET', '/campanha/pessoas'), 'acervo_leitura');
  assert.equal(permissaoNecessaria('GET', '/campanha/pessoas/55555555-5555-4555-8555-555555555555'), 'acervo_leitura');
  assert.equal(permissaoNecessaria('GET', '/campanha/resumo'), 'acervo_leitura');
  assert.equal(permissaoNecessaria('POST', '/campanha/carga'), 'acervo_edicao');
  assert.equal(permissaoNecessaria('POST', '/campanha/carga/concluir'), 'acervo_edicao');
  assert.equal(permissaoNecessaria('PATCH', '/campanha/entes/PB-JOAO-PESSOA'), 'acervo_edicao');
  assert.equal(permissaoNecessaria('DELETE', '/campanha/pessoas'), null);
  assert.equal(permissaoNecessaria('GET', '/campanha/outra'), null);
});

test('entes iniciais: teto só com valor quando conferido', () => {
  assert.equal(ENTES_INICIAIS.length, 11);
  for (const e of ENTES_INICIAIS) {
    const [codigo, , , , , , , , teto, , conferido] = e;
    assert.equal(conferido, teto !== null, codigo);
  }
});
