import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cors from 'cors';
import { origensFrontend } from './origensFrontend.js';
import { exigirOrigemConfiavel } from '../middleware/origem.js';

const NOVO = 'https://sistema.exemplo.com.br', ANTIGO = 'https://am-web.up.railway.app';

test('origens: atual e anterior, sem repetir nem aceitar lixo; padrão localhost', () => {
  assert.deepEqual(origensFrontend({}), ['http://localhost:3000']);
  assert.deepEqual(origensFrontend({ FRONTEND_URL: `${NOVO}/` }), [NOVO]);
  assert.deepEqual(origensFrontend({ FRONTEND_URL: NOVO, FRONTEND_URL_ANTERIOR: ANTIGO }), [NOVO, ANTIGO]);
  assert.deepEqual(origensFrontend({ FRONTEND_URL: NOVO, FRONTEND_URL_ANTERIOR: NOVO }), [NOVO]);
  assert.deepEqual(origensFrontend({ FRONTEND_URL: NOVO, FRONTEND_URL_ANTERIOR: 'null' }), [NOVO]);
});

test('durante a troca: CORS e escrita valem nos dois endereços, e só neles', async () => {
  const origens = origensFrontend({ FRONTEND_URL: NOVO, FRONTEND_URL_ANTERIOR: ANTIGO });
  const app = express();
  app.use(cors({ origin: origens, credentials: true }));
  app.use(exigirOrigemConfiavel({ permitida: origens, log: () => {} }));
  app.post('/x', (_q, r) => r.json({ ok: true }));
  const srv = app.listen(0); await new Promise(r => srv.once('listening', r));
  const post = (origin) => fetch(`http://127.0.0.1:${srv.address().port}/x`, { method: 'POST', headers: { origin } });
  try {
    for (const o of [NOVO, ANTIGO]) {
      const r = await post(o);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('access-control-allow-origin'), o);
    }
    // O site institucional, no mesmo domínio, não pode escrever no AM.
    for (const o of ['https://exemplo.com.br', 'https://outro.exemplo.com.br', `${NOVO}.invalid`]) {
      const r = await post(o);
      assert.equal(r.status, 403);
      assert.equal(r.headers.get('access-control-allow-origin'), null);
    }
  } finally { srv.close(); }
});
