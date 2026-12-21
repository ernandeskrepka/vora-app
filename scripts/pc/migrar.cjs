// Roda antes do "prisma db push", com a pasta "app" como diretorio atual.
// O db push recusa criar indice unico sem confirmacao, mesmo em coluna nova e
// vazia. Aqui entram so mudancas que somam (coluna nova, indice novo): aceitar
// perda de dados no db push valeria tambem para uma mudanca que apaga coluna.
const fs = require("fs");
const path = require("path");
const { createRequire } = require("module");
const { Client } = createRequire(path.join(process.cwd(), "package.json"))("pg");

const url = (fs.readFileSync(".env", "utf8").match(/^DATABASE_URL=(.*)$/m) || [])[1];

(async () => {
  const banco = new Client({ connectionString: url.trim() });
  await banco.connect();
  try {
    const { rows } = await banco.query(`SELECT to_regclass('"Post"') IS NOT NULL AS existe`);
    if (rows[0].existe) {
      await banco.query('ALTER TABLE "Post" ADD COLUMN IF NOT EXISTS "notionCardId" TEXT');
      await banco.query(
        'CREATE UNIQUE INDEX IF NOT EXISTS "Post_notionCardId_key" ON "Post"("notionCardId")',
      );
    }
    console.log("banco pronto para a atualizacao");
  } finally {
    await banco.end();
  }
})().catch((erro) => {
  console.log("ERRO ao preparar o banco: " + erro.message);
  process.exit(1);
});
