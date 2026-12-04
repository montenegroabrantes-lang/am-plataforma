// Autorização dos elegíveis ao re-protocolo: o Master escolhe quem volta para a fila e só então nasce a
// tarefa (fila "Re-protocolo", como um ciclo aceito). A elegibilidade é recalculada aqui, na hora: o que
// a tela mostrou minutos antes não vale como prova. Dependências entram por parâmetro para os testes.

export const AUTORIZAVEIS = ['cancelado', 'sem_sugestao'];
export const LIMITE_AUTORIZACAO = 200;

const chave = (i) => `${i.cliente_produto_id}|${String(i.ciclo_inicio).slice(0, 10)}`;

// Prazo escalonado: `porSemana` casos por semana a partir da data inicial, mais antigo primeiro.
export function prazoEscalonado(prazoInicial, posicao, porSemana) {
  const d = new Date(`${prazoInicial}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Math.floor(posicao / porSemana) * 7);
  return d.toISOString().slice(0, 10);
}

// pedidos: [{ cliente_produto_id, ciclo_inicio }]. Devolve { criadas, recusadas: [{...pedido, motivo}], ids }.
export async function autorizarElegiveis({
  pedidos, atribuidoA, prazoInicial, porSemana = 10, usuarioId = null, podeVerRestrito = false,
  levantar, banco, resolverDemanda, vinculoUnico, exigeConfirmacao = false,
}) {
  const atual = await levantar({ podeVerRestrito, limite: 100000, comIds: true });
  const porChave = new Map((atual.itens || []).map(i => [chave(i), i]));
  const vistos = new Set();
  const aceitos = [], recusadas = [];
  for (const p of pedidos) {
    const k = chave(p);
    if (vistos.has(k)) continue;
    vistos.add(k);
    const item = porChave.get(k);
    if (!item) recusadas.push({ ...p, motivo: 'Não está mais elegível (o período ou a fila mudou).' });
    else if (!AUTORIZAVEIS.includes(item.situacao)) recusadas.push({ ...p, motivo: 'Tarefa concluída sem processo: conferir antes.' });
    else if (item.cadastro_contraditorio) recusadas.push({ ...p, motivo: 'Cadastro diz vínculo ativo e registra data de fim: corrigir o vínculo antes.' });
    else aceitos.push(item);
  }
  aceitos.sort((a, b) => a.ciclo_inicio.localeCompare(b.ciclo_inicio));

  const ids = [];
  for (const item of aceitos) {
    // Dois cliques ou duas pessoas ao mesmo tempo: confere de novo logo antes de gravar.
    const aberta = await banco.queryOne(
      `SELECT id FROM tarefas WHERE cliente_produto_id = $1 AND tipo = 'protocolar' AND status NOT IN ('concluida','cancelada') LIMIT 1`,
      [item.cliente_produto_id]);
    if (aberta) { recusadas.push({ cliente_produto_id: item.cliente_produto_id, ciclo_inicio: item.ciclo_inicio, motivo: 'Já tem tarefa de protocolo aberta.' }); continue; }

    const vinculo = item.vinculo_encerrado ? null : await vinculoUnico(item.cliente_id);
    const demandaId = await resolverDemanda({
      clienteId: item.cliente_id, produtoId: item.produto_id, clienteVinculoId: vinculo?.id || null, periodoInicio: item.ciclo_inicio,
    });
    // Com a confirmação obrigatória ligada, a tarefa nasce em "Novos ciclos" e segue o aceite de sempre.
    const direto = !exigeConfirmacao;
    const prefixo = (direto ? 'Re-protocolo' : 'Novo ciclo') + (item.vinculo_encerrado ? ' (vínculo encerrado — revisar período)' : '');
    const [nova] = await banco.query(
      `INSERT INTO tarefas (cliente_produto_id, tipo, subtipo, descricao, urgencia, status, ciclo_inicio, atribuido_a, prazo_data, cliente_vinculo_id, demanda_id, validado_por)
       VALUES ($1, 'protocolar', $2, $3, $4, 'pendente', $5::date, $6, $7::date, $8, $9, $10) RETURNING id`,
      [item.cliente_produto_id, direto ? 'ciclo_aceito' : 'ciclo', `${prefixo} — ${item.tese} — ${item.cliente}`,
        direto ? 'ALTO' : 'MEDIO', item.ciclo_inicio, direto ? atribuidoA : null,
        direto ? prazoEscalonado(prazoInicial, ids.length, porSemana) : null, vinculo?.id || null, demandaId, direto ? usuarioId : null]);
    ids.push(nova.id);
  }
  return { criadas: ids.length, ids, recusadas, em_novos_ciclos: exigeConfirmacao };
}
