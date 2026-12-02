import { test } from 'node:test';
import assert from 'node:assert/strict';
import { montarQuadro, cartaoDoLead, cartaoDoFechamento, LIMITES_DIAS } from './quadro.js';

const agora = new Date('2026-11-25T12:00:00Z');
const ha = dias => new Date(agora - dias * 86_400_000).toISOString();

test('lead: só entra da proposta em diante, sem desfecho e sem fechamento ativo', () => {
  assert.equal(cartaoDoLead({ contact_id: 1, etapa: 'simulou' }, agora), null);
  assert.equal(cartaoDoLead({ contact_id: 1, etapa: 'perdido' }, agora), null);
  assert.equal(cartaoDoLead({ etapa: 'proposta_enviada' }, agora), null);
  assert.equal(cartaoDoLead({ contact_id: 1, etapa: 'assinado', onboarding: { status: 'protocolo_pendente' } }, agora), null);
  assert.equal(cartaoDoLead({ contact_id: 1, etapa: 'assinado', onboarding: { status: 'cancelado' } }, agora).coluna, 'ativar');
});

test('lead: dias contam do último contato; atraso pelo limite da coluna; link para a estimativa', () => {
  const c = cartaoDoLead({ contact_id: 'a b', nome: 'Maria', etapa: 'proposta_enviada', valor: 100, proposta_enviada_em: ha(20), ultima_cliente_em: ha(6), ultima_equipe_em: ha(9) }, agora);
  assert.deepEqual([c.coluna, c.dias, c.atrasado, c.limite_dias], ['proposta', 6, true, LIMITES_DIAS.proposta]);
  assert.equal(c.link, '/estimativas?aba=leads&lead=a%20b');
  assert.equal(cartaoDoLead({ contact_id: 1, etapa: 'proposta_enviada', proposta_enviada_em: ha(5) }, agora).atrasado, false);
  assert.equal(cartaoDoLead({ contact_id: 1, etapa: 'contrato_enviado' }, agora).dias, null);
  assert.equal(cartaoDoLead({ contact_id: 1, etapa: 'documentos_completos' }, agora).proximo_passo, 'Preparar o contrato');
  assert.equal(cartaoDoLead({ contact_id: 1, etapa: 'contrato_enviado', aguardando_nossa_resposta: true }, agora).proximo_passo, 'Responder o cliente');
});

test('fechamento: cadastro conta do fechamento e leva à ficha', () => {
  const c = cartaoDoFechamento({ id: 'o1', status: 'cadastro_pendente', nome: 'José', fechado_em: ha(60), responsavel_cadastro_nome: 'Ana' }, [], agora);
  assert.deepEqual([c.coluna, c.dias, c.atrasado, c.responsavel, c.link], ['cadastro', 60, true, 'Ana', '/onboardings/o1']);
  assert.equal(cartaoDoFechamento({ id: 'x', status: 'cancelado' }, [], agora), null);
});

test('fechamento: protocolo conta do cadastro concluído e avisa o que já está no Drive', () => {
  const tarefas = [
    { tipo: 'cadastro_cliente', status: 'concluida', concluida_em: ha(10) },
    { tipo: 'protocolar', status: 'concluida' },
    { tipo: 'protocolar', status: 'pendente', drive_protocolo_detectado_em: ha(1) },
    { tipo: 'protocolar', status: 'cancelada' },
  ];
  const c = cartaoDoFechamento({ id: 'o2', status: 'protocolo_pendente', cliente_nome: 'JOSÉ', fechado_em: ha(40), responsavel_protocolo_nome: 'Bia' }, tarefas, agora);
  assert.deepEqual([c.dias, c.atrasado, c.responsavel], [10, true, 'Bia']);
  assert.equal(c.detalhe, '1 de 2 ações protocoladas · 1 já no Drive, falta o número');
  assert.equal(c.proximo_passo, 'Informar o número do processo');
  assert.equal(c.link, '/tarefas?onboarding_id=o2&tipo=protocolar');
});

test('quadro: oito colunas na ordem, mais parados primeiro, contagem de atrasados', () => {
  const q = montarQuadro({
    agora,
    leads: [{ contact_id: 1, etapa: 'proposta_enviada', proposta_enviada_em: ha(2) }, { contact_id: 2, etapa: 'entregue_manual', entregue_em: ha(9) }, { contact_id: 3, etapa: 'abordado' }],
    fechamentos: [{ id: 'o1', status: 'cadastro_pendente', fechado_em: ha(1) }, { id: 'o2', status: 'concluido', atualizado_em: ha(3) }],
    tarefas: [{ onboarding_id: 'o1', tipo: 'protocolar', status: 'bloqueada' }],
  });
  assert.deepEqual(q.map(c => [c.id, c.total, c.atrasados]), [['proposta', 2, 1], ['documentos', 0, 0], ['contrato', 0, 0], ['ativar', 0, 0], ['cadastro', 1, 0], ['inicial', 0, 0], ['protocolo', 0, 0], ['concluido', 1, 0]]);
  assert.deepEqual(q[0].cartoes.map(c => c.dias), [9, 2]);
  assert.equal(q[7].cartoes[0].atrasado, false);
});

test('proposta sem contato há mais de 30 dias sai do quadro e é contada à parte; outras colunas não têm corte', () => {
  const q = montarQuadro({ agora, leads: [
    { contact_id: 1, etapa: 'proposta_enviada', proposta_enviada_em: ha(31) },
    { contact_id: 2, etapa: 'proposta_enviada', proposta_enviada_em: ha(90), ultima_cliente_em: ha(30) },
    { contact_id: 3, etapa: 'contrato_enviado', ultima_equipe_em: ha(200) },
  ] });
  assert.deepEqual([q[0].total, q[0].fora_do_quadro, q[0].corte_dias], [1, 1, 30]);
  assert.equal(q[0].cartoes[0].id, 'lead:2');
  assert.equal(q[2].total, 1);
  assert.equal(q[2].fora_do_quadro, undefined);
});

test('inicial: só quando a pasta foi lida e não tem peça; sem leitura, peça pronta ou protocolo iniciado fica em Protocolo', () => {
  const t = [{ tipo: 'cadastro_cliente', status: 'concluida', concluida_em: ha(10) }, { tipo: 'protocolar', status: 'pendente' }];
  const o = { id: 'o', status: 'protocolo_pendente', fechado_em: ha(40), inicial_verificada_em: ha(0), inicial_total: 0 };
  const c = cartaoDoFechamento(o, t, agora);
  assert.deepEqual([c.coluna, c.dias, c.limite_dias, c.atrasado, c.proximo_passo, c.link],
    ['inicial', 10, null, false, 'Preparar a inicial', '/tarefas?onboarding_id=o&tipo=protocolar']);
  assert.equal(cartaoDoFechamento({ ...o, inicial_verificada_em: null }, t, agora).coluna, 'protocolo');
  const pronta = cartaoDoFechamento({ ...o, inicial_total: 2, inicial_pronta_em: ha(3) }, t, agora);
  assert.deepEqual([pronta.coluna, pronta.dias, pronta.detalhe], ['protocolo', 3, '0 de 1 ações protocoladas · 2 iniciais na pasta']);
  assert.equal(cartaoDoFechamento(o, [...t, { tipo: 'protocolar', status: 'concluida' }], agora).coluna, 'protocolo');
  assert.equal(cartaoDoFechamento(o, [{ ...t[1], drive_protocolo_detectado_em: ha(1) }], agora).coluna, 'protocolo');
  assert.equal(cartaoDoFechamento(o, [], agora).coluna, 'protocolo');
  assert.equal(cartaoDoFechamento({ ...o, status: 'cadastro_pendente' }, t, agora).coluna, 'cadastro');
});
