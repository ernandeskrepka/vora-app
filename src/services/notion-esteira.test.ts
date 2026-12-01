import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";

/* ---------------------------------------------------------------- mocks */

const fila = {
  agendarPublicacao: vi.fn(async () => undefined),
  agendarCorteSemResposta: vi.fn(async () => undefined),
  agendarLembretes: vi.fn(async () => undefined),
  cancelarJobsDoPost: vi.fn(async () => undefined),
};
vi.mock("@/lib/queue/filas.ts", () => fila);

// O Notion e trocado por cards fixos: o que esta em teste e a esteira.
const cardsFalsos = vi.fn();
const corpoFalso = vi.fn();
const trocaDeStatus = vi.fn(async () => undefined);
vi.mock("@/lib/notion/client.ts", async () => {
  const real = await vi.importActual<typeof import("@/lib/notion/client.ts")>(
    "@/lib/notion/client.ts",
  );
  return {
    ...real,
    linhasDaBase: cardsFalsos,
    lerPagina: corpoFalso,
    trocarStatusDaPagina: trocaDeStatus,
  };
});

// O Drive tambem: devolvemos uma imagem de verdade, sem rede.
const baixarMock = vi.fn();
vi.mock("./importar-link.ts", async () => {
  const real = await vi.importActual<typeof import("./importar-link.ts")>(
    "./importar-link.ts",
  );
  return { ...real, baixarDeLink: baixarMock };
});

const { prisma } = await import("@/lib/db.ts");
const { ATOR_EQUIPE, criarClienteCompleto, limparBanco } = await import("@/testes/ajudantes.ts");
const {
  importarCalendarioDoNotion,
  extrairLegenda,
  horaDaPublicacao,
  formatoDoPost,
  linkDaArte,
  cardDaPagina,
} = await import("./notion-esteira.ts");

const BANCO = "https://app.notion.com/p/2ae8b499e74380e3ac09cb163b2dfdf7";

function diaFuturo(dias: number): string {
  const d = new Date(Date.now() + dias * 86_400_000);
  return d.toISOString().slice(0, 10);
}

/** Card no formato cru que o Notion devolve numa consulta de banco. */
function card(opcoes: {
  id: string;
  titulo: string;
  status?: string;
  data?: string | null;
  plataformas?: string[];
  arte?: string | null;
}) {
  return {
    id: opcoes.id,
    url: `https://app.notion.com/p/${opcoes.id}`,
    last_edited_time: new Date().toISOString(),
    properties: {
      "Nome do conteúdo": {
        type: "title",
        title: [{ plain_text: opcoes.titulo }],
      },
      Status: {
        type: "status",
        status: { name: opcoes.status ?? "Aprovado para publicação" },
      },
      "Data de publicação": {
        type: "date",
        date: opcoes.data === null ? null : { start: opcoes.data ?? diaFuturo(3) },
      },
      Plataforma: {
        type: "multi_select",
        multi_select: (opcoes.plataformas ?? ["Instagram"]).map((name) => ({ name })),
      },
      "Vídeo ": { type: "url", url: opcoes.arte === undefined ? null : opcoes.arte },
    },
  };
}

const CORPO_PADRAO = [
  {
    tipo: "callout",
    texto: "Baixar a arte: ARTE.png",
    links: ["https://drive.google.com/file/d/1ARTE123/view?usp=drivesdk"],
  },
  { tipo: "heading_2", texto: "Legenda (copiar e colar)" },
  { tipo: "code", texto: "Legenda vinda do card!\n\n#vora" },
  { tipo: "heading_2", texto: "Observação" },
  { tipo: "paragraph", texto: "Nao usar como legenda." },
];

async function png(): Promise<Buffer> {
  return sharp({
    create: { width: 1080, height: 1350, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .png()
    .toBuffer();
}

beforeEach(async () => {
  await limparBanco();
  vi.clearAllMocks();
  corpoFalso.mockResolvedValue(CORPO_PADRAO);
  baixarMock.mockImplementation(async () => ({
    nome: "arte.png",
    mimeType: "image/png",
    conteudo: await png(),
  }));
});

async function clienteComCalendario() {
  const c = await criarClienteCompleto();
  await prisma.client.update({
    where: { id: c.id },
    data: { notionCalendarId: BANCO },
  });
  return c;
}

/* ---------------------------------------------------------------- unidades */

describe("regras da esteira", () => {
  it("hora: comemorativa 8h, conteudo 18h, sem titulo 15h", () => {
    expect(horaDaPublicacao("Post de Natal da loja")).toBe(8);
    expect(horaDaPublicacao("Black Friday ofertas")).toBe(8);
    expect(horaDaPublicacao("Tour pela loja nova")).toBe(18);
    expect(horaDaPublicacao("(sem titulo)")).toBe(15);
  });

  it("formato: carrossel e reels pelo titulo, video pelo mime, imagem no resto", () => {
    expect(formatoDoPost("Carrossel de ambientes", "image/png")).toBe("CARROSSEL");
    expect(formatoDoPost("Vídeo 02 · Trend", "image/png")).toBe("REELS");
    expect(formatoDoPost("Post simples", "video/mp4")).toBe("REELS");
    expect(formatoDoPost("Post simples", "image/jpeg")).toBe("IMAGEM_UNICA");
  });

  it("legenda vem do bloco de codigo depois do titulo Legenda", () => {
    expect(extrairLegenda(CORPO_PADRAO)).toBe("Legenda vinda do card!\n\n#vora");
  });

  it("sem secao Legenda devolve nulo", () => {
    expect(extrairLegenda([{ tipo: "paragraph", texto: "so texto" }])).toBeNull();
  });

  it("arte: prefere link de ARQUIVO do Drive, do corpo ou das propriedades", () => {
    const c = cardDaPagina(
      card({ id: "x", titulo: "T", arte: "https://drive.google.com/drive/folders/PASTA" }) as never,
    );
    expect(linkDaArte(c, CORPO_PADRAO)).toContain("/file/d/1ARTE123");
    expect(linkDaArte({ ...c, urls: [] }, [{ tipo: "paragraph", texto: "nada" }])).toBeNull();
  });
});

/* ---------------------------------------------------------------- esteira */

describe("importarCalendarioDoNotion", () => {
  it("card aprovado vira post agendado com arte, legenda e link de aprovacao", async () => {
    const c = await clienteComCalendario();
    cardsFalsos.mockResolvedValue([card({ id: "11111111-aaaa-bbbb-cccc-000000000001", titulo: "Tour pela loja" })]);

    const r = await importarCalendarioDoNotion({ clienteId: c.id, ator: ATOR_EQUIPE });

    expect(r.prontos).toBe(1);
    expect(r.criados).toBe(1);
    expect(r.aprovacoesGeradas).toBe(1);

    const post = await prisma.post.findUnique({
      where: { notionCardId: "11111111-aaaa-bbbb-cccc-000000000001" },
      include: { media: true },
    });
    expect(post).not.toBeNull();
    expect(post?.caption).toBe("Legenda vinda do card!\n\n#vora");
    expect(post?.media.length).toBeGreaterThan(0);
    expect(post?.status).toBe("AGUARDANDO_APROVACAO");
    // conteudo comum agenda as 18h no fuso de Sao Paulo (21h UTC)
    expect(post?.scheduledAt.getUTCHours()).toBe(21);
    // cliente tem conexao de Facebook: as duas redes entram
    expect(post?.networks).toEqual(expect.arrayContaining(["INSTAGRAM", "FACEBOOK"]));
  });

  it("nao importa o mesmo card duas vezes", async () => {
    const c = await clienteComCalendario();
    cardsFalsos.mockResolvedValue([card({ id: "11111111-aaaa-bbbb-cccc-000000000002", titulo: "Tour" })]);

    const primeira = await importarCalendarioDoNotion({ clienteId: c.id, ator: ATOR_EQUIPE });
    const segunda = await importarCalendarioDoNotion({ clienteId: c.id, ator: ATOR_EQUIPE });

    expect(primeira.criados).toBe(1);
    expect(segunda.criados).toBe(0);
    expect(segunda.jaImportados).toBe(1);
    expect(await prisma.post.count()).toBe(1);
  });

  it("card sem status de gatilho, sem data ou no passado fica de fora", async () => {
    const c = await clienteComCalendario();
    cardsFalsos.mockResolvedValue([
      card({ id: "11111111-aaaa-bbbb-cccc-000000000003", titulo: "Ainda em edicao", status: "Em edição" }),
      card({ id: "11111111-aaaa-bbbb-cccc-000000000004", titulo: "Sem data", data: null }),
      card({ id: "11111111-aaaa-bbbb-cccc-000000000005", titulo: "Ja passou", data: "2020-01-05" }),
    ]);

    const r = await importarCalendarioDoNotion({ clienteId: c.id, ator: ATOR_EQUIPE });

    expect(r.criados).toBe(0);
    expect(r.prontos).toBe(2); // os dois aprovados (sem data e passado)
    expect(r.avisos.length).toBe(2);
    expect(await prisma.post.count()).toBe(0);
  });

  it("falha no download nao trava: cria rascunho sem criativo e avisa", async () => {
    const c = await clienteComCalendario();
    cardsFalsos.mockResolvedValue([card({ id: "11111111-aaaa-bbbb-cccc-000000000006", titulo: "Tour" })]);
    baixarMock.mockRejectedValue(new Error("arquivo nao esta publico"));

    const r = await importarCalendarioDoNotion({ clienteId: c.id, ator: ATOR_EQUIPE });

    expect(r.criados).toBe(1);
    expect(r.aprovacoesGeradas).toBe(0);
    expect(r.avisos.join(" ")).toContain("nao consegui baixar");
    const post = await prisma.post.findFirst({ include: { media: true } });
    expect(post?.status).toBe("RASCUNHO");
    expect(post?.media.length).toBe(0);
  });

  it("sem calendario configurado, explica o que fazer", async () => {
    const c = await criarClienteCompleto();
    await expect(
      importarCalendarioDoNotion({ clienteId: c.id, ator: ATOR_EQUIPE }),
    ).rejects.toThrow(/Ajustes/);
  });
});
