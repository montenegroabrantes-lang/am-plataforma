import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dadosInstrumento, faseDoCredito } from './instrumento.js';

const cessao = { cessionario_nome: 'FULANA DE TAL', cessionario_documento: '000.000.000-00', percentual_cedido: '100.00', honorarios_percentual: '45.00', valor_cessao: '5750', data_cessao: '2026-12-01T00:00:00.000Z' };

test('fase: precatório e situações com sentença contam como reconhecido; sem sentença, litigioso', () => {
  assert.equal(faseDoCredito({ temPrecatorio: true }).chave, 'reconhecido');
  assert.equal(faseDoCredito({ situacao: 'em_conhecimento' }).chave, 'litigioso');
  assert.equal(faseDoCredito({ situacao: 'cumprimento_sentenca' }).chave, 'reconhecido');
  assert.equal(faseDoCredito({}).chave, 'conferir');
});

test('dados do processo: texto pronto, com o que falta marcado e sem inventar', () => {
  const r = dadosInstrumento({ cessao, processo: { numero: '0847428-59.2023.8.15.2001', vara: '2º Juizado Especial da Fazenda Pública', polo_passivo: 'Estado da Paraíba', situacao_atual: 'rpv_expedida' },
    cliente: { nome: 'MARIA EXEMPLO', cpf: '111.111.111-11', cargo: 'Professora', drive_pasta_url: 'https://drive.google.com/x' } });
  assert.match(r.texto, /^Gerar o Instrumento Particular de Cessão de Direitos Creditórios \(skill cessao-direitos-creditorios\)/);
  assert.match(r.texto, /CEDENTE: MARIA EXEMPLO — CPF 111\.111\.111-11 — profissão\/cargo: Professora/);
  assert.match(r.texto, /CESSIONÁRIO\(A\): FULANA DE TAL — CPF\/CNPJ 000\.000\.000-00/);
  assert.match(r.texto, /PROCESSO: 0847428-59\.2023\.8\.15\.2001 — juízo: 2º Juizado/);
  assert.match(r.texto, /ENTE DEVEDOR: Estado da Paraíba — CNPJ: a completar/);
  assert.match(r.texto, /PERCENTUAL CEDIDO: 100%/);
  assert.match(r.texto, /HONORÁRIOS RESSALVADOS: 45%/);
  assert.match(r.texto, /VALOR PAGO AO CEDENTE: R\$ 5\.750,00/);
  assert.match(r.texto, /DATA DA CESSÃO: 01\/12\/2026/);
  assert.match(r.texto, /PASTA DO CLIENTE NO DRIVE: https:\/\/drive\.google\.com\/x/);
  assert.equal(r.fase, 'reconhecido');
  assert.ok(r.faltando.includes('CNPJ do ente devedor'));
  assert.ok(!r.faltando.includes('CPF do cedente'));
});

test('ficha de precatório sem processo: usa credor e devedor da ficha; o que não há fica "a completar"', () => {
  const r = dadosInstrumento({ cessao: { cessionario_nome: 'X', percentual_cedido: 50 }, precatorio: { numero: '0812345-67.2026.8.15.0000', credor_nome: 'JOÃO', devedor: 'Município de João Pessoa' } });
  assert.match(r.texto, /CEDENTE: JOÃO — CPF a completar/);
  assert.match(r.texto, /PROCESSO: a completar — juízo: a completar/);
  assert.match(r.texto, /PRECATÓRIO NO TJPB: 0812345-67\.2026\.8\.15\.0000/);
  assert.match(r.texto, /PERCENTUAL CEDIDO: 50%/);
  assert.match(r.texto, /VALOR PAGO AO CEDENTE: a completar/);
  assert.match(r.texto, /DATA DA CESSÃO: a definir/);
  assert.equal(r.fase, 'reconhecido');
  for (const f of ['CPF do cedente', 'CPF/CNPJ do cessionário', 'número do processo', 'juízo/vara', 'valor pago ao cedente']) assert.ok(r.faltando.includes(f), f);
});
