import test from 'node:test';
import assert from 'node:assert/strict';
import { pushParado, diaUtilAnterior, emRecesso, montarAlertaPush, verificarPushParado } from './vigia.js';

test('diaUtilAnterior pula fim de semana e feriado', () => {
  assert.equal(diaUtilAnterior('2026-12-07'), '2026-12-04');
  assert.equal(diaUtilAnterior('2026-12-04'), '2026-12-03');
  assert.equal(diaUtilAnterior('2026-11-23'), '2026-11-19'); // 20/11 é feriado
});

test('pushParado: um dia útil inteiro sem e-mail, só para remetente habitual, fora do recesso', () => {
  const tjpb = { ultimo: '2026-11-27T22:49:00Z', recentes: 600 };
  assert.equal(pushParado(tjpb, '2026-11-30'), false);            // sexta teve e-mail
  assert.equal(pushParado(tjpb, '2026-12-01'), true);             // segunda inteira sem nada
  assert.equal(pushParado(tjpb, '2026-12-05'), false);            // sábado não alerta
  assert.equal(pushParado({ ultimo: '2026-12-03T12:00:00Z', recentes: 600 }, '2026-12-04'), false);
  assert.equal(pushParado({ ultimo: '2026-11-27T22:49:00Z', recentes: 3 }, '2026-12-04'), false); // TJPE: poucos avisos
  assert.equal(pushParado({ ultimo: null, recentes: 0 }, '2026-12-04'), false);
  assert.equal(pushParado({ ultimo: '2026-12-10T12:00:00Z', recentes: 600 }, '2026-12-22'), false);
  assert.equal(emRecesso('2027-01-06'), true);
  assert.equal(emRecesso('2027-01-07'), false);
});

test('verificarPushParado avisa os masters uma vez com os remetentes parados; nunca lança', async () => {
  const enviados = [];
  const banco = { queryOne: async (_q, [rem]) => rem.includes('tjpb') ? { ultimo: new Date('2026-11-27T22:49:00Z'), recentes: 600 } : { ultimo: new Date('2026-12-04T03:30:00Z'), recentes: 3 } };
  const r = await verificarPushParado({ banco, notificar: async t => { enviados.push(t); return { destinatarios: 2, entregues: 2 }; }, agora: new Date('2026-12-04T11:00:00Z'), env: {} });
  assert.equal(r.parados.length, 1);
  assert.equal(enviados.length, 1);
  assert.match(enviados[0], /pje@tjpb\.jus\.br: último aviso em 27\/11\/2026/);
  assert.equal(montarAlertaPush([]), null);
  const falha = await verificarPushParado({ banco: { queryOne: async () => { throw new Error('x'); } }, notificar: async () => ({}), env: {} });
  assert.equal(falha.erro, 'x');
});
