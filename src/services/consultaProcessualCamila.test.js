import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analisarAndamentos, resumirProcesso, montarTextoCliente, escolherProcesso, nomeConfere,
  identificarClienteParaCamila, consultarProcessoParaCamila,
} from './consultaProcessualCamila.js';

const mov = (data, texto) => ({ data_movimentacao: `${data}T12:00:00Z`, texto });
const proc = (extra = {}) => ({ id: 'p1', numero: '0821303-20.2024.8.15.2001', tribunal: 'TJPB', status: 'ativo', sync_status: 'erro_sync', situacao_atual: null, ...extra });

test('fase mais avançada alcançada pelos andamentos', () => {
  const a = analisarAndamentos([
    mov('2026-01-10', 'Distribuído por sorteio'),
    mov('2026-02-10', 'Juntada de Petição de contestação'),
    mov('2026-03-10', 'Conclusos para julgamento'),
  ]);
  assert.equal(a.fase, 'concluso_sentenca');
});

test('procedente e procedente em parte podem ser informados', () => {
  const r1 = resumirProcesso(proc(), [mov('2026-05-01', 'Conclusos para julgamento'), mov('2026-06-01', 'Julgado procedente o pedido')]);
  assert.equal(r1.encaminhar, false);
  assert.match(r1.etapa, /julgado procedente$/);
  assert.match(montarTextoCliente({ nome: 'ANA', resumo: { ...r1, ultimoAndamentoEm: '01/06/2026' } }), /^Ana, sou Clara, assistente da Abrantes & Montenegro\. O seu processo já tem sentença, com o pedido julgado procedente\./);
  const r2 = resumirProcesso(proc(), [mov('2026-06-01', 'Procedência em Parte')]);
  assert.match(r2.etapa, /procedente em parte/);
});

test('improcedência, extinção sem mérito e resultado de recurso vão para a equipe jurídica', () => {
  assert.equal(resumirProcesso(proc(), [mov('2026-06-01', 'Improcedência')]).motivo, 'resultado_sentenca');
  assert.equal(resumirProcesso(proc(), [mov('2026-06-01', 'Julgado improcedente o pedido')]).encaminhar, true);
  assert.equal(resumirProcesso(proc(), [mov('2026-06-01', 'Perempção, litispendência ou coisa julgada')]).encaminhar, true);
  const recurso = resumirProcesso(proc(), [mov('2026-06-01', 'Procedência'), mov('2026-07-01', 'Juntada de Petição de recurso inominado'), mov('2026-09-01', 'Não-Provimento')]);
  assert.equal(recurso.motivo, 'resultado_recurso');
});

test('pagamento e arquivamento vão para a equipe; desarquivamento reabre', () => {
  assert.equal(resumirProcesso(proc(), [mov('2026-06-01', 'Expedição de precatório/rpv')]).motivo, 'pagamento');
  assert.equal(resumirProcesso(proc(), [mov('2026-06-01', 'Documento — Alvará')]).motivo, 'pagamento');
  assert.equal(resumirProcesso(proc(), [mov('2026-06-01', 'Arquivado Definitivamente')]).motivo, 'arquivamento');
  const reaberto = resumirProcesso(proc(), [mov('2026-06-01', 'Arquivamento'), mov('2026-07-01', 'Desarquivamento'), mov('2026-07-02', 'Evoluída a classe de PROCEDIMENTO DO JUIZADO para CUMPRIMENTO DE SENTENÇA')]);
  assert.equal(reaberto.encaminhar, false);
  assert.match(reaberto.etapa, /cumprimento de sentença/);
  // "Levantamento da Suspensão" não é pagamento
  assert.notEqual(resumirProcesso(proc(), [mov('2026-06-01', 'Cumprimento de Levantamento da Suspensão')]).motivo, 'pagamento');
});

test('andamento depois do arquivamento reabre (caso 7aa3a374)', () => {
  const r = resumirProcesso(proc({ situacao_atual: 'cumprimento_sentenca' }), [
    mov('2025-10-18', 'Extinção da execução ou do cumprimento da sentença'),
    mov('2025-10-18', 'Arquivamento'),
    mov('2025-10-21', 'Publicação'),
    mov('2026-03-02', 'Trânsito em julgado'),
    mov('2026-04-12', 'Expedição de precatório/rpv'),
    mov('2026-10-22', 'Juntada de Petição de petição'),
  ]);
  assert.equal(r.motivo, 'pagamento', 'RPV expedida e sem pagamento: equipe jurídica, não arquivamento');
  // só publicação depois do arquivamento: continua arquivado
  assert.equal(resumirProcesso(proc(), [mov('2026-01-01', 'Arquivado Definitivamente'), mov('2026-01-05', 'Publicação')]).motivo, 'arquivamento');
});

test('cumprimento de sentença e trânsito em julgado', () => {
  const r = resumirProcesso(proc(), [mov('2025-01-01', 'Procedência'), mov('2025-03-01', 'Trânsito em julgado')]);
  assert.match(r.etapa, /definitiva/);
  assert.equal(r.ultimoAndamentoEm, '01/03/2025');
});

test('sem andamento ou tribunal desatualizado vai para a equipe', () => {
  assert.equal(resumirProcesso(proc(), []).motivo, 'sem_andamentos');
  assert.equal(resumirProcesso(proc({ tribunal: 'TRF1' }), [mov('2026-06-01', 'Distribuído por sorteio')]).motivo, 'andamentos_desatualizados');
  assert.equal(resumirProcesso(proc({ tribunal: 'TRF3', sync_status: 'ok' }), [mov('2026-06-01', 'Distribuído por sorteio')]).encaminhar, false);
});

test('situação cadastrada à mão complementa os andamentos', () => {
  const r = resumirProcesso(proc({ situacao_atual: 'cumprimento_sentenca' }), [mov('2026-06-01', 'Ato ordinatório')]);
  assert.match(r.etapa, /cumprimento/);
  assert.equal(resumirProcesso(proc({ situacao_atual: 'em_rpv' }), [mov('2026-06-01', 'Ato ordinatório')]).motivo, 'pagamento');
  assert.equal(resumirProcesso(proc({ situacao_atual: 'sentenca_proferida' }), [mov('2026-06-01', 'Ato ordinatório')]).motivo, 'resultado_sentenca');
});

test('texto ao cliente: Fazenda Pública, sem valor, sem exclamação, convite aos outros processos', () => {
  const texto = montarTextoCliente({ nome: 'MARIA EROCLEIDE ARRUDA', outrosProcessos: 3,
    resumo: { numero: '0861312-58.2023.8.15.2001', etapa: 'está com o juiz para a sentença, antes da resposta da Fazenda Pública', ultimoAndamentoEm: '29/05/2026' } });
  assert.match(texto, /^Maria, sou Clara/);
  assert.match(texto, /Fazenda Pública/);
  assert.match(texto, /O seu processo mais antigo em andamento está com o juiz/);
  assert.doesNotMatch(texto, /\d{7}-\d{2}/);
  assert.doesNotMatch(texto, /!|R\$|senhor|Munic|Estado/i);
});

test('escolhe o ativo mais antigo, ou o número indicado', () => {
  const lista = [
    { numero: '0828914-53.2026.8.15.2001', status: 'ativo', data_distribuicao: '2026-03-01' },
    { numero: '0861312-58.2023.8.15.2001', status: 'ativo', data_distribuicao: '2023-10-01' },
    { numero: '0800001-00.2020.8.15.2001', status: 'arquivado', data_distribuicao: '2020-01-01' },
  ];
  assert.equal(escolherProcesso(lista).processo.numero, '0861312-58.2023.8.15.2001');
  assert.equal(escolherProcesso(lista).totalAtivos, 2);
  // sem data de distribuição: vale o ano do número, não a data de importação
  const semData = [
    { numero: '0818548-52.2026.8.15.2001', status: 'ativo', criado_em: '2025-01-01' },
    { numero: '0802266-07.2024.8.15.2001', status: 'ativo', criado_em: '2026-09-01' },
  ];
  assert.equal(escolherProcesso(semData).processo.numero, '0802266-07.2024.8.15.2001');
  assert.equal(escolherProcesso(lista, '0828914-53').processo.numero, '0828914-53.2026.8.15.2001');
  assert.equal(escolherProcesso(lista, '0999999-00').processo, null);
});

test('nome confere com o cadastro', () => {
  assert.equal(nomeConfere('Maria Erocleide Ramalho', 'MARIA EROCLEIDE ARRUDA RAMALHO DE OLIVEIRA'), true);
  assert.equal(nomeConfere('Maria', 'MARIA EROCLEIDE'), false);
  assert.equal(nomeConfere('Joana Erocleide', 'MARIA EROCLEIDE'), false);
});

function bancoFalso({ cliente, processos = [], movs = [] }) {
  const updates = [];
  return {
    updates,
    async queryOne() { return cliente; },
    async query(sql, params) {
      if (/^\s*UPDATE clientes/.test(sql)) { updates.push(params); return []; }
      if (/digisac_contact_id = \$1/.test(sql)) return cliente && cliente.digisac_contact_id === params[0] ? [cliente] : [];
      if (/FROM clientes/.test(sql)) return cliente ? [cliente] : [];
      if (/FROM processos/.test(sql)) return processos;
      if (/FROM movimentacoes/.test(sql)) return movs;
      return [];
    },
  };
}

test('identificação por CPF + nome grava o vínculo só em campo vazio', async () => {
  const banco = bancoFalso({
    cliente: { id: 'c1234567-x', nome: 'MARIA EROCLEIDE ARRUDA', whatsapp: null, digisac_contact_id: null, cpf: '12345678901' },
    processos: [proc({ data_distribuicao: '2024-01-01' })], movs: [mov('2026-06-01', 'Conclusos para julgamento')],
  });
  const r = await identificarClienteParaCamila({ cpf: '123.456.789-01', nome: 'Maria Erocleide', contactId: 'ctt1', telefone: '5583999990000' }, banco);
  assert.equal(r.encontrado, true);
  assert.equal(r.vinculoGravado, true);
  assert.deepEqual(banco.updates[0], ['c1234567-x', 'ctt1', '5583999990000']);
  assert.match(r.texto, /com o juiz para a sentença/);

  const errado = await identificarClienteParaCamila({ cpf: '12345678901', nome: 'Joana Silva' }, banco);
  assert.equal(errado.encontrado, false);
  assert.equal((await identificarClienteParaCamila({ cpf: '123', nome: 'Maria Erocleide' }, banco)).motivo, 'cpf_invalido');
});

test('identificação só pelo CPF (sem nome) encontra o cliente', async () => {
  const banco = bancoFalso({
    cliente: { id: 'c1234567-x', nome: 'MARIA EROCLEIDE ARRUDA', whatsapp: null, digisac_contact_id: null, cpf: '12345678901' },
    processos: [proc({ data_distribuicao: '2024-01-01' })], movs: [mov('2026-06-01', 'Conclusos para julgamento')],
  });
  const r = await identificarClienteParaCamila({ cpf: '123.456.789-01', contactId: 'ctt1', telefone: '5583999990000' }, banco);
  assert.equal(r.encontrado, true);
  assert.equal(r.vinculoGravado, true);
  assert.deepEqual(banco.updates[0], ['c1234567-x', 'ctt1', '5583999990000']);
});

test('pula o mais antigo quando já está arquivado ou com a execução extinta', async () => {
  const p1 = proc({ id: 'antigo', numero: '0802266-07.2024.8.15.2001' });
  const p2 = proc({ id: 'novo', numero: '0818548-52.2026.8.15.2001' });
  const movs = { antigo: [mov('2025-07-31', 'Extinção da execução ou do cumprimento da sentença')], novo: [mov('2026-10-20', 'Conclusos para julgamento')] };
  const banco = { async query(sql, params) {
    if (/FROM processos/.test(sql)) return [p2, p1];
    if (/FROM movimentacoes/.test(sql)) return movs[params[0]];
    return [];
  } };
  const { consultaParaCliente } = await import('./consultaProcessualCamila.js');
  const r = await consultaParaCliente({ id: 'c', nome: 'ELIZETE' }, null, banco);
  assert.equal(r.numero, '0818548-52.2026.8.15.2001');
  assert.equal(r.encaminhar, false);
  assert.match(r.texto, /O seu processo está com o juiz/);
  assert.doesNotMatch(r.texto, /0818548/);
  // indicado pelo cliente, vale o indicado mesmo encerrado (vai para a equipe)
  const r2 = await consultaParaCliente({ id: 'c', nome: 'ELIZETE' }, '0802266-07', banco);
  assert.equal(r2.motivo, 'execucao_extinta');
});

test('consulta pelo contato do Digisac', async () => {
  const banco = bancoFalso({ cliente: { id: 'c1', nome: 'ELIZETE MARTINS', digisac_contact_id: 'a87e' },
    processos: [proc()], movs: [mov('2026-06-01', 'Expedição de precatório/rpv')] });
  const r = await consultarProcessoParaCamila({ contactId: 'a87e' }, banco);
  assert.equal(r.encontrado, true);
  assert.equal(r.encaminhar, true);
  assert.equal(r.motivo, 'pagamento');
  assert.equal(r.encaminhar, true);
  assert.match(r.texto, /está na fase de pagamento\. Os detalhes dessa etapa são tratados diretamente pela nossa equipe jurídica, que fará contato com você\.$/);
  assert.equal((await consultarProcessoParaCamila({ contactId: 'outro' }, banco)).encontrado, false);
});

test('etapa não reconhecida: texto geral aprovado, sem encaminhar à equipe', () => {
  const movs = [
    { data_movimentacao: '2026-10-01T12:00:00Z', texto: 'Juntada de Petição de petição' },
    { data_movimentacao: '2026-10-20T12:00:00Z', texto: 'Publicado Expediente em 20/10/2026.' },
    { data_movimentacao: '2026-11-05T12:00:00Z', texto: 'Decurso de Prazo' },
  ];
  const resumo = resumirProcesso({ numero: '0800000-00.2025.8.15.2001', tribunal: 'TJPB', situacao_atual: null }, movs, Date.parse('2026-12-02T12:00:00Z'));
  assert.equal(resumo.encaminhar, false);
  assert.equal(resumo.etapa, 'está em andamento e segue o curso normal');
  assert.equal(montarTextoCliente({ nome: 'MARIA DA SILVA', resumo }),
    'Maria, sou Clara, assistente da Abrantes & Montenegro. O seu processo está em andamento e segue o curso normal. O último andamento registrado é de 05/11/2026. Qualquer novidade, avisamos por aqui.');
});

test('etapa não reconhecida não abre exceção para pagamento, arquivamento, sentença sem resultado ou tribunal desatualizado', () => {
  const rotina = { data_movimentacao: '2026-10-01T12:00:00Z', texto: 'Juntada de Petição de petição' };
  const base = { numero: '0800000-00.2025.8.15.2001', tribunal: 'TJPB', situacao_atual: null };
  assert.equal(resumirProcesso(base, [rotina, { data_movimentacao: '2026-10-02T12:00:00Z', texto: 'Expedição de RPV' }]).motivo, 'pagamento');
  assert.equal(resumirProcesso(base, [rotina, { data_movimentacao: '2026-10-02T12:00:00Z', texto: 'Arquivado definitivamente' }]).motivo, 'arquivamento');
  assert.equal(resumirProcesso({ ...base, situacao_atual: 'sentenca_proferida' }, [rotina]).motivo, 'resultado_sentenca');
  assert.equal(resumirProcesso({ ...base, tribunal: 'TJPE', sync_status: 'erro' }, [rotina]).motivo, 'andamentos_desatualizados');
  assert.equal(resumirProcesso(base, []).motivo, 'sem_andamentos');
});

test('texto geral só vale com andamento nos últimos 90 dias; mais antigo recebe o texto próprio (04/12/2026)', () => {
  const base = { numero: '0800000-00.2025.8.15.2001', tribunal: 'TJPB', situacao_atual: null };
  const rotina = [{ data_movimentacao: '2026-07-01T12:00:00Z', texto: 'Juntada de Petição de petição' }];
  const antigo = resumirProcesso(base, rotina, Date.parse('2026-12-02T12:00:00Z'));
  assert.equal(antigo.encaminhar, false);
  assert.equal(antigo.motivo, 'andamento_antigo');
  assert.match(antigo.etapa, /sem movimentação recente/);
  assert.equal(resumirProcesso(base, rotina, Date.parse('2026-09-29T11:00:00Z')).encaminhar, false, '90 dias ainda vale');
  // Etapa reconhecida não entra na regra: a frase da etapa continua valendo.
  const citado = [{ data_movimentacao: '2026-07-01T12:00:00Z', texto: 'Expedição de citação' }];
  assert.equal(resumirProcesso(base, citado, Date.parse('2026-12-02T12:00:00Z')).encaminhar, false);
});

test('"Definitivo" sozinho é arquivamento; trânsito, encaminhamento e redistribuição não reabrem (03/12/2026)', () => {
  const r = resumirProcesso(proc(), [mov('2024-06-01', 'Contestação'), mov('2024-06-17', 'Definitivo'), mov('2024-06-17', 'Trânsito em julgado'),
    mov('2024-06-18', 'Decorrido prazo de Estado da Paraiba'), mov('2026-02-07', 'Processo Encaminhado'), mov('2026-03-01', 'Redistribuição — sorteio')]);
  assert.equal(r.motivo, 'arquivamento');
  const reaberto = resumirProcesso(proc(), [mov('2026-05-27', 'Definitivo'), mov('2026-09-21', 'Desarquivamento'), mov('2026-11-05', 'Evoluída a classe de X para CUMPRIMENTO DE SENTENÇA')]);
  assert.equal(reaberto.fase, 'cumprimento');
  const peticao = resumirProcesso(proc(), [mov('2025-01-01', 'Contestação'), mov('2026-01-01', 'Definitivo'), mov('2026-02-01', 'Petição — Petição (outras)')]);
  assert.notEqual(peticao.motivo, 'arquivamento');
  // remessa e baixa do 2º grau não arquivam o processo de origem
  assert.notEqual(resumirProcesso(proc(), [mov('2026-03-19', 'Remessa — por julgamento definitivo do recurso'), mov('2026-03-19', 'Baixa Definitiva')]).motivo, 'arquivamento');
});

test('"Definitivo" em processo com fase de pagamento continua com a equipe', () => {
  assert.equal(resumirProcesso(proc(), [mov('2026-01-01', 'Juntada de RPV'), mov('2026-02-01', 'Definitivo')]).motivo, 'pagamento');
  assert.equal(resumirProcesso(proc(), [mov('2026-02-01', 'Definitivo'), mov('2026-02-01', 'Documento — Alvará')]).motivo, 'pagamento');
});

test('desistência e trânsito sem procedência vão para a equipe (03/12/2026)', () => {
  assert.equal(resumirProcesso(proc(), [mov('2024-05-01', 'Contestação'), mov('2024-06-28', 'Desistência')]).motivo, 'resultado_sentenca');
  const d = resumirProcesso(proc(), [mov('2024-06-28', 'Desistência'), mov('2024-09-25', 'Definitivo'), mov('2024-09-25', 'Petição — Petição (outras)'), mov('2024-09-26', 'Trânsito em julgado')]);
  assert.equal(d.encaminhar, true);
  assert.equal(resumirProcesso(proc(), [mov('2024-03-08', 'Ausência do autor à audiência'), mov('2025-10-14', 'Trânsito em julgado')]).motivo, 'resultado_sentenca');
  const ok = resumirProcesso(proc(), [mov('2024-03-08', 'Procedência em Parte'), mov('2025-10-14', 'Trânsito em julgado')]);
  assert.equal(ok.encaminhar, false);
  assert.match(ok.etapa, /decisão definitiva/);
  const cump = resumirProcesso(proc(), [mov('2024-03-08', 'Desistência'), mov('2025-10-14', 'Evoluída a classe de X para CUMPRIMENTO DE SENTENÇA')]);
  assert.equal(cump.encaminhar, false);
});

test('textos aprovados em 04/12/2026: sem andamentos, andamento antigo, recurso julgado e pagamento', () => {
  const agora = new Date('2026-12-04T12:00:00Z').getTime();
  const sem = resumirProcesso(proc({ tribunal: 'TJPE', sync_status: 'aguardando_primeira_captura' }), []);
  assert.equal(sem.encaminhar, false);
  assert.equal(montarTextoCliente({ nome: 'MARIA SILVA', resumo: sem }),
    'Maria, sou Clara, assistente da Abrantes & Montenegro. O seu processo já foi protocolado e aguarda os primeiros andamentos do juízo. Qualquer novidade, avisamos por aqui.');
  const antigo = resumirProcesso(proc(), [mov('2026-07-01', 'Conclusão — para decisão')], agora);
  assert.equal(antigo.encaminhar, false);
  assert.equal(montarTextoCliente({ nome: 'MARIA SILVA', resumo: antigo }),
    'Maria, sou Clara, assistente da Abrantes & Montenegro. O seu processo aguarda a análise do juiz, sem movimentação recente. Nossa equipe acompanha de perto. O último andamento registrado é de 01/07/2026. Qualquer novidade, avisamos por aqui.');
  const recurso = resumirProcesso(proc(), [mov('2026-01-01', 'Procedência'), mov('2026-03-01', 'Apelação'), mov('2026-06-01', 'Não-Provimento')]);
  assert.equal(recurso.encaminhar, true);
  assert.equal(recurso.motivo, 'resultado_recurso');
  assert.equal(montarTextoCliente({ nome: 'MARIA SILVA', resumo: recurso, outrosProcessos: 1 }),
    'Maria, sou Clara, assistente da Abrantes & Montenegro. O recurso do seu processo mais antigo em andamento já foi julgado, e nossa equipe jurídica fará contato para apresentar o resultado e os próximos passos.');
  const pag = resumirProcesso(proc(), [mov('2026-06-01', 'Expedição de precatório/rpv')]);
  assert.equal(pag.encaminhar, true);
  const textoPag = montarTextoCliente({ nome: 'MARIA SILVA', resumo: pag });
  assert.equal(textoPag, 'Maria, sou Clara, assistente da Abrantes & Montenegro. O seu processo está na fase de pagamento. Os detalhes dessa etapa são tratados diretamente pela nossa equipe jurídica, que fará contato com você.');
  assert.doesNotMatch(textoPag, /\d/);
  // Arquivamento, execução extinta e sentença desfavorável seguem sem texto.
  assert.equal(resumirProcesso(proc(), [mov('2026-06-01', 'Improcedência')]).etapa, null);
  assert.equal(resumirProcesso(proc(), [mov('2026-06-01', 'Arquivado Definitivamente')]).etapa, null);
});
