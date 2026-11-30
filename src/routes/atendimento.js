// Relatório diário do atendimento da Camila (30/11/2026) — SOMENTE LEITURA.
// Acesso: autenticar (index.js) → apenasMaster → exigirEscopo('atendimento').
// Repassa o GET /api/relatorio-diario da Camila (transação READ ONLY lá) e junta o resumo do
// /health. Serve a skill /camila-atendimento pelo conector, que não alcança o banco da Camila.
import { Router } from 'express';
import { apenasMaster, exigirEscopo } from '../middleware/auth.js';
import { camila as clienteCamila } from '../services/camila.js';

export function resumirHealth(j) {
  if (!j || typeof j !== 'object') return { erro: 'resposta vazia' };
  const erros_jobs = Object.fromEntries(Object.entries(j)
    .filter(([, v]) => v && typeof v === 'object' && v.ultimoErro)
    .map(([k, v]) => [k, v.ultimoErro]));
  return { status: j.status, prompt_versao: j.prompt_versao, versao: j.versao, erros_jobs };
}

export function criarAtendimentoRouter({ camila = clienteCamila } = {}) {
  const router = Router();
  router.use(apenasMaster, exigirEscopo('atendimento'));

  router.get('/relatorio-diario', async (_req, res) => {
    const api = camila();
    if (!api) return res.status(503).json({ ok: false, erro: 'Integração com a Camila não configurada (CAMILA_API_URL / CAMILA_API_KEY).' });
    let dados;
    try {
      ({ data: dados } = await api.get('/api/relatorio-diario', { timeout: 120_000 }));
    } catch (err) {
      return res.status(502).json({ ok: false, erro: `Camila indisponível: ${err.response?.data?.erro || err.response?.status || err.message}` });
    }
    let health;
    try {
      const { data } = await api.get('/health', { timeout: 15_000 });
      health = resumirHealth(data);
    } catch (err) {
      health = { erro: `health indisponível: ${err.response?.status || err.message}` };
    }
    res.json({ ...dados, ok: true, somente_leitura: true, health });
  });

  return router;
}

export const atendimentoRouter = criarAtendimentoRouter();
