import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.META_DRY_RUN = "false";
process.env.META_SYSTEM_USER_TOKEN = "token-de-teste";
process.env.NOTION_TOKEN = "notion-de-teste";

const { prisma } = await import("@/lib/db.ts");
const { ATOR_EQUIPE, limparBanco } = await import("@/testes/ajudantes.ts");
const { conectarTodosOsClientes, criarClientesDasPaginas, paginasSemCliente } =
  await import("./conectar-clientes.ts");

const CARTEIRA = [
  { nome: "Espaco Moveis", ativos: [{ tipo: "FACEBOOK_PAGE" as const, id: "100" }] },
  { nome: "Laboratorio Fleming", ativos: [{ tipo: "FACEBOOK_PAGE" as const, id: "999" }] },
];

const PAGINAS = [
  { id: "100", name: "Espaco Moveis", instagram_business_account: { id: "178100", username: "espaco" } },
  { id: "200", name: "Vora", instagram_business_account: { id: "178200", username: "vora" } },
];
const EXTRA = { id: "300", name: "Speasy" };

let bases: Array<{ id: string; mae: string }>;
let tokenMorto: boolean;

const json = (corpo: unknown, status = 200) =>
  new Response(JSON.stringify(corpo), { status });

/** Meta e Notion respondendo como as APIs reais, inclusive em duas paginas. */
async function redeFalsa(entrada: unknown): Promise<Response> {
  const url = new URL(String(entrada));
  if (url.hostname === "api.notion.com") {
    if (url.pathname.endsWith("/search")) {
      return json({
        results: bases.map((b) => ({
          id: b.id,
          title: [{ plain_text: "Calendário de conteúdo" }],
          parent: { type: "block_id", block_id: `bloco-${b.id}` },
        })),
        has_more: false,
        next_cursor: null,
      });
    }
    const id = url.pathname.split("/").pop() ?? "";
    if (url.pathname.includes("/blocks/")) {
      return json({ parent: { type: "page_id", page_id: id.replace("bloco-", "") } });
    }
    const mae = bases.find((b) => b.id === id)?.mae ?? "";
    return json({ properties: { t: { type: "title", title: [{ plain_text: mae }] } } });
  }

  if (tokenMorto) return json({ error: { message: "Token expirado", code: 190 } }, 401);
  const caminho = url.pathname.split("/").slice(2).join("/");
  if (caminho === "me/accounts") {
    expect(url.searchParams.get("fields")).not.toContain("access_token");
    return url.searchParams.get("after")
      ? json({ data: [EXTRA] })
      : json({ data: PAGINAS, paging: { next: "x", cursors: { after: "c1" } } });
  }
  const pedeInstagram = url.searchParams.get("fields")?.includes("media_count");
  if (caminho === "999") return json({ error: { message: "Sem acesso", code: 10 } }, 403);
  if (pedeInstagram && !caminho.startsWith("178")) {
    return json({ error: { message: "nonexisting field (media_count)", code: 100 } }, 400);
  }
  return json({ id: caminho, name: `ativo ${caminho}` });
}

const conectar = () => conectarTodosOsClientes({ ator: ATOR_EQUIPE, carteira: CARTEIRA });

beforeEach(async () => {
  await limparBanco();
  tokenMorto = false;
  bases = [{ id: "2ae8b499e74380e3ac09cb163b2dfdf7", mae: "Espaço Moveis" }];
  vi.stubGlobal("fetch", vi.fn(redeFalsa));
});
afterEach(() => vi.unstubAllGlobals());

describe("conectar todos os clientes", () => {
  it("descobre o Instagram pela Pagina, testa e liga o calendario", async () => {
    const r = await conectar();

    expect(r.clientesNovos).toBe(2);
    expect(r.prontos).toEqual(["Espaco Moveis"]);
    expect(r.calendariosLigados).toEqual(["Espaco Moveis"]);
    const ig = await prisma.metaConnection.findFirst({ where: { assetType: "INSTAGRAM" } });
    expect(ig).toMatchObject({ assetId: "178100", status: "CONECTADO" });
  });

  it("Pagina fora do alcance do token vira pendencia, nao conexao pronta", async () => {
    const r = await conectar();
    expect(r.pendencias.join("\n")).toMatch(/Sem acesso na Meta .*Laboratorio Fleming/);
    const fleming = await prisma.metaConnection.findFirst({ where: { assetId: "999" } });
    expect(fleming?.status).toBe("SEM_PERMISSAO");
  });

  it("rodar de novo nao duplica nada", async () => {
    await conectar();
    const r = await conectar();
    expect(r.clientesNovos).toBe(0);
    expect(await prisma.client.count()).toBe(2);
    expect(await prisma.metaConnection.count()).toBe(3);
  });

  it("corrige o Instagram cadastrado com o ID da Pagina e respeita outro ID", async () => {
    await conectar();
    const ig = await prisma.metaConnection.findFirstOrThrow({ where: { assetType: "INSTAGRAM" } });
    await prisma.metaConnection.update({ where: { id: ig.id }, data: { assetId: "100" } });
    await conectar();
    const buscar = () => prisma.metaConnection.findUniqueOrThrow({ where: { id: ig.id } });
    expect((await buscar()).assetId).toBe("178100");

    await prisma.metaConnection.update({ where: { id: ig.id }, data: { assetId: "178555" } });
    const r = await conectar();
    expect((await buscar()).assetId).toBe("178555");
    expect(r.pendencias.join("\n")).toMatch(/nao e o da Pagina/);
  });

  it("dois calendarios para o mesmo cliente: nao escolhe por conta propria", async () => {
    bases.push({ id: "3ae8b499e74380e3ac09cb163b2dfdf7", mae: "Espaço Moveis" });
    const r = await conectar();
    expect(r.calendariosLigados).toEqual([]);
    expect(r.pendencias.join("\n")).toMatch(/2 calendarios/);
  });

  it("token invalido falha antes de cadastrar qualquer coisa", async () => {
    tokenMorto = true;
    await expect(conectar()).rejects.toThrow(/expirado/);
    expect(await prisma.client.count()).toBe(0);
  });

  it("lista Paginas sem cliente (todas as folhas) e cria so as marcadas", async () => {
    await conectar();
    expect((await paginasSemCliente()).map((p) => p.nome)).toEqual(["Speasy", "Vora"]);

    const r = await criarClientesDasPaginas({ paginaIds: ["200"], ator: ATOR_EQUIPE });
    expect(r.criados).toEqual(["Vora"]);
    const vora = await prisma.client.findFirstOrThrow({
      where: { name: "Vora" },
      include: { metaConnections: true },
    });
    expect(vora.metaConnections.map((c) => c.status)).toEqual(["CONECTADO", "CONECTADO"]);
    expect((await paginasSemCliente()).map((p) => p.nome)).toEqual(["Speasy"]);
  });
});
