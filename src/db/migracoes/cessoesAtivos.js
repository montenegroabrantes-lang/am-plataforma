// 01/12/2026: a cessão de crédito passa a aparecer em "Ativos a receber" e na ficha do precatório.
//
// Uso em src/index.js: await migrar('2026_12_01_cessoes_ativos', () => db.transaction(tx => aplicarCessoesAtivos(tx)));
//
// Só acrescenta colunas e afrouxa `processo_id` (a cessão pode ser lançada direto na ficha de um
// precatório sem processo de origem no AM). Nenhuma linha é apagada; as cessões antigas ficam com
// 45% de honorários ressalvados e habilitação "pendente", que são os padrões do escritório.
import { HABILITACOES_CESSAO } from '../../services/cessoes/regras.js';

const lista = valores => valores.map(v => `'${v}'`).join(',');

export async function aplicarCessoesAtivos(conexao) {
  await conexao.execute(`ALTER TABLE cessoes_credito ADD COLUMN IF NOT EXISTS honorarios_percentual NUMERIC(5,2) NOT NULL DEFAULT 45 CHECK (honorarios_percentual BETWEEN 0 AND 100)`);
  await conexao.execute(`ALTER TABLE cessoes_credito ADD COLUMN IF NOT EXISTS habilitacao TEXT NOT NULL DEFAULT 'pendente' CHECK (habilitacao IN (${lista(HABILITACOES_CESSAO)}))`);
  await conexao.execute(`ALTER TABLE cessoes_credito ADD COLUMN IF NOT EXISTS instrumento_link TEXT`);
  await conexao.execute(`ALTER TABLE cessoes_credito ADD COLUMN IF NOT EXISTS recebido_em DATE`);
  await conexao.execute(`ALTER TABLE cessoes_credito ADD COLUMN IF NOT EXISTS recebido_valor NUMERIC(14,2) CHECK (recebido_valor > 0)`);
  await conexao.execute(`ALTER TABLE cessoes_credito ADD COLUMN IF NOT EXISTS precatorio_id UUID REFERENCES precatorios(id) ON DELETE CASCADE`);
  await conexao.execute(`ALTER TABLE cessoes_credito ADD COLUMN IF NOT EXISTS atualizado_em TIMESTAMPTZ`);
  await conexao.execute(`ALTER TABLE cessoes_credito ALTER COLUMN processo_id DROP NOT NULL`);
  await conexao.execute(`ALTER TABLE cessoes_credito DROP CONSTRAINT IF EXISTS cessoes_credito_alvo_check`);
  await conexao.execute(`ALTER TABLE cessoes_credito ADD CONSTRAINT cessoes_credito_alvo_check CHECK (processo_id IS NOT NULL OR precatorio_id IS NOT NULL)`);
  await conexao.execute(`CREATE INDEX IF NOT EXISTS idx_cessoes_precatorio ON cessoes_credito (precatorio_id) WHERE precatorio_id IS NOT NULL`);
}
