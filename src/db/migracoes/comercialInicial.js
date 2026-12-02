// 02/12/2026 — coluna "Inicial" do quadro Comercial (frente 4, parte 4). Só acrescenta colunas.
//  inicial_verificada_em: última vez em que o sistema leu a pasta em Pendentes (NULL = não dá para afirmar).
//  inicial_pronta_em: data do primeiro PDF "INICIAL - ..."; inicial_total: quantos há na pasta.
export async function aplicarComercialInicial(conexao) {
  await conexao.execute(`ALTER TABLE onboardings_contrato ADD COLUMN IF NOT EXISTS inicial_verificada_em TIMESTAMPTZ`);
  await conexao.execute(`ALTER TABLE onboardings_contrato ADD COLUMN IF NOT EXISTS inicial_pronta_em TIMESTAMPTZ`);
  await conexao.execute(`ALTER TABLE onboardings_contrato ADD COLUMN IF NOT EXISTS inicial_total INTEGER`);
}
