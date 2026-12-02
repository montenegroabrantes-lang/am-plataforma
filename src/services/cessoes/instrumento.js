// Parte 6 (01/12/2026): "Dados para o instrumento". Junta o que o Sistema AM já sabe da cessão para colar
// no Claude e gerar o Instrumento Particular de Cessão de Direitos Creditórios (skill
// `cessao-direitos-creditorios`). O sistema não gera o .docx: aponta o que falta (RG, endereço, qualificação
// do cessionário, CNPJ do devedor) e manda conferir a fase nos autos, como a skill exige.

// Situações em que ainda não há sentença: o que se cede é direito litigioso (adaptação A da skill).
const SEM_SENTENCA = new Set(['em_conhecimento', 'aguardando_contestacao', 'citacao', 'contestacao_apresentada', 'impugnacao_contestacao',
  'impugnada_contestacao', 'manifestacao_provas', 'concluso_para_sentenca', 'concluso_sentenca', 'concluso']);

export function faseDoCredito({ situacao = null, temPrecatorio = false } = {}) {
  if (temPrecatorio) return { chave: 'reconhecido', texto: 'crédito reconhecido (há precatório) — conferir nos autos' };
  if (!situacao) return { chave: 'conferir', texto: 'fase não informada no sistema — conferir nos autos se há sentença' };
  if (SEM_SENTENCA.has(situacao)) return { chave: 'litigioso', texto: 'sem sentença no sistema — direito litigioso (adaptação A da skill) — conferir nos autos' };
  return { chave: 'reconhecido', texto: 'crédito reconhecido pela situação do processo — conferir nos autos' };
}

const pct = v => `${Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`;
const moeda = v => `R$ ${Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const data = v => { const s = String(v || '').slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s.split('-').reverse().join('/') : ''; };
const limpo = v => String(v ?? '').replace(/\s+/g, ' ').trim();

// Texto pronto para colar, e a lista do que falta. Nada aqui é inventado: o que o sistema não tem sai como "a completar".
export function dadosInstrumento({ cessao, processo = null, cliente = null, precatorio = null } = {}) {
  const faltando = [];
  const falta = (rotulo) => { faltando.push(rotulo); return 'a completar'; };

  const cedenteNome = limpo(cliente?.nome || precatorio?.credor_nome) || falta('nome do cedente');
  const cedenteCpf = limpo(cliente?.cpf) || falta('CPF do cedente');
  faltando.push('nacionalidade, RG e endereço do cedente');
  const cessionarioDoc = limpo(cessao?.cessionario_documento) || falta('CPF/CNPJ do cessionário');
  faltando.push('qualificação completa do cessionário (nas cessões anteriores no Drive)');
  const numero = limpo(processo?.numero || precatorio?.numero_origem) || falta('número do processo');
  const juizo = limpo(processo?.vara) || falta('juízo/vara');
  const devedor = limpo(processo?.polo_passivo || precatorio?.devedor) || falta('ente devedor');
  faltando.push('CNPJ do ente devedor');
  const valorPago = cessao?.valor_cessao ? moeda(cessao.valor_cessao) : falta('valor pago ao cedente');
  const fase = faseDoCredito({ situacao: processo?.situacao_atual || null, temPrecatorio: Boolean(precatorio?.numero) });

  const linhas = [
    'Gerar o Instrumento Particular de Cessão de Direitos Creditórios (skill cessao-direitos-creditorios) com estes dados do Sistema AM:',
    '',
    `CEDENTE: ${cedenteNome} — CPF ${cedenteCpf}${limpo(cliente?.cargo) ? ` — profissão/cargo: ${limpo(cliente.cargo)}` : ''}`,
    '  a completar: nacionalidade, RG e endereço (procuração e documentos na pasta do cliente no Drive)',
    `CESSIONÁRIO(A): ${limpo(cessao?.cessionario_nome)} — CPF/CNPJ ${cessionarioDoc}`,
    '  a completar: qualificação completa (pegar nas cessões anteriores no Drive; não escrever de memória)',
    `PROCESSO: ${numero} — juízo: ${juizo}`,
    `ENTE DEVEDOR: ${devedor} — CNPJ: a completar`,
    precatorio?.numero ? `PRECATÓRIO NO TJPB: ${limpo(precatorio.numero)}` : null,
    `FASE: ${fase.texto}`,
    `PERCENTUAL CEDIDO: ${pct(cessao?.percentual_cedido ?? 100)}`,
    `HONORÁRIOS RESSALVADOS: ${pct(cessao?.honorarios_percentual ?? 45)} (conferir no contrato de honorários do cliente)`,
    `VALOR PAGO AO CEDENTE: ${valorPago}`,
    `DATA DA CESSÃO: ${data(cessao?.data_cessao) || 'a definir (padrão: data da assinatura)'}`,
    cliente?.drive_pasta_url ? `PASTA DO CLIENTE NO DRIVE: ${limpo(cliente.drive_pasta_url)}` : null,
  ].filter(l => l !== null);
  return { texto: linhas.join('\n'), faltando, fase: fase.chave };
}
