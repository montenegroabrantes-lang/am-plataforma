import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aplicarCessoesAtivos } from './cessoesAtivos.js';

test('cessões em ativos: só acrescenta colunas e afrouxa o processo, sem apagar nada', async () => {
  const sqls = [];
  await aplicarCessoesAtivos({ execute: async sql => { sqls.push(sql.replace(/\s+/g, ' ').trim()); } });
  const tudo = sqls.join('\n');
  for (const coluna of ['honorarios_percentual', 'habilitacao', 'instrumento_link', 'recebido_em', 'recebido_valor', 'precatorio_id', 'atualizado_em']) {
    assert.match(tudo, new RegExp(`ADD COLUMN IF NOT EXISTS ${coluna} `));
  }
  assert.match(tudo, /honorarios_percentual NUMERIC\(5,2\) NOT NULL DEFAULT 45/);
  assert.match(tudo, /habilitacao IN \('pendente','protocolada','deferida'\)/);
  assert.match(tudo, /ALTER COLUMN processo_id DROP NOT NULL/);
  assert.match(tudo, /CHECK \(processo_id IS NOT NULL OR precatorio_id IS NOT NULL\)/);
  assert.match(tudo, /precatorio_id UUID REFERENCES precatorios\(id\) ON DELETE CASCADE/);
  for (const s of sqls) assert.doesNotMatch(s, /\b(DROP TABLE|DELETE FROM|UPDATE \w+ SET|TRUNCATE|DROP COLUMN)\b/i);
});
