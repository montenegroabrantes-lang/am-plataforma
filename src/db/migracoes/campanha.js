// 04/12/2026 — Base da campanha dos Temas 551 e 916 (spec `AM - Spec Base da Campanha Temas 551 e 916.md`).
// Servidores temporários das listas de captação (educação e saúde), para a equipe achar uma pessoa
// pelo nome e ver na hora a estimativa indicativa do caso, a lei local e o teto de RPV do ente.
//
// Uso em src/index.js: await migrar('2026_12_04_campanha', () => db.transaction(tx => aplicarCampanha(tx)));
//
// Só acrescenta três tabelas e grava os 11 entes da seção 8 da skill listas-temporarios-por-estado
// (lei e teto conferidos em 04/12/2026; o que não foi conferido fica sem valor). Nenhuma linha
// existente muda. Não guarda CPF, telefone, e-mail nem endereço: esses ficam no Drive.
export const ENTES_INICIAIS = [
  ['PB-ESTADO', 'PB', 'Estado da Paraíba', 'Lei 13.532/2024 (19/12/2024)', 'art. 4º: 1 ano, prorrogável por mais 1', 24,
    'A Lei 12.563/2023 (até 4 anos) vigorou de 03/03/2023 a 19/12/2024 e foi suspensa pelo TJPB em 27/11/2024; contratos feitos por ela só podiam ser prorrogados até 27/11/2025 (art. 17, parágrafo único, da Lei 13.532). Lei anterior a 2023 não conferida.',
    true, 16210.00, '10 salários mínimos, Lei 7.486/2003', true],
  ['PB-UEPB', 'PB', 'Universidade Estadual da Paraíba', null, null, null, null, false, null, 'provavelmente igual ao do Estado da PB', false],
  ['PB-JOAO-PESSOA', 'PB', 'Município de João Pessoa', null, null, null, null, false, null, 'provavelmente o teto do RGPS', false],
  ['PB-CAMPINA-GRANDE', 'PB', 'Município de Campina Grande', null, null, null, null, false, null, null, false],
  ['PB-MUNICIPIOS', 'PB', 'Demais municípios da Paraíba', null, null, null, 'Lei e teto variam por município: conferir caso a caso quando o cliente chegar.', false, null, 'varia por município', false],
  ['PE-ESTADO', 'PE', 'Estado de Pernambuco', null, null, null, 'CTD de Pernambuco: ver a skill temas-551-916-stf-am.', false, null, null, false],
  ['PE-JABOATAO', 'PE', 'Município de Jaboatão dos Guararapes', null, null, null, null, false, null, null, false],
  ['MA-ESTADO', 'MA', 'Estado do Maranhão', 'Lei 6.915/1997, texto consolidado (STC, 10/09/2026)', 'art. 4º, II e § 1º: 12 meses, prorrogável até 4 anos', 48,
    'Professor no art. 2º, VII; recontratação permitida (art. 9º, III). A ADI 3247 deu interpretação conforme ao texto original.',
    true, 32420.00, '20 salários mínimos, Ato TJMA 7/2013', true],
  ['AL-ESTADO', 'AL', 'Estado de Alagoas', 'Lei 7.966/2018', 'art. 4º: até 24 meses, sem prorrogação para o inciso IV', 24,
    'Recontratação só depois de 24 meses (art. 9º, III). Teto de RPV baixo: muita condenação vira precatório, salvo renúncia ao excedente.',
    true, 8475.55, 'maior benefício do RGPS, Lei 7.154/2010', true],
  ['RN-ESTADO', 'RN', 'Estado do Rio Grande do Norte', 'Lei 9.353/2010, na redação da Lei 11.328/2022', '24 meses, prorrogável por mais 24', 48,
    null, true, 32420.00, '20 salários mínimos; 60 para maiores de 60 anos (ADI 5.706)', true],
  ['RN-NATAL', 'RN', 'Município de Natal', 'Lei 7.561/2023', '24 meses; 48 para contratos renovados automaticamente em 2023', 24,
    'A Lei 7.561/2023 renovou contratos por até dois períodos de 12 meses.', true, null, null, false],
];

export async function aplicarCampanha(conexao) {
  await conexao.execute(`CREATE TABLE IF NOT EXISTS campanha_entes (
    codigo                  TEXT PRIMARY KEY,
    uf                      TEXT NOT NULL,
    nome                    TEXT NOT NULL,
    lei                     TEXT,
    artigo_prazo            TEXT,
    prazo_meses             INTEGER,
    lei_obs                 TEXT,
    lei_conferida           BOOLEAN NOT NULL DEFAULT false,
    teto_rpv                NUMERIC(12,2),
    teto_base               TEXT,
    teto_conferido          BOOLEAN NOT NULL DEFAULT false,
    remuneracao_referencia  NUMERIC(12,2),
    atualizado_em           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    atualizado_por          UUID,
    CONSTRAINT campanha_teto_conferido CHECK (teto_conferido = false OR teto_rpv IS NOT NULL)
  )`);
  await conexao.execute(`CREATE TABLE IF NOT EXISTS campanha_pessoas (
    id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    chave      TEXT NOT NULL UNIQUE,
    nome       TEXT NOT NULL,
    criado_em  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await conexao.execute(`CREATE INDEX IF NOT EXISTS idx_campanha_pessoas_chave ON campanha_pessoas (chave text_pattern_ops)`);
  await conexao.execute(`CREATE TABLE IF NOT EXISTS campanha_vinculos (
    id                        UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    pessoa_id                 UUID NOT NULL REFERENCES campanha_pessoas(id) ON DELETE CASCADE,
    ente_codigo               TEXT NOT NULL REFERENCES campanha_entes(codigo),
    cargo_chave               TEXT NOT NULL DEFAULT '',
    municipio                 TEXT,
    categoria                 TEXT,
    cargo                     TEXT,
    orgao                     TEXT,
    situacao                  TEXT CHECK (situacao IN ('ativo','desligado')),
    inicio                    DATE,
    inicio_e_primeiro_visto   BOOLEAN NOT NULL DEFAULT false,
    saida                     DATE,
    ultimo_visto              DATE,
    meses_vinculo             INTEGER,
    meses_minimo              INTEGER,
    faixa_lista               TEXT,
    prioridade                TEXT,
    lista                     TEXT,
    lote                      TEXT,
    enviado                   BOOLEAN NOT NULL DEFAULT false,
    contato                   TEXT CHECK (contato IN ('com contato','retornou sem contato','enviado, sem retorno','não enviado')),
    remuneracao               NUMERIC(12,2),
    remuneracao_fonte         TEXT,
    periodo_fonte             TEXT,
    observacao                TEXT,
    fonte                     TEXT,
    carga_id                  TEXT NOT NULL,
    atualizado_em             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT campanha_vinculo_unico UNIQUE (pessoa_id, ente_codigo, cargo_chave)
  )`);
  await conexao.execute(`CREATE INDEX IF NOT EXISTS idx_campanha_vinculos_pessoa ON campanha_vinculos (pessoa_id)`);
  await conexao.execute(`CREATE INDEX IF NOT EXISTS idx_campanha_vinculos_carga ON campanha_vinculos (carga_id)`);
  for (const e of ENTES_INICIAIS) {
    await conexao.execute(`INSERT INTO campanha_entes (codigo, uf, nome, lei, artigo_prazo, prazo_meses, lei_obs, lei_conferida, teto_rpv, teto_base, teto_conferido)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (codigo) DO NOTHING`, e);
  }
}
