// Fila simples de tarefas (reformulação da aba Tarefas, etapa 1). Tudo puro, só leitura.
// Três abas (Para fazer, Aguardando, Feitas), grupos por momento e UMA ação principal por tarefa.
// Assinatura, confirmação de protocolo e diligência são feitas aqui mesmo (etapa 2). Os fluxos com
// formulário grande (protocolo com número, cadastro do cliente e petição) continuam na tela completa:
// aqui a ação deles é um link para lá.

const ESPERA = {
  aguardando_validacao: 'Aguardando validação',
  aguardando_protocolo: 'Aguardando protocolo',
  aguardando_retorno: 'Aguardando retorno',
  bloqueada: 'Aguardando o cadastro do cliente',
};
export const GRUPOS = ['Atrasadas', 'Hoje', 'Esta semana', 'Depois', 'Sem prazo'];
const SIMPLES = new Set(['geral', 'prazo', 'prazo_pagamento']);

export function abaDaTarefa(t) {
  if (t.status === 'concluida') return 'feitas';
  return ESPERA[t.status] ? 'aguardando' : 'fazer';
}

// `dias` = prazo menos hoje (dia de Brasília), calculado no banco; null = sem prazo.
export function grupoDoPrazo(dias) {
  if (dias === null || dias === undefined) return 'Sem prazo';
  if (dias < 0) return 'Atrasadas';
  if (dias === 0) return 'Hoje';
  return dias <= 7 ? 'Esta semana' : 'Depois';
}

export function textoDoPrazo(dias, prazo) {
  if (dias === null || dias === undefined) return 'Sem prazo';
  if (dias < -1) return `Venceu há ${-dias} dias`;
  if (dias === -1) return 'Venceu ontem';
  if (dias === 0) return 'Hoje';
  if (dias === 1) return 'Amanhã';
  const [, m, d] = String(prazo || '').split('-');
  return d && m ? `${d}/${m}` : `Em ${dias} dias`;
}

export function origemDaTarefa(t) {
  if (t.publicacao_id) return 'Publicação';
  if (t.onboarding_id) return 'Contrato';
  if (t.processo_id) return 'Processo';
  return 'Manual';
}

const telaCompleta = (visao, t) => {
  const q = new URLSearchParams({ visao });
  const busca = t.cliente_nome || t.processo_numero;
  if (busca) q.set('busca', busca);
  return `/tarefas?${q}`;
};

// Ação principal. `concluir` e `validar` gravam "concluida" (só Master); `entregar` manda para
// validação (Júnior); `link` abre o fluxo próprio na tela completa.
export function acaoDaTarefa(t, { master }) {
  if (t.status === 'concluida') return null;
  if (t.status === 'bloqueada') return null;
  // Peça assinada: o Master confirma o protocolo aqui mesmo; quem quiser agendar a diligência junto usa a tela completa.
  if (t.status === 'aguardando_protocolo') {
    if (t.tipo === 'assinatura') return master ? { tipo: 'confirmar_protocolo', rotulo: 'Confirmar protocolo' } : null;
    return { tipo: 'link', rotulo: 'Confirmar protocolo', link: telaCompleta('peticoes', t) };
  }
  if (t.tipo === 'protocolar') return { tipo: 'link', rotulo: 'Informar número', link: telaCompleta(t.ciclo_inicio ? 'reprotocolo' : 'protocolar_inicial', t) };
  if (t.tipo === 'cadastro_cliente') return { tipo: 'link', rotulo: 'Cadastrar cliente', link: telaCompleta('protocolar_inicial', t) };
  if (t.tipo === 'assinatura') return master ? { tipo: 'assinar', rotulo: 'Assinei no PJe' } : null;
  if (t.tipo === 'demanda') return { tipo: 'link', rotulo: 'Abrir a petição', link: telaCompleta('peticoes', t) };
  if (t.tipo === 'diligencia') return t.status === 'aguardando_retorno' ? { tipo: 'diligencia', rotulo: 'Registrar retorno' } : { tipo: 'diligencia', rotulo: 'Registrar resultado' };
  if (t.status === 'aguardando_validacao') return master ? { tipo: 'validar', rotulo: 'Validar' } : null;
  if (t.status === 'aguardando_retorno') return null;
  if (!SIMPLES.has(t.tipo)) return { tipo: 'link', rotulo: 'Abrir', link: telaCompleta('equipe', t) };
  return master ? { tipo: 'concluir', rotulo: 'Concluir' } : { tipo: 'entregar', rotulo: 'Marcar como feita' };
}

function item(t, { master, comResponsavel }) {
  const dias = t.dias === null || t.dias === undefined ? null : Number(t.dias);
  const aba = abaDaTarefa(t);
  return {
    id: t.id,
    aba,
    grupo: aba === 'fazer' ? grupoDoPrazo(dias) : null,
    titulo: t.descricao || 'Tarefa',
    sub: [t.cliente_nome, t.processo_numero].filter(Boolean).join(' · '),
    prazo: aba === 'feitas' ? 'Concluída' : (ESPERA[t.status] || textoDoPrazo(dias, t.prazo)),
    atrasada: aba === 'fazer' && dias !== null && dias < 0,
    origem: origemDaTarefa(t),
    responsavel_id: t.atribuido_a || null,
    responsavel: comResponsavel ? (t.responsavel_nome || 'Sem responsável') : null,
    sem_responsavel: !t.atribuido_a,
    devolvida: t.status === 'devolvida' ? (t.observacao_devolucao || 'Devolvida para ajuste') : null,
    detalhe: [t.instrucao, t.observacao].filter(Boolean).join('\n') || null,
    tese: t.produto_nome || null,
    processo_id: t.processo_id || null,
    acao: acaoDaTarefa(t, { master }),
  };
}

// `abertas` e `feitas` vêm do banco já no escopo certo. `pessoa` (id ou 'sem') filtra só a lista:
// o resumo por pessoa continua com todos, para o seletor não sumir.
export function montarFila({ abertas = [], feitas = [], master = false, escritorio = false, pessoa = null }) {
  const opcoes = { master, comResponsavel: escritorio };
  const todos = abertas.map(t => item(t, opcoes));
  const daPessoa = (i) => !pessoa || (pessoa === 'sem' ? i.sem_responsavel : i.responsavel_id === pessoa);

  let pessoas = null;
  if (escritorio) {
    const mapa = new Map();
    for (const [n, t] of abertas.entries()) {
      const i = todos[n];
      if (i.aba !== 'fazer') continue;
      const chave = t.atribuido_a || 'sem';
      const p = mapa.get(chave) || { id: chave, nome: t.atribuido_a ? (t.responsavel_nome || 'Sem nome') : 'Sem responsável', abertas: 0, atrasadas: 0 };
      p.abertas += 1;
      if (i.atrasada) p.atrasadas += 1;
      mapa.set(chave, p);
    }
    pessoas = [...mapa.values()].sort((a, b) => (a.id === 'sem') - (b.id === 'sem') || a.nome.localeCompare(b.nome, 'pt-BR'));
  }

  const visiveis = todos.filter(daPessoa);
  const fazer = visiveis.filter(i => i.aba === 'fazer');
  return {
    fazer: GRUPOS.map(nome => ({ nome, itens: fazer.filter(i => i.grupo === nome) })).filter(g => g.itens.length),
    aguardando: visiveis.filter(i => i.aba === 'aguardando'),
    feitas: feitas.map(t => item(t, opcoes)).filter(daPessoa),
    totais: { fazer: fazer.length, aguardando: visiveis.filter(i => i.aba === 'aguardando').length, atrasadas: fazer.filter(i => i.atrasada).length },
    pessoas,
    sem_responsavel: escritorio ? todos.filter(i => i.aba === 'fazer' && i.sem_responsavel).length : 0,
  };
}
