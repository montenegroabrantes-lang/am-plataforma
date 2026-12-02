// Peça pronta (coluna "Inicial" do quadro Comercial): lê a pasta do cliente, só quando ela está em
// Pendentes, e procura os PDFs "INICIAL - ..." (a mesma regra da ficha de protocolo). Só lê o Drive.
// Pasta fora de Pendentes, sem vínculo ou ilegível: não afirma nada, e o cartão segue em Protocolo.
import { db as dbPadrao } from '../../db/index.js';
import * as drivePadrao from '../drive/index.js';
import { pastasConfiguradas } from '../drive/pastasEquipe.js';
import { classificar } from '../drive/protocolo.js';

export function resumoIniciais(arquivos = []) {
  const iniciais = arquivos.filter(a => (a.tipo === 'application/pdf' || /\.pdf$/i.test(a.nome)) && classificar(a.nome) === 'inicial');
  const datas = iniciais.map(a => a.criado_em).filter(Boolean).sort();
  return { total: iniciais.length, prontaEm: datas[0] || null };
}

export async function detectarIniciais({ db = dbPadrao, drive = drivePadrao, env = process.env, agora = new Date() } = {}) {
  const { pendentesTodas } = pastasConfiguradas(env);
  if (!pendentesTodas.length) return { configurado: false, lidas: 0, prontas: 0, falhas: 0 };
  const abertos = await db.query(
    `SELECT o.id, o.inicial_verificada_em, c.drive_pasta_id
       FROM onboardings_contrato o LEFT JOIN clientes c ON c.id = o.cliente_id
      WHERE o.status = 'protocolo_pendente'`);
  const emPendentes = new Set();
  for (const pai of pendentesTodas) for (const p of await drive.listarSubpastas(pai)) emPendentes.add(p.id);
  const res = { configurado: true, lidas: 0, prontas: 0, falhas: 0 };
  for (const o of abertos) {
    if (!o.drive_pasta_id || !emPendentes.has(o.drive_pasta_id)) {
      if (o.inicial_verificada_em) await db.execute(`UPDATE onboardings_contrato SET inicial_verificada_em = NULL WHERE id = $1`, [o.id]);
      continue;
    }
    try {
      const { total, prontaEm } = resumoIniciais(await drive.listarArquivos(o.drive_pasta_id));
      await db.execute(
        `UPDATE onboardings_contrato SET inicial_verificada_em = $2, inicial_total = $3, inicial_pronta_em = $4 WHERE id = $1`,
        [o.id, agora, total, total ? prontaEm || agora : null]);
      res.lidas++; if (total) res.prontas++;
    } catch (err) { res.falhas++; console.warn('[Comercial/Inicial] Pasta não lida:', err.message); }
  }
  return res;
}
