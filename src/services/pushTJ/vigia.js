// Vigia do Push do PJe (04/12/2026). O TJPB parou de enviar o Push em 27/11/2026 e ninguém
// percebeu por uma semana: a caixa era lida sem erro, só não chegava nada. Aqui, uma vez por dia
// útil, cada remetente que costuma enviar é conferido; se passou um dia útil inteiro sem e-mail,
// os masters recebem um alerta por WhatsApp. Nunca lança.
import { db } from '../../db/index.js';
import { notificarMasters } from '../google/verificarToken.js';
import { ehDiaUtil } from '../../utils/feriadosNacionais.js';
import { remetentesPush } from './fonte.js';

const TZ = 'America/Sao_Paulo';
const MINIMO_PARA_VIGIAR = 20;   // e-mails nos 30 dias anteriores ao último: remetente "que costuma enviar"

export const diaBR = d => new Date(d).toLocaleDateString('en-CA', { timeZone: TZ });

function diaAnterior(iso) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export function diaUtilAnterior(iso) {
  let d = diaAnterior(iso);
  while (!ehDiaUtil(d)) d = diaAnterior(d);
  return d;
}

// Recesso forense (20/12 a 06/01): quase não há movimentação; o silêncio é esperado.
export function emRecesso(iso) {
  const md = iso.slice(5);
  return md >= '12-20' || md <= '01-06';
}

// true quando o último e-mail é anterior ao dia útil anterior a hoje (um dia útil inteiro sem nada).
export function pushParado({ ultimo, recentes }, hojeIso) {
  if (!ultimo || recentes < MINIMO_PARA_VIGIAR) return false;
  if (!ehDiaUtil(hojeIso) || emRecesso(hojeIso)) return false;
  return diaBR(ultimo) < diaUtilAnterior(hojeIso);
}

export function montarAlertaPush(parados) {
  if (!parados.length) return null;
  const linhas = parados.map(p => `• ${p.remetente}: último aviso em ${new Date(p.ultimo).toLocaleDateString('pt-BR', { timeZone: TZ })}`);
  return `🟠 *Push do PJe sem chegar*\n\nO AM não recebe avisos de movimentação de:\n${linhas.join('\n')}\n\n` +
    'A caixa de e-mail é lida normalmente; o tribunal é que não está enviando. Enquanto isso, os andamentos desses processos ' +
    'ficam parados no AM e na Clara. Confira o Push no PJe e, se o cadastro estiver certo, abra chamado no suporte do tribunal.';
}

export async function verificarPushParado({ banco = db, notificar = notificarMasters, agora = new Date(), env = process.env } = {}) {
  try {
    const hoje = diaBR(agora);
    const parados = [];
    for (const remetente of remetentesPush(env)) {
      const r = await banco.queryOne(
        `SELECT MAX(recebido_em) AS ultimo,
                COUNT(*) FILTER (WHERE recebido_em > (SELECT MAX(recebido_em) FROM push_tj_mensagens WHERE remetente = $1) - INTERVAL '30 days')::int AS recentes
           FROM push_tj_mensagens WHERE remetente = $1`, [remetente]);
      if (r && pushParado({ ultimo: r.ultimo, recentes: Number(r.recentes) || 0 }, hoje)) parados.push({ remetente, ultimo: r.ultimo });
    }
    const texto = montarAlertaPush(parados);
    if (!texto) return { parados: [], destinatarios: 0, entregues: 0 };
    console.error(`[Push TJ] Vigia: sem e-mail de ${parados.map(p => p.remetente).join(', ')}.`);
    const envio = await notificar(texto);
    return { parados, ...envio };
  } catch (err) {
    console.warn('[Push TJ] Vigia falhou:', err.message);
    return { parados: [], destinatarios: 0, entregues: 0, erro: err.message };
  }
}
