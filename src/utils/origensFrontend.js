import { listarOrigensPermitidas } from '../middleware/origem.js';

// Endereços do site aceitos pelo CORS e pela checagem de origem: o atual (FRONTEND_URL) e, durante
// a troca de domínio, o anterior (FRONTEND_URL_ANTERIOR). Os links das mensagens usam só o atual.
export function origensFrontend(env = process.env) {
  const origens = listarOrigensPermitidas([env.FRONTEND_URL, env.FRONTEND_URL_ANTERIOR].map(v => String(v ?? '')));
  return origens.length ? [...new Set(origens)] : ['http://localhost:3000'];
}
