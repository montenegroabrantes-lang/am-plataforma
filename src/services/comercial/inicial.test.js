import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resumoIniciais, detectarIniciais } from './inicial.js';

test('só PDF "INICIAL - ..." conta; a data é a do mais antigo', () => {
  assert.deepEqual(resumoIniciais([
    { nome: 'INICIAL - MARIA - PISO.pdf', tipo: 'application/pdf', criado_em: '2026-11-20T10:00:00Z' },
    { nome: 'Inicial - Maria - FGTS.pdf', tipo: 'application/pdf', criado_em: '2026-11-10T10:00:00Z' },
    { nome: 'INICIAL - MARIA.docx', tipo: 'application/msword' }, { nome: 'PROCURACAO INICIAL.pdf', tipo: 'application/pdf' },
  ]), { total: 2, prontaEm: '2026-11-10T10:00:00Z' });
  assert.deepEqual(resumoIniciais([]), { total: 0, prontaEm: null });
});

test('detector: só pastas em Pendentes; fora dela deixa de afirmar; falha não altera nem derruba', async () => {
  const gravados = [], lidas = [];
  const db = {
    async query() { return [{ id: 'a', drive_pasta_id: 'P1' }, { id: 'b', drive_pasta_id: 'P2' }, { id: 'c', drive_pasta_id: 'FORA', inicial_verificada_em: 'x' },
      { id: 'd', drive_pasta_id: null }, { id: 'e', drive_pasta_id: 'ERRO' }]; },
    async execute(sql, p) { gravados.push([sql.includes('= NULL') ? 'limpa' : 'grava', ...p]); },
  };
  const drive = {
    async listarSubpastas() { return [{ id: 'P1' }, { id: 'P2' }, { id: 'ERRO' }]; },
    async listarArquivos(id) { lidas.push(id); if (id === 'ERRO') throw new Error('sem acesso');
      return id === 'P1' ? [{ nome: 'INICIAL - X.pdf', tipo: 'application/pdf', criado_em: '2026-11-01' }] : []; },
  };
  const agora = new Date('2026-12-02T12:00:00Z');
  const r = await detectarIniciais({ db, drive, env: { GOOGLE_DRIVE_PASTA_PENDENTES: 'PEND' }, agora });
  assert.deepEqual(r, { configurado: true, lidas: 2, prontas: 1, falhas: 1 });
  assert.deepEqual(lidas, ['P1', 'P2', 'ERRO']);
  assert.deepEqual(gravados, [['grava', 'a', agora, 1, '2026-11-01'], ['grava', 'b', agora, 0, null], ['limpa', 'c']]);
  assert.equal((await detectarIniciais({ db, drive, env: {} })).configurado, false);
});
