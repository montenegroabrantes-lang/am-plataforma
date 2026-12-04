// De onde o push do PJe (TJPB e, desde 04/12/2026, TJPE) lê os e-mails: IMAP (Gmail ou outro provedor) ou Outlook/Graph.
// Quando os dois estão configurados, o IMAP vence — é o caminho que não depende de
// aplicativo registrado na Microsoft. Worker, inicialização e rota de saúde usam isto.

import { imapConfigurado } from '../imap/leitor.js';
import { outlookConfigurado } from '../outlook/auth.js';

export function fontePush(env = process.env) {
  if (imapConfigurado(env)) return 'imap';
  if (outlookConfigurado(env)) return 'outlook';
  return null;
}

export function remetentePush(env = process.env) {
  return env.PUSH_TJ_REMETENTE || env.OUTLOOK_PUSH_REMETENTE || 'pje@tjpb.jus.br';
}

// 04/12/2026: o Push do PJe de outros tribunais chega na mesma caixa (e-mail alternativo cadastrado
// em 02/12). O TJPE envia de pje.push@tjpe.jus.br, no mesmo formato do TJPB. TRF5 e TJRN entram aqui
// quando o primeiro aviso de cada um mostrar o remetente. PUSH_TJ_REMETENTES_EXTRAS (separados por
// vírgula) substitui a lista padrão dos demais tribunais.
const REMETENTES_EXTRAS_PADRAO = ['pje.push@tjpe.jus.br'];

export function remetentesPush(env = process.env) {
  const extras = env.PUSH_TJ_REMETENTES_EXTRAS != null
    ? String(env.PUSH_TJ_REMETENTES_EXTRAS).split(',')
    : REMETENTES_EXTRAS_PADRAO;
  const todos = [remetentePush(env), ...extras].map(r => String(r).trim().toLowerCase()).filter(Boolean);
  return [...new Set(todos)];
}
