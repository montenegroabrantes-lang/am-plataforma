// Servidor MCP do AM — expõe como ferramentas as rotas de /api/acervo e, desde 28/09/2026, o
// levantamento de re-protocolo (/api/reprotocolo, somente leitura) e, desde 09/10/2026, o contato
// com clientes por WhatsApp (/api/comunicacao) e, desde 30/11/2026, o relatório diário do
// atendimento da Camila (/api/atendimento, somente leitura).
// Stateless: uma instância de servidor e transporte por requisição.
// As ferramentas chamam a própria API por HTTP local com o MESMO token, reaproveitando
// validação, perfil (apenasMaster), escopo OAuth (exigirEscopo), visibilidade e auditoria já
// implementados nas rotas — nenhuma regra de acesso é reimplementada aqui.
import { Router } from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { autenticar } from '../middleware/auth.js';
import { urlHttpsOuNulo } from '../utils/validacao.js';
import { somenteBearer } from '../middleware/somenteBearer.js';
import { autenticarChaveExterna, ehChaveExterna } from '../routes/chavesApi.js';

export const mcpRouter = Router();

const BASE = `http://127.0.0.1:${process.env.PORT || 3001}/api`;

// Chave de integração do acervo (26/11/2026): o /mcp também aceita `Bearer am_live_…` com a
// permissão acervo_leitura ou acervo_edicao. Nesse modo as ferramentas chamam
// /api/integracoes/v1/acervo (acervoExterno.js decide o que a chave alcança: sem Drive, prazos,
// protocolos, contexto do processo nem registros restritos) e as ferramentas de fora do acervo
// nem aparecem na lista.
export const FORA_DA_CHAVE = new Set([
  'consultar_processo_peca', 'cumprir_prazo', 'registrar_protocolo_inicial',
  'salvar_documento_drive', 'preparar_protocolo', 'salvar_peca_drive',
  'levantamento_reprotocolo', 'conferir_vinculo_oficial',
  'localizar_cliente', 'enviar_whatsapp_cliente', 'relatorio_atendimento',
]);
const MSG_FORA_DA_CHAVE = 'A chave de integração do acervo só alcança teses, peças, precedentes e o restante do acervo jurídico.';

async function chamar(metodo, caminho, token, corpo) {
  let url = `${BASE}${caminho}`;
  let auth = { Authorization: `Bearer ${token}` };
  if (ehChaveExterna(token)) {
    if (!/^\/acervo(\/|\?|$)/.test(caminho)) return { status: 403, dados: { ok: false, erro: MSG_FORA_DA_CHAVE } };
    url = `${BASE}/integracoes/v1/acervo${caminho.slice('/acervo'.length) || '/'}`;
    auth = { 'X-AM-API-Key': token };
  }
  const r = await fetch(url, {
    method: metodo,
    headers: { 'Content-Type': 'application/json', ...auth },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const texto = await r.text();
  let dados; try { dados = JSON.parse(texto); } catch { dados = { ok: false, erro: 'resposta-invalida', corpo: texto.slice(0, 500) }; }
  return { status: r.status, dados };
}

const saida = ({ status, dados }) => ({
  content: [{ type: 'text', text: JSON.stringify({ http: status, ...dados }, null, 2) }],
  isError: status >= 400,
});

// Para respostas grandes (re-protocolo): tira só o que não carrega informação — null e listas
// vazias; false e 0 ficam (ex.: pasta_drive_vinculada:false, meses_mais_5_anos:0 importam).
export function enxugar(valor) {
  if (Array.isArray(valor)) return valor.map(enxugar);
  if (valor && typeof valor === 'object') {
    const limpo = {};
    for (const [k, v] of Object.entries(valor)) {
      if (v === null || v === undefined || (Array.isArray(v) && v.length === 0)) continue;
      limpo[k] = enxugar(v);
    }
    return limpo;
  }
  return valor;
}

const saidaCompacta = ({ status, dados }) => ({
  content: [{ type: 'text', text: JSON.stringify(enxugar({ http: status, ...dados })) }],
  isError: status >= 400,
});

const qs = o => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.append(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

// S-23: links gravados no acervo só https:// (a rota do acervo também confere e devolve 422).
// Nos campos opcionais, texto vazio segue valendo como "sem link".
const urlHttpsObrigatoria = z.string().url().refine(v => urlHttpsOuNulo(v) !== null, { message: 'Use um endereço que comece com https://' });
const urlHttpsOpcional = z.string().refine(v => v.trim() === '' || urlHttpsOuNulo(v) !== null, { message: 'Use um endereço que comece com https://' }).optional();

const ENTES = ['municipio-joao-pessoa','estado-paraiba','municipio-outro-pb','estado-pernambuco','estado-espirito-santo','uniao','inss','alpb','particular','outro'];
const INSTANCIAS = ['1grau','2grau','turma-recursal','stj','stf','tre-pb','tse','administrativo'];
const RESULTADOS = ['pendente','procedente','parcialmente-procedente','improcedente','provido','parcialmente-provido','desprovido','nao-conhecido','extinto-sem-merito','acordo','desistencia'];
const TIPOS = ['inicial','emenda-inicial','impugnacao-contestacao','especificacao-provas','recurso-inominado','contrarrazoes','embargos-declaracao','apelacao','agravo','recurso-especial','recurso-extraordinario','memorial','cumprimento-sentenca','alvara','precatorio','cessao-credito','peticao-diversa'];

function construirServidor(token) {
  const s = new McpServer({ name: 'acervo-am-advogados', version: '1.19.0' });
  if (ehChaveExterna(token)) {
    // Modo chave: ferramentas de fora do acervo não são registradas (chamar() também as recusa).
    const registrar = s.registerTool.bind(s);
    s.registerTool = (nome, ...resto) => (FORA_DA_CHAVE.has(nome) ? undefined : registrar(nome, ...resto));
  }

  s.registerTool('listar_teses', {
    title: 'Listar teses do acervo',
    description: 'Lista os slugs de tese válidos do acervo do escritório, com a tese-mãe (variante → mãe), a situação (ativa, em_risco, suspensa, superada, com o motivo) e a skill da tese. Consulte antes de criar peça ou precedente para não usar slug inexistente, e antes de redigir para ver se a tese está em risco.',
    inputSchema: {},
  }, async () => saida(await chamar('GET', '/acervo/teses', token)));

  s.registerTool('buscar_acervo', {
    title: 'Buscar no acervo',
    description: 'Consulta peças e precedentes já produzidos pelo escritório, por tese, ente, tribunal, instância e resultado. Para redigir, chame ANTES contexto_redacao (âncoras, argumentos aprovados e defesas da Fazenda naquele ente e juízo); use esta para procurar peças e precedentes específicos.',
    inputSchema: {
      q: z.string().optional().describe('Busca textual em título, processo, cliente, órgão e fundamento'),
      tese: z.string().optional(),
      ente: z.enum(ENTES).optional(),
      tribunal: z.string().optional(),
      instancia: z.enum(INSTANCIAS).optional(),
      resultado: z.enum(RESULTADOS).optional(),
      aba: z.enum(['todos','pecas','precedentes','organizacao']).optional(),
      limite: z.number().int().min(1).max(200).optional(),
    },
  }, async a => saida(await chamar('GET', `/acervo/${qs(a)}`, token)));

  s.registerTool('criar_peca', {
    title: 'Registrar peça no acervo',
    description: 'Registra uma peça processual protocolada. Use ao concluir e protocolar qualquer peça. Em peça de '
      + 'mérito (inicial, impugnação, recursos, contrarrazões, embargos, memorial) informe os argumentos usados e os '
      + 'precedentes citados (ids de contexto_redacao ou listar_argumentos): sem argumentos a peça é registrada com '
      + 'aviso e fica na curadoria do painel, fora da estatística de êxito por argumento.',
    inputSchema: {
      teses: z.array(z.string()).min(1).describe('Slugs de tese; ao menos um'),
      titulo: z.string(),
      tipo_peca: z.enum(TIPOS),
      ente: z.enum(ENTES),
      ente_detalhe: z.string().optional().describe('Obrigatório quando ente = municipio-outro-pb'),
      instancia: z.enum(INSTANCIAS),
      processo_id: z.string().uuid().optional(),
      processo_numero: z.string().optional().describe('Número CNJ; se o processo existir no AM, a peça é ligada a ele e ao cliente automaticamente'),
      cliente_id: z.string().uuid().optional(),
      cliente_nome: z.string().optional(),
      tribunal: z.string().optional(),
      orgao_julgador: z.string().optional(),
      relator: z.string().optional(),
      data_protocolo: z.string().optional().describe('AAAA-MM-DD'),
      drive_file_id: z.string().optional(),
      drive_url: urlHttpsOpcional,
      resultado: z.enum(RESULTADOS).optional(),
      resumo: z.string().optional(),
      modelo_aprovado: z.boolean().optional(),
      argumentos: z.array(z.string().uuid()).max(200).optional().describe('ids dos argumentos usados (fundamentos e respostas às defesas da Fazenda)'),
      precedentes: z.array(z.string().uuid()).max(200).optional().describe('ids dos precedentes citados'),
    },
  }, async a => saida(await chamar('POST', '/acervo/pecas', token, a)));



  s.registerTool('atualizar_resultado_peca', {
    title: 'Atualizar resultado da peça',
    description: 'Registra o desfecho de uma peça já cadastrada. Use ao saber o resultado do julgamento.',
    inputSchema: {
      id: z.string().uuid(),
      resultado: z.enum(RESULTADOS),
      resumo: z.string().optional(),
    },
  }, async ({ id, ...b }) => saida(await chamar('PATCH', `/acervo/pecas/${id}/resultado`, token, b)));

  // ── Fecho da peça: atualizar o AM depois do protocolo (com confirmação do usuário). ──

  s.registerTool('consultar_processo_peca', {
    title: 'Consultar processo da peça (prazos e protocolo)',
    description: 'SÓ LEITURA. Use ao concluir uma peça, antes de qualquer atualização no AM. Com o número CNJ, devolve o '
      + 'processo no AM (cliente, tese) e os PRAZOS ABERTOS dele (tarefas de prazo). Sem processo no AM (inicial recém-'
      + 'protocolada), informe cliente_id: devolve as TAREFAS DE PROTOCOLO abertas do cliente e os vínculos ativos. '
      + 'Mostre ao usuário o que encontrou e pergunte qual prazo a peça cumpre (ou qual protocolo concluir) antes de '
      + 'chamar cumprir_prazo ou registrar_protocolo_inicial.',
    inputSchema: {
      numero: z.string().max(40).optional().describe('Número CNJ, com ou sem pontuação'),
      cliente_id: z.string().uuid().optional().describe('Cliente, quando o processo ainda não existe no AM'),
      cliente_nome: z.string().max(120).optional().describe('Sem cliente_id: nome do cliente; com mais de um resultado, '
        + 'a resposta lista clientes_encontrados — confirme com o usuário e consulte de novo com o cliente_id'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async a => saidaCompacta(await chamar('GET', `/acervo/contexto-processo${qs(a)}`, token)));

  s.registerTool('cumprir_prazo', {
    title: 'Marcar prazo como cumprido',
    description: 'Conclui UMA tarefa de prazo (id devolvido por consultar_processo_peca) porque a peça foi protocolada. '
      + 'SÓ chame depois que o usuário confirmar, na conversa, qual prazo a peça cumpre; nunca escolha sozinho entre '
      + 'vários prazos. Informe peca_id (devolvido por criar_peca) para registrar a ligação. Fica na auditoria.',
    inputSchema: {
      tarefa_id: z.string().uuid(),
      peca_id: z.string().uuid().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ tarefa_id, ...b }) => saida(await chamar('POST', `/acervo/prazos/${tarefa_id}/cumprir`, token, b)));

  s.registerTool('registrar_protocolo_inicial', {
    title: 'Registrar protocolo da inicial (cria o processo no AM)',
    description: 'Inicial protocolada no PJe: conclui a tarefa de protocolo do cliente (id devolvido por '
      + 'consultar_processo_peca) com o número CNJ e cria o processo no AM, já com cliente, tese, polo passivo e tribunal '
      + '(deduzido do número). Mesma regra da tela de Tarefas: exige periodo_fim (AAAA-MM, fim do período pedido na '
      + 'inicial) e, se o cliente tiver mais de um vínculo ativo, vinculo_id. SÓ chame depois que o usuário confirmar '
      + 'a tarefa, o número e o período. Se o cliente não tiver tarefa de protocolo aberta, não crie nada: avise o '
      + 'usuário para cadastrar o processo pela tela Processos.',
    inputSchema: {
      tarefa_id: z.string().uuid(),
      numero_processo: z.string().regex(/^\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}$/).describe('CNJ com pontuação: 0000000-00.0000.0.00.0000'),
      periodo_fim: z.string().regex(/^\d{4}-\d{2}$/).describe('AAAA-MM'),
      periodo_inicio: z.string().regex(/^\d{4}-\d{2}$/).optional().describe('AAAA-MM'),
      vinculo_id: z.string().uuid().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ tarefa_id, ...b }) => saida(await chamar('POST', `/acervo/protocolos/${tarefa_id}/concluir`, token, b)));

  s.registerTool('criar_precedente', {
    title: 'Registrar precedente',
    description: 'Registra acórdão, sentença ou decisão no acervo de precedentes. Use ao obter decisão favorável ou ao localizar julgado reaproveitável. O campo ratio deve trazer a razão de decidir em uma a três linhas.',
    inputSchema: {
      teses: z.array(z.string()).min(1),
      orgao: z.string(),
      instancia: z.enum(INSTANCIAS),
      data_julgamento: z.string().describe('AAAA-MM-DD'),
      ratio: z.string(),
      resultado: z.enum(RESULTADOS),
      favoravel: z.boolean(),
      processo_id: z.string().uuid().optional(),
      processo_numero: z.string().optional().describe('Número CNJ; se o processo existir no AM, a peça é ligada a ele e ao cliente automaticamente'),
      tribunal: z.string().optional(),
      relator: z.string().optional(),
      ente: z.enum(ENTES).optional(),
      ementa: z.string().optional(),
      vinculante: z.boolean().optional(),
      fonte_primaria_url: urlHttpsOpcional,
      drive_file_id: z.string().optional(),
      drive_url: urlHttpsOpcional,
    },
  }, async a => saida(await chamar('POST', '/acervo/precedentes', token, a)));

  s.registerTool('conferir_precedente', {
    title: 'Conferir precedente',
    description: 'Marca um precedente como conferido, exigindo a URL da fonte primária. Só use depois de ter lido a ementa na fonte.',
    inputSchema: {
      id: z.string().uuid(),
      fonte_primaria_url: urlHttpsObrigatoria,
    },
  }, async ({ id, fonte_primaria_url }) => saida(await chamar('PATCH', `/acervo/precedentes/${id}/conferir`, token, { fonte_primaria_url })));

  // ── Camada de conhecimento (24/11/2026): teses em árvore, argumentos (defesa da Fazenda × resposta),
  // edição de peça e precedente, arquivamento e impacto. Mesmas rotas da chave externa do acervo. ──

  const STATUS_TESE = ['ativa', 'em_risco', 'suspensa', 'superada'];
  const TIPOS_ARGUMENTO = ['fundamento', 'defesa_fazenda', 'resposta', 'preliminar', 'calculo'];
  const STATUS_ARGUMENTO = ['em_teste', 'aprovado', 'abandonado'];
  const RESULTADOS_PEDIDO = ['pendente', 'a-confirmar', 'deferido', 'parcialmente-deferido', 'indeferido', 'prejudicado', 'nao-apreciado'];
  const escrita = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  const leitura = { readOnlyHint: true, openWorldHint: false };

  s.registerTool('criar_tese', {
    title: 'Criar tese no catálogo do acervo',
    description: 'Cria uma tese nova no catálogo. O slug é a identidade e não muda depois. Para variante (ex.: FGTS de um '
      + 'Estado), informe tese_mae; peça de variante deve levar também a tese-mãe. Confira em listar_teses se já não existe.',
    inputSchema: {
      slug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(80).describe('minúsculas, números e hífen'),
      label: z.string().min(1).max(200),
      tese_mae: z.string().optional().describe('slug da tese-mãe'),
      status: z.enum(STATUS_TESE).optional(),
      status_motivo: z.string().max(2000).optional().describe('Obrigatório se status ≠ ativa'),
      skill_slug: z.string().max(120).optional().describe('Skill que redige a peça desta tese'),
      drive_folder_id: z.string().optional(),
    },
    annotations: escrita,
  }, async a => saida(await chamar('POST', '/acervo/teses', token, a)));

  s.registerTool('atualizar_tese', {
    title: 'Atualizar tese (árvore, situação, skill, pasta)',
    description: 'Edita uma tese pelo slug: rótulo, tese-mãe (null tira da árvore), situação (ativa, em_risco, suspensa, '
      + 'superada — fora de "ativa" exige status_motivo; voltar a "ativa" limpa o motivo), skill e pasta do Drive. '
      + 'Mudar a situação NÃO altera peças: use impacto_tese para listar o que revisar. A mudança de situação manda '
      + 'aviso por WhatsApp a quem mudou (dia útil, 08h–20h). Fica na auditoria.',
    inputSchema: {
      slug: z.string(),
      label: z.string().min(1).max(200).optional(),
      tese_mae: z.string().nullable().optional(),
      status: z.enum(STATUS_TESE).optional(),
      status_motivo: z.string().max(2000).nullable().optional(),
      skill_slug: z.string().max(120).nullable().optional(),
      drive_folder_id: z.string().nullable().optional(),
      ativo: z.boolean().optional().describe('false oculta a tese do catálogo, sem apagar'),
    },
    annotations: escrita,
  }, async ({ slug, ...b }) => saida(await chamar('PATCH', `/acervo/teses/${encodeURIComponent(slug)}`, token, b)));

  s.registerTool('listar_argumentos', {
    title: 'Listar argumentos de uma tese',
    description: 'Mapa de objeções do escritório: fundamentos, defesas que a Fazenda costuma usar e as respostas a cada '
      + 'uma (responde_a_id), com precedentes ligados e texto_modelo pronto. Use ANTES de redigir inicial, impugnação ou '
      + 'recurso. Em variante (ex.: fgts-pernambuco), use incluir_maes=true para trazer também os da tese-mãe. Sem '
      + 'status, os abandonados ficam de fora; status "em_teste" ainda não tem resultado — não apresentar como pacífico.',
    inputSchema: {
      tese: z.string().optional().describe('slug da tese'),
      incluir_maes: z.boolean().optional(),
      tipo: z.enum(TIPOS_ARGUMENTO).optional(),
      status: z.enum(STATUS_ARGUMENTO).optional(),
      responde_a: z.string().uuid().optional().describe('id de uma defesa: lista as respostas a ela'),
      q: z.string().max(200).optional(),
      limite: z.number().int().min(1).max(200).optional(),
    },
    annotations: leitura,
  }, async a => saidaCompacta(await chamar('GET', `/acervo/argumentos${qs(a)}`, token)));

  s.registerTool('ler_argumento', {
    title: 'Ler argumento',
    description: 'Um argumento com os precedentes (conferido ou não), a defesa que responde ou as respostas que recebe, '
      + 'e quantas peças o usaram.',
    inputSchema: { id: z.string().uuid() },
    annotations: leitura,
  }, async ({ id }) => saidaCompacta(await chamar('GET', `/acervo/argumentos/${id}`, token)));

  s.registerTool('criar_argumento', {
    title: 'Criar argumento',
    description: 'Registra fundamento, defesa da Fazenda, resposta, preliminar ou cálculo de uma tese. Resposta aponta '
      + '(responde_a_id) para uma defesa_fazenda da mesma tese ou de uma tese-mãe. Nasce "em_teste"; só marque '
      + '"aprovado" com decisão do advogado. Precedentes: ids do acervo (prefira os conferidos).',
    inputSchema: {
      tese: z.string().describe('slug da tese'),
      tipo: z.enum(TIPOS_ARGUMENTO),
      titulo: z.string().min(1).max(300),
      responde_a_id: z.string().uuid().optional(),
      texto_modelo: z.string().max(50000).optional().describe('Bloco pronto para colar na peça'),
      status: z.enum(STATUS_ARGUMENTO).optional(),
      observacoes: z.string().max(5000).optional().describe('Ex.: fonte, juízo que não aceita, riscos'),
      precedentes: z.array(z.string().uuid()).max(200).optional(),
    },
    annotations: escrita,
  }, async a => saida(await chamar('POST', '/acervo/argumentos', token, a)));

  s.registerTool('atualizar_argumento', {
    title: 'Atualizar argumento',
    description: 'Edita um argumento: situação (em_teste, aprovado, abandonado), título, texto_modelo, observações, tese, '
      + 'tipo, defesa respondida e precedentes (a lista enviada substitui a anterior). Fica na auditoria.',
    inputSchema: {
      id: z.string().uuid(),
      tese: z.string().optional(),
      tipo: z.enum(TIPOS_ARGUMENTO).optional(),
      titulo: z.string().min(1).max(300).optional(),
      responde_a_id: z.string().uuid().nullable().optional(),
      texto_modelo: z.string().max(50000).nullable().optional(),
      status: z.enum(STATUS_ARGUMENTO).optional(),
      observacoes: z.string().max(5000).nullable().optional(),
      precedentes: z.array(z.string().uuid()).max(200).optional(),
    },
    annotations: escrita,
  }, async ({ id, ...b }) => saida(await chamar('PATCH', `/acervo/argumentos/${id}`, token, b)));

  // Leitura por id (26/11/2026): o registro completo antes de editar. A busca não traz os argumentos
  // usados nem os precedentes citados, e em atualizar_peca essas listas substituem as atuais.
  s.registerTool('ler_peca', {
    title: 'Ler peça do acervo',
    description: 'Uma peça completa pelo id: campos, teses, argumentos usados e precedentes citados (ids). '
      + 'Use ANTES de atualizar_peca quando for mexer em teses, argumentos ou precedentes, porque essas listas '
      + 'substituem as atuais: envie a lista inteira, com os itens que ficam.',
    inputSchema: { id: z.string().uuid() },
    annotations: leitura,
  }, async ({ id }) => saida(await chamar('GET', `/acervo/pecas/${id}`, token)));

  s.registerTool('ler_precedente', {
    title: 'Ler precedente do acervo',
    description: 'Um precedente completo pelo id: ratio, ementa, fonte primária, conferência e teses. '
      + 'Use ANTES de atualizar_precedente para partir do texto atual.',
    inputSchema: { id: z.string().uuid() },
    annotations: leitura,
  }, async ({ id }) => saida(await chamar('GET', `/acervo/precedentes/${id}`, token)));

  s.registerTool('atualizar_peca', {
    title: 'Atualizar peça do acervo',
    description: 'Corrige ou completa uma peça: teses (lista substitui), data de protocolo, Drive, modelo aprovado, '
      + 'argumentos usados e precedentes citados (listas substituem), data da decisão e resultado por pedido. '
      + 'Antes de mexer numa lista, leia a peça com ler_peca e envie a lista inteira. '
      + 'Para só o resultado geral, use atualizar_resultado_peca. Fica na auditoria com o valor anterior.',
    inputSchema: {
      id: z.string().uuid(),
      teses: z.array(z.string()).min(1).optional(),
      titulo: z.string().max(300).optional(),
      tipo_peca: z.enum(TIPOS).optional(),
      ente: z.enum(ENTES).optional(),
      ente_detalhe: z.string().nullable().optional(),
      instancia: z.enum(INSTANCIAS).optional(),
      tribunal: z.string().nullable().optional(),
      orgao_julgador: z.string().nullable().optional(),
      relator: z.string().nullable().optional(),
      data_protocolo: z.string().nullable().optional().describe('AAAA-MM-DD'),
      drive_file_id: z.string().nullable().optional(),
      drive_url: urlHttpsOpcional.nullable(),
      resultado: z.enum(RESULTADOS).optional(),
      resumo: z.string().nullable().optional(),
      modelo_aprovado: z.boolean().optional(),
      argumentos: z.array(z.string().uuid()).max(200).optional().describe('ids dos argumentos usados na peça'),
      precedentes: z.array(z.string().uuid()).max(200).optional().describe('ids dos precedentes citados'),
      data_decisao: z.string().nullable().optional().describe('AAAA-MM-DD da sentença/acórdão'),
      decisao_id: z.string().uuid().nullable().optional().describe('id do precedente do acervo gerado pelo julgamento desta peça (registre antes com criar_precedente)'),
      orgao_julgador_id: z.string().uuid().nullable().optional().describe('id do órgão julgador (listar_orgaos); o texto orgao_julgador continua'),
      resultado_por_pedido: z.array(z.object({
        pedido: z.string().min(1).max(200),
        resultado: z.enum(RESULTADOS_PEDIDO),
        observacao: z.string().max(1000).optional(),
      })).max(50).optional().describe('Um item por pedido, ex.: {pedido:"FGTS", resultado:"deferido"}; "a-confirmar" quando lido automaticamente'),
    },
    annotations: escrita,
  }, async ({ id, ...b }) => saida(await chamar('PATCH', `/acervo/pecas/${id}`, token, b)));

  s.registerTool('atualizar_precedente', {
    title: 'Atualizar precedente',
    description: 'Corrige um precedente. Mudar conteúdo material (órgão, tribunal, instância, data, ratio, ementa, '
      + 'resultado, vinculante, fonte) tira o selo de conferido até nova conferência com a fonte primária. '
      + 'A lista de teses substitui a atual: leia antes com ler_precedente.',
    inputSchema: {
      id: z.string().uuid(),
      teses: z.array(z.string()).min(1).optional(),
      orgao: z.string().max(300).optional(),
      tribunal: z.string().nullable().optional(),
      instancia: z.enum(INSTANCIAS).optional(),
      relator: z.string().nullable().optional(),
      data_julgamento: z.string().optional().describe('AAAA-MM-DD'),
      ente: z.enum(ENTES).nullable().optional(),
      ratio: z.string().optional(),
      ementa: z.string().nullable().optional(),
      resultado: z.enum(RESULTADOS).optional(),
      favoravel: z.boolean().optional(),
      vinculante: z.boolean().optional(),
      fonte_primaria_url: urlHttpsOpcional.nullable(),
      drive_file_id: z.string().nullable().optional(),
      drive_url: urlHttpsOpcional.nullable(),
    },
    annotations: escrita,
  }, async ({ id, ...b }) => saida(await chamar('PATCH', `/acervo/precedentes/${id}`, token, b)));

  for (const [nome, tipo, titulo] of [['arquivar_peca', 'pecas', 'peça'], ['arquivar_precedente', 'precedentes', 'precedente']]) {
    s.registerTool(nome, {
      title: `Arquivar ${titulo}`,
      description: `Tira a ${titulo} da busca do acervo (registro errado ou duplicado), sem apagar. Restaurar só pela tela `
        + 'do AM. Confirme com o usuário antes. Fica na auditoria.',
      inputSchema: { id: z.string().uuid() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, async ({ id }) => saida(await chamar('POST', `/acervo/${tipo}/${id}/arquivar`, token)));
  }

  s.registerTool('listar_vigilancia', {
    title: 'Listar vigilância jurisprudencial',
    description: 'Temas com repercussão geral pendentes, PUILs, ADIs e julgamentos que podem mudar teses do escritório, '
      + 'com a última situação conhecida e quando foi verificada (os mais antigos primeiro). Com tese, traz os itens '
      + 'dela e das teses-mãe. Consulte antes de redigir peça de tese vigiada.',
    inputSchema: {
      tese: z.string().optional().describe('slug da tese'),
      ativo: z.enum(['true', 'false', 'todos']).optional(),
    },
    annotations: leitura,
  }, async a => saidaCompacta(await chamar('GET', `/acervo/vigilancia${qs(a)}`, token)));

  s.registerTool('ler_vigilancia', {
    title: 'Ler item de vigilância',
    description: 'Um item de vigilância com as teses afetadas e o histórico das verificações (situação anterior → nova).',
    inputSchema: { id: z.string().uuid() },
    annotations: leitura,
  }, async ({ id }) => saidaCompacta(await chamar('GET', `/acervo/vigilancia/${id}`, token)));

  s.registerTool('criar_vigilancia', {
    title: 'Criar item de vigilância',
    description: 'Passa a vigiar um tema, PUIL, ADI ou julgamento que pode afetar teses do escritório. Informe a '
      + 'referência (ex.: "Tema 1218"), as teses afetadas, a fonte oficial e a situação atual conferida na fonte.',
    inputSchema: {
      referencia: z.string().min(1).max(200).describe('Ex.: "Tema 1218", "PUIL 0801549-46.2026.8.15.9010"'),
      teses: z.array(z.string()).min(1).describe('slugs das teses afetadas'),
      descricao: z.string().max(2000).optional(),
      url_fonte: urlHttpsOpcional,
      ultima_situacao: z.string().max(2000).optional().describe('Situação conferida na fonte oficial hoje'),
      impacto: z.string().max(5000).optional().describe('O que muda para o escritório se for julgado'),
    },
    annotations: escrita,
  }, async a => saida(await chamar('POST', '/acervo/vigilancia', token, a)));

  s.registerTool('atualizar_vigilancia', {
    title: 'Registrar verificação ou editar vigilância',
    description: 'Envie ultima_situacao para registrar uma verificação na fonte oficial (mesmo sem mudança: atualiza '
      + 'a data). Se a situação mudou, a resposta traz as peças e os processos das teses afetadas — leve ao usuário; '
      + 'a decisão sobre cada ação é do advogado. Na mudança o AM também cria uma tarefa para o Master com os processos '
      + 'afetados (criar_tarefa=false evita) e manda aviso por WhatsApp ao Master (dia útil, 08h–20h). A primeira '
      + 'situação registrada não conta como mudança. Também edita '
      + 'referência, teses, fonte, impacto e ativo.',
    inputSchema: {
      id: z.string().uuid(),
      ultima_situacao: z.string().min(1).max(2000).optional(),
      referencia: z.string().min(1).max(200).optional(),
      teses: z.array(z.string()).min(1).optional(),
      descricao: z.string().max(2000).nullable().optional(),
      url_fonte: urlHttpsOpcional.nullable(),
      impacto: z.string().max(5000).nullable().optional(),
      ativo: z.boolean().optional().describe('false encerra a vigilância (ex.: tema julgado e já refletido nas teses)'),
      criar_tarefa: z.boolean().optional().describe('false = não criar a tarefa ao Master quando a situação mudar'),
    },
    annotations: escrita,
  }, async ({ id, ...b }) => saida(await chamar('PATCH', `/acervo/vigilancia/${id}`, token, b)));

  s.registerTool('listar_orgaos', {
    title: 'Listar órgãos julgadores',
    description: 'Juízos, varas e turmas cadastrados no acervo, com o magistrado atual, as notas de padrões observados e '
      + 'quantas peças do escritório estão ligadas a cada um. Use para achar o id antes de ligar uma peça.',
    inputSchema: {
      tribunal: z.string().optional().describe('Ex.: TJPB, TJPE, TRF5'),
      q: z.string().max(200).optional().describe('Parte do nome do órgão ou do magistrado'),
      ativo: z.enum(['true', 'false', 'todos']).optional(),
    },
    annotations: leitura,
  }, async a => saidaCompacta(await chamar('GET', `/acervo/orgaos${qs(a)}`, token)));

  s.registerTool('ler_orgao', {
    title: 'Ler órgão julgador (com êxito no juízo)',
    description: 'Um órgão julgador com a estatística do escritório nele: peças, decididas, taxa de êxito, por tese e '
      + 'por pedido (resultado_por_pedido). Em contrarrazões, recurso da parte contrária desprovido conta a favor. '
      + 'Use antes de redigir para saber o que esse juízo costuma deferir ou negar.',
    inputSchema: { id: z.string().uuid() },
    annotations: leitura,
  }, async ({ id }) => saidaCompacta(await chamar('GET', `/acervo/orgaos/${id}`, token)));

  s.registerTool('criar_orgao', {
    title: 'Cadastrar órgão julgador',
    description: 'Cadastra um juízo, vara ou turma (único por tribunal + nome). Confira em listar_orgaos se já existe.',
    inputSchema: {
      nome: z.string().min(1).max(300),
      tribunal: z.string().min(1).max(100),
      instancia: z.enum(INSTANCIAS),
      magistrado_atual: z.string().max(200).optional(),
      notas: z.string().max(5000).optional().describe('Padrões observados (ex.: não aceita reflexo no 13º)'),
    },
    annotations: escrita,
  }, async a => saida(await chamar('POST', '/acervo/orgaos', token, a)));

  s.registerTool('atualizar_orgao', {
    title: 'Atualizar órgão julgador',
    description: 'Edita nome, tribunal, instância, magistrado atual, notas ou ativo de um órgão julgador. Fica na auditoria.',
    inputSchema: {
      id: z.string().uuid(),
      nome: z.string().min(1).max(300).optional(),
      tribunal: z.string().min(1).max(100).optional(),
      instancia: z.enum(INSTANCIAS).optional(),
      magistrado_atual: z.string().max(200).nullable().optional(),
      notas: z.string().max(5000).nullable().optional(),
      ativo: z.boolean().optional(),
    },
    annotations: escrita,
  }, async ({ id, ...b }) => saida(await chamar('PATCH', `/acervo/orgaos/${id}`, token, b)));

  s.registerTool('painel_acervo', {
    title: 'Painel de inteligência do acervo',
    description: 'Retrato do acervo: êxito por tese, ente, juízo (com tempo médio do protocolo à decisão) e por '
      + 'argumento (quais respostas vencem cada defesa da Fazenda), teses em risco, vigilância jurisprudencial e '
      + 'pendências de curadoria (precedentes não conferidos, peças decididas sem resultado, sem Drive, sem protocolo, '
      + 'sem órgão, peças de mérito sem argumentos). Contrarrazões invertem o sentido (recurso da parte contrária '
      + 'desprovido conta a favor).',
    inputSchema: {},
    annotations: leitura,
  }, async () => saidaCompacta(await chamar('GET', '/acervo/painel', token)));

  s.registerTool('contexto_redacao', {
    title: 'Contexto antes de redigir (tese, ente e juízo)',
    description: 'SÓ LEITURA. Chame ANTES de redigir inicial, impugnação, recurso, contrarrazões ou memorial. Devolve a '
      + 'situação da tese (e da tese-mãe), avisos (tese em risco, precedentes não conferidos), vigilância, os '
      + 'precedentes-âncora CONFERIDOS (vinculantes e favoráveis primeiro; desfavoráveis marcados, só para distinção), os '
      + 'argumentos do escritório (aprovados primeiro, com texto_modelo) e as defesas que a Fazenda usa, ordenadas pelo '
      + 'uso no ente e no juízo informados, cada uma com as respostas e o êxito delas (geral, no ente e no juízo). '
      + 'Traz também as peças marcadas como modelo aprovado. Nunca cite precedente fora desta lista sem conferir.',
    inputSchema: {
      tese: z.string().describe('slug da tese (listar_teses)'),
      ente: z.enum(ENTES).optional(),
      orgao_julgador_id: z.string().uuid().optional().describe('id do órgão julgador (listar_orgaos)'),
      tipo_peca: z.enum(TIPOS).optional().describe('filtra os modelos aprovados pelo tipo'),
    },
    annotations: leitura,
  }, async a => saidaCompacta(await chamar('GET', `/acervo/contexto-redacao${qs(a)}`, token)));

  s.registerTool('registrar_decisao_peca', {
    title: 'Registrar decisão detectada (sentença ou acórdão) numa peça',
    description: 'Retroalimentação do resultado (§5.1), para a varredura do PJe: quando aparece sentença ou acórdão '
      + 'depois de uma peça "pendente". Grava a data da decisão; com resultado (só caso inequívoco) grava o resultado, '
      + 'sem ele deixa a peça pendente com o resultado por pedido "a-confirmar"; cria a decisão como precedente NÃO '
      + 'conferido (ligado em decisao_id, com o link do documento) e uma tarefa para o Master conferir, com aviso '
      + 'por WhatsApp (as decisões da mesma rotina saem juntas, em dia útil, 08h–20h). Peça que já '
      + 'tem resultado ou decisão registrada volta 409 sem alterar nada.',
    inputSchema: {
      id: z.string().uuid().describe('id da peça'),
      data_decisao: z.string().describe('AAAA-MM-DD da sentença ou do acórdão'),
      evidencia: z.string().min(1).max(1000).describe('o andamento lido (data e texto), para a conferência'),
      resultado: z.enum(RESULTADOS.filter(r => r !== 'pendente')).optional().describe('só quando inequívoco; omitir deixa "a confirmar"'),
      documento_url: urlHttpsOpcional,
      orgao: z.string().max(300).optional().describe('órgão que decidiu, se diferente do da peça'),
      instancia: z.enum(INSTANCIAS).optional(),
      criar_tarefa: z.boolean().optional().describe('false = não criar a tarefa de conferência'),
    },
    annotations: escrita,
  }, async ({ id, ...b }) => saida(await chamar('POST', `/acervo/pecas/${id}/decisao`, token, b)));

  s.registerTool('decisoes_publicacoes', {
    title: 'Decisões do acervo lidas nas publicações (reprocessamento)',
    description: 'Percorre as publicações do Diário já importadas dos últimos `dias` (padrão 120) e, para cada sentença, '
      + 'acórdão ou decisão de processo com peça pendente no acervo, mostra a decisão que registraria (peça, resultado '
      + 'lido no dispositivo ou "a confirmar", data, trecho). SIMULAÇÃO POR PADRÃO: nada é gravado. Só passe '
      + 'simular=false depois que o advogado aprovar a lista; aí registra como registrar_decisao_peca (precedente não '
      + 'conferido, tarefa ao Master do processo e aviso). As publicações novas já são lidas sozinhas na importação.',
    inputSchema: {
      dias: z.number().int().min(1).max(365).optional().describe('janela em dias (padrão 120)'),
      simular: z.boolean().optional().describe('padrão true; false grava (só com aprovação)'),
    },
    annotations: escrita,
  }, async ({ dias, simular }) => saidaCompacta(await chamar('POST', '/acervo/decisoes-publicacoes/reprocessar', token, { ...(dias ? { dias } : {}), simular: simular !== false })));

  s.registerTool('cobertura_acervo', {
    title: 'Processos sem peça no acervo (cobertura)',
    description: 'SÓ LEITURA. Processos ativos e não restritos que não têm nenhuma peça no acervo, com a tese (pela ligação '
      + 'produto → tese), o ente deduzido do polo passivo, a data de distribuição, a última decisão publicada (tipo, data, '
      + 'resultado lido ou "a confirmar") e as pendências para o cadastro retroativo (produto sem tese, ente a definir, sem '
      + 'data). Totais por tese e por ente. Sem nome de cliente.',
    inputSchema: {
      tese: z.string().optional().describe('slug da tese'),
      ente: z.enum(ENTES).optional(),
      com_decisao: z.boolean().optional().describe('true = só processos com decisão publicada'),
      limite: z.number().int().min(1).max(2000).optional().describe('máximo de processos na lista (padrão 500)'),
    },
    annotations: leitura,
  }, async ({ com_decisao, ...a }) => saidaCompacta(await chamar('GET', `/acervo/cobertura${qs({ ...a, com_decisao: com_decisao ? 'true' : undefined })}`, token)));

  s.registerTool('cadastrar_retroativas', {
    title: 'Cadastrar no acervo as peças que faltam (retroativas)',
    description: 'Para processos sem peça no acervo (cobertura_acervo) com tese e ente definidos, cria a peça inicial mínima '
      + '"Inicial (cadastro retroativo)" com a tese do produto, o ente, o tribunal, a pasta do cliente no Drive e a data de '
      + 'distribuição (do AM ou do DataJud) como protocolo; depois registra as decisões já publicadas (precedente não '
      + 'conferido, tarefa e aviso ao Master). SIMULAÇÃO POR PADRÃO: só lista o que criaria. Só passe simular=false '
      + 'depois que o advogado aprovar a lista. Até 300 processos por chamada.',
    inputSchema: {
      com_decisao: z.boolean().optional().describe('true = só processos com decisão publicada (por onde a carga começa)'),
      tese: z.string().optional().describe('slug da tese, para carregar em lotes por tese'),
      processos: z.array(z.string().uuid()).max(300).optional().describe('ids de processos (cobertura_acervo) em vez dos filtros'),
      limite: z.number().int().min(1).max(300).optional().describe('padrão 100'),
      simular: z.boolean().optional().describe('padrão true; false grava (só com aprovação)'),
      datas: z.record(z.string(), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional()
        .describe('datas de ajuizamento já consultadas no DataJud: { "numero do processo": "AAAA-MM-DD" }'),
      buscar_datajud: z.boolean().optional().describe('padrão true: o servidor tenta o DataJud (1 tentativa curta) para as datas que faltam'),
    },
    annotations: escrita,
  }, async ({ simular, ...a }) => saidaCompacta(await chamar('POST', '/acervo/cobertura/cadastrar', token, { ...a, simular: simular !== false })));

  s.registerTool('produtos_acervo', {
    title: 'Produtos e a tese do acervo de cada um',
    description: 'SÓ LEITURA. Produtos do escritório (a "tese" das tarefas) com a tese do acervo ligada, a sugestão de ligação '
      + 'pelo nome (quando ainda não há) e quantos processos ativos cada um tem. Ligar é decisão do advogado: ligar_produto_tese.',
    inputSchema: {},
    annotations: leitura,
  }, async () => saidaCompacta(await chamar('GET', '/acervo/produtos', token)));

  s.registerTool('ligar_produto_tese', {
    title: 'Ligar um produto a uma tese do acervo',
    description: 'Grava a tese do acervo de um produto (tese=null desliga). Usar só com a aprovação do advogado. Os processos '
      + 'desse produto passam a ter tese na cobertura e podem entrar no cadastro retroativo.',
    inputSchema: {
      id: z.string().uuid().describe('id do produto (produtos_acervo)'),
      tese: z.string().nullable().describe('slug da tese, ou null para desligar'),
    },
    annotations: escrita,
  }, async ({ id, tese }) => saida(await chamar('PATCH', `/acervo/produtos/${id}/tese`, token, { tese })));

  s.registerTool('relatorio_acervo', {
    title: 'Relatório mensal do acervo',
    description: 'SÓ LEITURA. Relatório de um mês (padrão: o mês anterior): peças protocoladas, decisões (favoráveis, '
      + 'desfavoráveis, a confirmar), êxito do mês e acumulado, tempo médio, precedentes e argumentos novos, comparação '
      + 'com o mês anterior; decisões do mês (desfavoráveis primeiro); êxito por tese e juízo; respostas usadas contra '
      + 'cada defesa da Fazenda; sugestões de situação de argumento (só sugestão: mudar é decisão do advogado, com '
      + 'atualizar_argumento); e o que pede atenção (teses em risco, vigilância, decisões a confirmar, curadoria). Mês '
      + 'fechado devolve o retrato gravado (retrato=true). Sem nome de cliente.',
    inputSchema: {
      mes: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional().describe('AAAA-MM; padrão: mês anterior'),
    },
    annotations: leitura,
  }, async a => saidaCompacta(await chamar('GET', `/acervo/relatorio${qs(a)}`, token)));

  // ── Base da campanha dos Temas 551 e 916 (04/12/2026) ──
  s.registerTool('consultar_campanha', {
    title: 'Consultar pessoa da campanha 551/916 (estimativa, lei e teto de RPV)',
    description: 'SÓ LEITURA. Acha um servidor temporário das listas da campanha dos Temas 551 e 916 (educação e saúde: '
      + 'PB, PE, MA, AL, RN) pelo nome (completo, ou primeiro e último) ou pelo pessoa_id, e devolve cada vínculo: ente '
      + 'devedor, cargo, admissão/saída ou ativo, meses, faixa em relação ao prazo legal, lei local de contratação, teto '
      + 'de RPV do ente (ou "não conferido"), lote da Assertiva, se voltou com contato e a ESTIMATIVA INDICATIVA '
      + '(remuneração × meses dos últimos 60 × 6%, faixa de 85% a 130%, comparada com o teto). A busca é por nome: '
      + 'avise sobre possível homônimo. Com um único resultado, já traz a ficha completa. Não traz CPF, telefone nem '
      + 'e-mail (ficam no Drive). Valores só para Master.',
    inputSchema: {
      nome: z.string().min(3).max(120).optional().describe('Nome da pessoa (completo, ou primeiro e último nome)'),
      pessoa_id: z.string().uuid().optional().describe('id devolvido por uma busca anterior'),
      limite: z.number().int().min(1).max(50).optional(),
    },
    annotations: leitura,
  }, async ({ nome, pessoa_id: id, limite }) => {
    if (id) return saidaCompacta(await chamar('GET', `/acervo/campanha/pessoas/${id}`, token));
    if (!nome) return { content: [{ type: 'text', text: 'Informe nome ou pessoa_id.' }], isError: true };
    const busca = await chamar('GET', `/acervo/campanha/pessoas${qs({ nome, limite })}`, token);
    const lista = busca.dados?.resultados || [];
    if (busca.status === 200 && lista.length === 1 && !busca.dados.mais_resultados) {
      return saidaCompacta(await chamar('GET', `/acervo/campanha/pessoas/${lista[0].id}`, token));
    }
    return saidaCompacta(busca);
  });

  s.registerTool('resumo_campanha', {
    title: 'Resumo da base da campanha 551/916',
    description: 'SÓ LEITURA. Contagens da base da campanha dos Temas 551 e 916: pessoas, vínculos por ente (com a soma '
      + 'das estimativas indicativas e a situação de RPV, só para Master), por lista e por situação de contato.',
    inputSchema: {},
    annotations: leitura,
  }, async () => saidaCompacta(await chamar('GET', '/acervo/campanha/resumo', token)));

  s.registerTool('entes_campanha', {
    title: 'Entes da campanha 551/916 (lei local e teto de RPV)',
    description: 'SÓ LEITURA. Os entes devedores da campanha com a lei de contratação temporária (número, artigo do '
      + 'prazo máximo, situação: conferida ou não), o teto de RPV (valor só quando conferido) e quantos vínculos cada um tem.',
    inputSchema: {},
    annotations: leitura,
  }, async () => saidaCompacta(await chamar('GET', '/acervo/campanha/entes', token)));

  s.registerTool('atualizar_ente_campanha', {
    title: 'Atualizar lei ou teto de RPV de um ente da campanha',
    description: 'Master. Grava a lei local ou o teto de RPV de um ente da campanha depois de CONFERIDO na fonte oficial '
      + '(nunca valor presumido). teto_conferido=true exige teto_rpv. Todas as estimativas do ente mudam na hora. '
      + 'remuneracao_referencia = valor usado quando a folha não traz a remuneração da pessoa.',
    inputSchema: {
      codigo: z.string().regex(/^[A-Z]{2}-[A-Z-]{2,40}$/).describe('ex.: PB-JOAO-PESSOA (veja entes_campanha)'),
      lei: z.string().max(500).optional(),
      artigo_prazo: z.string().max(500).optional(),
      prazo_meses: z.number().int().min(1).max(240).optional(),
      lei_obs: z.string().max(500).optional(),
      lei_conferida: z.boolean().optional(),
      teto_rpv: z.number().positive().optional(),
      teto_base: z.string().max(500).optional().describe('fundamento do teto (lei ou ato)'),
      teto_conferido: z.boolean().optional(),
      remuneracao_referencia: z.number().positive().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ codigo, ...campos }) => saida(await chamar('PATCH', `/acervo/campanha/entes/${codigo}`, token, campos)));

  s.registerTool('impacto_tese', {
    title: 'Impacto de uma tese (peças e processos)',
    description: 'Lista as peças e os processos de uma tese e das variantes dela, para saber o que revisar quando a tese '
      + 'muda de situação (ex.: modulação do Tema 1308 → piso-salarial-magisterio-pb com protocolo_desde=2026-04-17). '
      + 'Só aponta o impacto; a decisão sobre cada ação é do advogado.',
    inputSchema: {
      tese: z.string().describe('slug da tese'),
      variantes: z.boolean().optional().describe('false = só a própria tese (padrão inclui as variantes)'),
      protocolo_desde: z.string().optional().describe('AAAA-MM-DD'),
      protocolo_ate: z.string().optional().describe('AAAA-MM-DD'),
      ente: z.enum(ENTES).optional(),
    },
    annotations: leitura,
  }, async ({ variantes, ...a }) => saidaCompacta(await chamar('GET', `/acervo/impacto${qs({ ...a, variantes: variantes === false ? 'false' : undefined })}`, token)));

  s.registerTool('impacto_precedente', {
    title: 'Impacto de um precedente ou tema vigiado (peças e processos)',
    description: 'Dado um precedente do acervo (precedente_id; ache com buscar_acervo, ex.: q="Tema 1308") ou um item de '
      + 'vigilância (vigilancia_id; listar_vigilancia), lista as peças e os processos afetados: as das teses ligadas e das '
      + 'variantes delas e, no caso do precedente, também as que o citam ou cuja decisão é ele (cita_precedente=true). '
      + 'Informe só um dos dois. Só aponta o impacto; a decisão sobre cada ação é do advogado.',
    inputSchema: {
      precedente_id: z.string().uuid().optional(),
      vigilancia_id: z.string().uuid().optional(),
      variantes: z.boolean().optional().describe('false = só as teses ligadas, sem as variantes'),
      protocolo_desde: z.string().optional().describe('AAAA-MM-DD'),
      protocolo_ate: z.string().optional().describe('AAAA-MM-DD'),
      ente: z.enum(ENTES).optional(),
    },
    annotations: leitura,
  }, async ({ precedente_id, vigilancia_id, variantes, ...a }) => saidaCompacta(await chamar('GET', `/acervo/impacto${qs({ ...a, precedente: precedente_id, vigilancia: vigilancia_id, variantes: variantes === false ? 'false' : undefined })}`, token)));

  // ── Drive: grava peça/planilha na pasta do cliente (PDF para o PJe). Master + escopo "acervo". ──

  s.registerTool('salvar_documento_drive', {
    title: 'Salvar peça ou planilha no Drive (PDF/Word)',
    description: 'Grava um documento escrito em HTML como PDF (padrão — o PJe só aceita PDF) e/ou Word (.docx) na pasta '
      + 'do cliente no Google Drive do escritório, em A4 com margens ABNT (3/3/2/2 cm) ou em paisagem para planilhas largas. '
      + 'Arquivo de mesmo nome na pasta é substituído (o anterior vai para a lixeira). Só grava nas pastas da equipe '
      + '(Pendentes a protocolar, Outorgantes) ou na pasta de clientes do AM, e nas subpastas diretas delas. '
      + 'Use HTML simples: <p>, <b>, <i>, <table>, estilos inline (text-align, text-indent, margin-left, font-size, '
      + 'background-color, border). Nome no padrão do escritório, sem extensão: "TIPO - CLIENTE - PROCESSO".',
    inputSchema: {
      pasta_id: z.string().regex(/^[A-Za-z0-9_-]{10,100}$/).describe('ID da pasta do cliente no Drive'),
      nome: z.string().min(1).max(200).describe('Nome do arquivo, sem extensão'),
      html: z.string().min(1).max(1500000).describe('Conteúdo completo em HTML'),
      formatos: z.array(z.enum(['pdf', 'docx', 'gdoc'])).min(1).max(3).optional()
        .describe('Padrão ["pdf"]. gdoc mantém também a versão editável em Google Docs'),
      orientacao: z.enum(['retrato', 'paisagem']).optional().describe('Padrão retrato (peças); paisagem para planilhas'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async a => saida(await chamar('POST', '/acervo/drive/documentos', token, a)));

  s.registerTool('preparar_protocolo', {
    title: 'Conferir pasta e montar ficha de protocolo (PJe)',
    description: 'SÓ LEITURA. Confere a pasta do cliente antes do protocolo no PJe e devolve, para cada inicial em PDF '
      + '("INICIAL - ..."), a ficha do processo: foro (João Pessoa), juízo pela regra dos 60 salários mínimos (Juizado '
      + 'Especial da Fazenda Pública ou Vara da Fazenda Pública), classe, autor, réu, ação, valor da causa, gratuidade e os '
      + 'anexos na ordem (inicial, planilha da mesma tese, procuração, documento pessoal, vínculo, outros PDFs). Processo '
      + 'com documento obrigatório faltando vem "bloqueado" com o motivo — não protocole. Arquivos que não são PDF '
      + 'aparecem em avisos e não devem ser anexados. Use antes de cadastrar no PJe e repasse a ficha a quem for cadastrar.',
    inputSchema: { pasta_id: z.string().regex(/^[A-Za-z0-9_-]{10,100}$/).describe('ID da pasta do cliente no Drive') },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async a => saida(await chamar('GET', `/acervo/drive/protocolo/${a.pasta_id}`, token)));

  s.registerTool('salvar_peca_drive', {
    title: 'Salvar peça no padrão do escritório (PDF/Word) no Drive',
    description: 'Use para PEÇAS PROCESSUAIS (iniciais, petições, recursos): monta a peça no padrão de layout do escritório '
      + '(modelo "PADRAO - NOVO LAYOUT": A4, margens 3/3/2/2 cm, Arial 12, espaço 1,5, recuo de 2 cm, cabeçalho ABRANTES & '
      + 'MONTENEGRO ADVOGADOS, rodapé com endereço/telefone/e-mail e "Página X de Y") e grava em PDF (padrão — o PJe só '
      + 'aceita PDF) e/ou .docx na pasta do cliente. Arquivo de mesmo nome é substituído. Destino só nas pastas da equipe '
      + '(Pendentes, Outorgantes, pasta de clientes) e subpastas diretas. O conteúdo vai em blocos, na ordem: '
      + 'enderecamento (sai sem negrito, com espaço grande abaixo), paragrafo (qualificação/corpo, com recuo; a qualificação '
      + 'termina em "por seus advogados, vem propor", sem "(procuração anexa)"), acao (nome da ação; sai em caixa alta, '
      + 'azul-marinho, entre filetes), paragrafo "em face d..." logo após a ação (sai sem recuo), titulo (seção; numerada '
      + 'automaticamente 1, 2, 3 — "I — DOS FATOS" vira "1  DOS FATOS"; remissões no texto usam a numeração arábica), '
      + 'subtitulo (numerado automaticamente 1.1, 1.2; escreva só com a inicial maiúscula, sem letra: "Do piso salarial"), '
      + 'citacao (transcrição longa; a referência final entre parênteses depois das aspas sai em cinza), pedido (alíneas '
      + '"a) ..."), tabela (linhas: primeira é o cabeçalho), paragrafo "Dá-se à causa...", paragrafo "Pede deferimento.", '
      + 'fecho ("João Pessoa (PB), data do protocolo eletrônico.") e assinaturas (sem texto; Ramon e Luciano, à esquerda). '
      + 'Negrito dentro do texto com **asteriscos duplos**. Planilhas/memórias de cálculo: blocos acao/paragrafo + tabela '
      + 'com orientacao "paisagem". O PDF é gerado no servidor e conferido (A4, páginas, texto de abertura) antes de gravar; '
      + 'se falhar, nada é gravado e a ferramenta devolve erro — em lote, trate cada erro e não siga como se a peça estivesse '
      + 'salva. Use esta ferramenta, e não salvar_documento_drive, para tudo que vai ao PJe.',
    inputSchema: {
      pasta_id: z.string().regex(/^[A-Za-z0-9_-]{10,100}$/).describe('ID da pasta do cliente no Drive'),
      nome: z.string().min(1).max(200).describe('Nome do arquivo, sem extensão: "TIPO - CLIENTE - PROCESSO"'),
      blocos: z.array(z.object({
        tipo: z.enum(['enderecamento', 'paragrafo', 'acao', 'titulo', 'subtitulo', 'citacao', 'pedido', 'tabela', 'fecho', 'assinaturas']),
        texto: z.string().max(20000).optional(),
        linhas: z.array(z.array(z.string().max(500)).min(1).max(12)).min(1).max(200).optional(),
      })).min(1).max(800),
      formatos: z.array(z.enum(['pdf', 'docx'])).min(1).max(2).optional().describe('Padrão ["pdf"]'),
      orientacao: z.enum(['retrato', 'paisagem']).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async a => saida(await chamar('POST', '/acervo/drive/pecas', token, a)));

  // ── Re-protocolo (somente leitura). Exige Master + escopo "reprotocolo" no conector. ──

  s.registerTool('levantamento_reprotocolo', {
    title: 'Levantamento de re-protocolo (somente leitura)',
    description: 'Retrato, SEM ALTERAR NADA, das duas filas de re-protocolo do AM: "prontos" (fila Re-protocolo — ciclos já '
      + 'aceitos, prontos para protocolar) e "aguardando" (fila Novos ciclos — aguardam autorização do Master). Agrupa por '
      + 'ente (polo passivo) + juízo do processo anterior e ordena pelo mês mais antigo do período. Traz cliente com CPF '
      + 'mascarado, tese, período acumulado, meses com mais de 5 anos (risco de prescrição), intervalo da tese, responsável, '
      + 'flags de revisão humana e o que o AM sabe da documentação (a regra de "documento a atualizar" ainda NÃO foi '
      + 'definida — não afirme que documento está vencido). Os totais batem com os contadores da tela de Tarefas. '
      + 'Comece por detalhe="resumo"; para ver casos, use detalhe="itens" com ente e/ou limite. '
      + 'Requer a permissão "Levantamento de re-protocolo" marcada ao autorizar o conector.',
    inputSchema: {
      secao: z.enum(['todas', 'prontos', 'aguardando']).optional()
        .describe('prontos = fila Re-protocolo; aguardando = fila Novos ciclos; padrão: todas'),
      detalhe: z.enum(['resumo', 'itens']).optional()
        .describe('resumo (padrão): totais e grupos; itens: lista os casos de cada grupo'),
      ente: z.string().max(100).optional()
        .describe('Filtra grupos pelo nome do ente ou do juízo (ex.: "Paraíba", "2º Juizado"); os totais continuam os da fila inteira'),
      limite: z.number().int().min(1).max(500).optional()
        .describe('No modo itens: máximo de casos listados por seção (padrão 20)'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ secao, detalhe, ente, limite }) => {
    const modo = detalhe || 'resumo';
    const parametros = { secao, detalhe: modo, ente, limite: modo === 'itens' ? (limite ?? 20) : undefined };
    return saidaCompacta(await chamar('GET', `/reprotocolo/levantamento${qs(parametros)}`, token));
  });

  s.registerTool('conferir_vinculo_oficial', {
    title: 'Conferir vínculo na fonte oficial (PB/PE)',
    description: 'Para 1 a 5 tarefas do levantamento de re-protocolo, consulta a folha oficial do Estado da Paraíba ou de '
      + 'Pernambuco (a mesma fonte da aba Estimativas, com cache de 6h) no período acumulado: competências localizadas, '
      + 'última competência com pagamento, órgão/cargo/regime encontrados, compatibilidade com o cadastro e a referência de '
      + '8% como valor em risco (só na tese FGTS e só quando a correspondência com o cadastro é única/clara — a busca é '
      + 'por nome exato e nomes comuns trazem homônimos). Mês sem pagamento no fim pode ser só atraso de publicação da '
      + 'fonte. Entes municipais ou outros: responde "sem fonte oficial integrada". Somente leitura. '
      + 'Não use em massa — é API pública do governo; consulte só os casos que o Master pedir.',
    inputSchema: {
      tarefa_ids: z.array(z.string().uuid()).min(1).max(5).describe('IDs de tarefa (campo tarefa_id do levantamento), no máximo 5'),
      atualizar: z.boolean().optional().describe('true ignora o cache de 6h e consulta de novo'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ tarefa_ids, atualizar }) => {
    const resultados = [];
    // Um por vez, nunca em paralelo: cada consulta já dispara vários pedidos à fonte oficial.
    for (const id of [...new Set(tarefa_ids)]) {
      const { status, dados } = await chamar('GET', `/reprotocolo/${id}/vinculo-oficial${atualizar ? '?atualizar=1' : ''}`, token);
      resultados.push({ tarefa_id: id, http: status, ...dados });
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(enxugar({ resultados })) }],
      isError: resultados.every(r => r.http >= 400),
    };
  });

  // ── Contato com clientes (WhatsApp pelo Digisac). Master + escopo "comunicacao". ──

  s.registerTool('localizar_cliente', {
    title: 'Localizar cliente (processo ou nome)',
    description: 'Acha o cliente pelo número CNJ do processo (com ou sem pontuação) e/ou pelo nome. Devolve '
      + 'cliente_id, nome, processo, o WhatsApp do cadastro MASCARADO e o contato do Digisac já vinculado ao cliente; '
      + 'sem número nem vínculo, lista os contatos do Digisac com nome compatível (contato_id + número mascarado) — '
      + 'confira o nome com o usuário antes de usar. '
      + 'Se o processo não estiver no AM, tente pelo nome. Use antes de enviar_whatsapp_cliente. Não altera nada.',
    inputSchema: {
      processo: z.string().max(40).optional().describe('Número CNJ, ex.: 0809017-10.2024.8.15.2001'),
      nome: z.string().max(120).optional().describe('Nome do cliente (completo ou primeiro e último)'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ processo, nome }) => saidaCompacta(await chamar('GET', `/comunicacao/localizar${qs({ processo, nome })}`, token)));

  s.registerTool('enviar_whatsapp_cliente', {
    title: 'Enviar WhatsApp ao cliente (Digisac)',
    description: 'Envia UMA mensagem de texto ao cliente pelo WhatsApp do escritório (Digisac). Destino: o WhatsApp '
      + 'do cadastro do cliente (cliente_id); sem ele, o contato do Digisac já vinculado ao cliente ou o '
      + 'contato_digisac_id achado por localizar_cliente — que, com cliente_id, fica VINCULADO ao cadastro do '
      + 'cliente depois do envio confirmado. Só envie texto que o usuário aprovou, com nome e valores já preenchidos, um cliente '
      + 'por chamada. A mesma mensagem ao mesmo destino nas últimas 24h é recusada (reenviar: true força). '
      + 'Status "incerto" = a mensagem pode ter saído: NÃO reenvie sem conferir no Digisac. Fica na auditoria.',
    inputSchema: {
      texto: z.string().min(1).max(4000).describe('Texto final da mensagem'),
      cliente_id: z.string().uuid().optional().describe('cliente_id devolvido por localizar_cliente'),
      contato_digisac_id: z.string().uuid().optional().describe('Contato do Digisac, quando o cliente não tem WhatsApp no AM'),
      processo_id: z.string().uuid().optional().describe('Processo a que a mensagem se refere (auditoria)'),
      reenviar: z.boolean().optional().describe('true manda de novo um texto idêntico já enviado nas últimas 24h'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async a => saida(await chamar('POST', '/comunicacao/enviar', token, a)));

  // ── Atendimento da Camila (relatório diário). Master + escopo "atendimento". Só leitura. ──

  s.registerTool('relatorio_atendimento', {
    title: 'Relatório diário do atendimento (Camila)',
    description: 'Retrato do dia do atendimento da Camila, SOMENTE LEITURA (transação read-only no banco da Camila): '
      + 'retomadas de hoje e atrasadas, retornos combinados, colisões, clientes esperando resposta (com modo '
      + 'processual/vendas), estimativas paradas, passagens sem atendente, funil (leads com proposta nos últimos 60 dias '
      + 'sem desfecho, com categoria, nome, órgão e valor) e funil_resumo, resultado de ontem, resposta às retomadas, '
      + 'uso de IA em 24h, erros e envios incertos, além do resumo do /health. Mesmo formato do JSON do coletar.cjs '
      + 'da skill /camila-atendimento. Não envia mensagem nem altera nada.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => saida(await chamar('GET', '/atendimento/relatorio-diario', token)));

  return s;
}

// Bearer am_live_… → chave de integração (precisa de permissão do acervo); qualquer outro → JWT.
function autenticarMcp(req, res, next) {
  const bearer = req.headers.authorization.slice('Bearer '.length).trim();
  if (!ehChaveExterna(bearer)) return autenticar(req, res, next);
  delete req.headers['x-am-api-key']; // vale só o Bearer, que é o repassado às rotas
  return autenticarChaveExterna(req, res, () => {
    const p = req.integracao.permissoes;
    if (!p.includes('acervo_leitura') && !p.includes('acervo_edicao')) {
      return res.status(403).json({ ok: false, erro: 'Esta chave não possui permissão do acervo (acervo_leitura ou acervo_edicao).' });
    }
    next();
  });
}

// (S-01) /mcp é isento da checagem de Origin: só aceita Bearer, nunca o cookie de sessão.
mcpRouter.post('/', somenteBearer, autenticarMcp, async (req, res) => {
  const token = req.headers.authorization.replace('Bearer ', '');
  const servidor = construirServidor(token);
  const transporte = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transporte.close(); servidor.close(); });
  try {
    await servidor.connect(transporte);
    await transporte.handleRequest(req, res, req.body);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: e.message }, id: null });
  }
});

const semSessao = (_req, res) => res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Servidor MCP stateless: use POST.' }, id: null });
mcpRouter.get('/', semSessao);
mcpRouter.delete('/', semSessao);
