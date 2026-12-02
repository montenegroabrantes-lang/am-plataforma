// 02/12/2026 — Vínculo direto do PJe de 2º grau na ficha do precatório (frente 4, parte 3).
// Guarda só o identificador numérico interno do PJe (`idProcesso`), como `processos.pje_id_processo`.
// Vem da rotina /varredura-2grau (que abre os autos com o acesso do advogado) ou da ficha, colado à mão.
// O número não dá acesso a nada sozinho: abrir os autos continua exigindo o login do advogado no tribunal.
//
// Uso em src/index.js: await migrar('2026_12_02_precatorio_pje_id', () => db.transaction(tx => aplicarPrecatorioPjeId(tx)));
//
// Só acrescenta uma coluna. Nenhuma linha existente muda.
export async function aplicarPrecatorioPjeId(conexao) {
  await conexao.execute(`ALTER TABLE precatorios ADD COLUMN IF NOT EXISTS pje_id_processo TEXT`);
}
