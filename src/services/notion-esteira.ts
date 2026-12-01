import { prisma } from "@/lib/db.ts";
import { logger } from "@/lib/logger.ts";
import { registrarAuditoria } from "@/lib/audit.ts";
import {
  idDaPagina,
  lerPagina,
  linhasDaBase,
  trocarStatusDaPagina,
  type LinhaDaPagina,
  type PaginaDaBase,
  type PropriedadeNotion,
} from "@/lib/notion/client.ts";
import { limparTitulo } from "@/domain/tarefas.ts";
import type { PostFormat, Network } from "@/lib/tipos.ts";
import { baixarDeLink } from "./importar-link.ts";
import { criarPost, enviarParaAprovacao } from "./posts.ts";
import { ErroDeRegra } from "./erros.ts";
import type { Ator } from "./transicoes.ts";

/**
 * Esteira Notion -> painel: le o banco "Calendario de conteudo" do cliente,
 * pega os cards com status "Aprovado para publicacao" e cria o post pronto:
 * arte baixada do Drive, legenda do card, agendado na data, com o link de
 * aprovacao gerado. A Pamela revisa e manda ao cliente - nada e enviado
 * sozinho, e a regra de ouro continua: sem aprovacao registrada, nada sai.
 */

const log = logger("notion-esteira");

export const STATUS_GATILHO = "aprovado para publicacao";
const STATUS_PUBLICADO_NO_NOTION = "Publicado";

function normalizar(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();
}

/* ------------------------------------------------ leitura do card */

type Texto = { plain_text?: string };

function textoDe(valor: unknown): string {
  return Array.isArray(valor)
    ? (valor as Texto[]).map((t) => t.plain_text ?? "").join("")
    : "";
}

export type CardDoCalendario = {
  id: string;
  url: string;
  titulo: string;
  status: string | null;
  /** Nome exato da propriedade de status (para escrever de volta). */
  statusPropriedade: string | null;
  plataformas: string[];
  /** Data crua "2026-11-13" ou "2026-11-13T17:00:00..." */
  dataBruta: string | null;
  comHora: boolean;
  /** Todos os enderecos de propriedades tipo url. */
  urls: string[];
  arquivado: boolean;
};

const NOME_DATA = /public|postag|agend|data/i;
const NOME_STATUS = /status|situa|etapa|fase/i;
const NOME_PLATAFORMA = /plataforma|rede|canal/i;

export function cardDaPagina(pagina: PaginaDaBase): CardDoCalendario {
  const props = Object.entries(pagina.properties ?? {});
  const porTipo = (tipo: string) => props.filter(([, p]) => p.type === tipo);

  const titulo = porTipo("title")[0]?.[1];

  const statusProp =
    porTipo("status").find(([n]) => NOME_STATUS.test(n)) ??
    porTipo("status")[0] ??
    porTipo("select").find(([n]) => NOME_STATUS.test(n));
  const statusNome =
    (statusProp?.[1][statusProp[1].type] as { name?: string } | null | undefined)?.name ?? null;

  const datas = porTipo("date");
  const dataProp = datas.find(([n]) => NOME_DATA.test(n)) ?? datas[0];
  const dataValor = dataProp?.[1].date as { start?: string | null } | null | undefined;
  const dataBruta = dataValor?.start ?? null;

  const plataformaProp = porTipo("multi_select").find(([n]) => NOME_PLATAFORMA.test(n));
  const plataformas = ((plataformaProp?.[1].multi_select ?? []) as Array<{ name?: string }>)
    .map((o) => o.name ?? "")
    .filter(Boolean);

  const urls = porTipo("url")
    .map(([, p]: [string, PropriedadeNotion]) => (p.url as string | null) ?? "")
    .filter(Boolean);

  return {
    id: pagina.id,
    url: pagina.url,
    titulo: limparTitulo(textoDe(titulo?.title)) || "(sem titulo)",
    status: statusNome,
    statusPropriedade: statusProp?.[0] ?? null,
    plataformas,
    dataBruta,
    comHora: Boolean(dataBruta && dataBruta.length > 10),
    urls,
    arquivado: Boolean(pagina.archived || pagina.in_trash),
  };
}

/* ------------------------------------------------ regras de montagem */

const COMEMORATIVA =
  /natal|ano novo|reveillon|r[eé]veillon|black ?friday|p[aá]scoa|carnaval|festa junina|dia d[aoe]s? |aniversari|feriado|comemorativ|m[aã]es|pais|crian[cç]as|namorados|consciencia negra|outubro rosa|novembro azul/i;

/**
 * Hora da publicacao quando o card so tem o dia:
 * data comemorativa as 8h, conteudo as 18h, 15h quando nao da para dizer.
 */
export function horaDaPublicacao(titulo: string): number {
  if (!titulo || titulo === "(sem titulo)") return 15;
  return COMEMORATIVA.test(titulo) ? 8 : 18;
}

/** Monta a data/hora de agendamento no fuso de Sao Paulo. */
export function quandoPublicar(card: CardDoCalendario): Date | null {
  if (!card.dataBruta) return null;
  if (card.comHora) {
    const d = new Date(card.dataBruta);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const hora = horaDaPublicacao(card.titulo);
  const d = new Date(`${card.dataBruta}T${String(hora).padStart(2, "0")}:00:00-03:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Primeiro link de ARQUIVO do Drive entre as propriedades e o corpo do card. */
export function linkDaArte(card: CardDoCalendario, linhas: LinhaDaPagina[]): string | null {
  const doCorpo = linhas.flatMap((l) => l.links ?? []);
  const candidatos = [...card.urls, ...doCorpo];
  return (
    candidatos.find((u) => /drive\.google\.com\/file\/d\//.test(u)) ??
    candidatos.find((u) => /drive\.google\.com\/(uc|open)\?/.test(u)) ??
    null
  );
}

/**
 * Legenda do card: o que vier depois de um titulo "Legenda" (bloco de codigo
 * ou paragrafos), ate o proximo titulo.
 */
export function extrairLegenda(linhas: LinhaDaPagina[]): string | null {
  const inicio = linhas.findIndex(
    (l) => l.tipo.startsWith("heading") && /legenda/i.test(l.texto),
  );
  if (inicio === -1) return null;

  const partes: string[] = [];
  for (const linha of linhas.slice(inicio + 1)) {
    if (linha.tipo.startsWith("heading")) break;
    if (linha.tipo === "code") return linha.texto.trim() || null;
    if (linha.tipo === "paragraph" || linha.tipo.endsWith("list_item")) {
      partes.push(linha.texto);
    }
  }
  const junto = partes.join("\n\n").trim();
  return junto || null;
}

export function formatoDoPost(titulo: string, mimeType: string | null): PostFormat {
  if (/carrossel|carousel/i.test(titulo)) return "CARROSSEL";
  if (/reels|v[ií]deo/i.test(titulo)) return "REELS";
  if (mimeType?.startsWith("video/")) return "REELS";
  return "IMAGEM_UNICA";
}

/* ------------------------------------------------ a esteira */

export type ResultadoDaEsteira = {
  cliente: string;
  cards: number;
  prontos: number;
  criados: number;
  jaImportados: number;
  aprovacoesGeradas: number;
  avisos: string[];
};

export async function importarCalendarioDoNotion(input: {
  clienteId: string;
  ator: Ator;
  agora?: Date;
}): Promise<ResultadoDaEsteira> {
  const cliente = await prisma.client.findUniqueOrThrow({ where: { id: input.clienteId } });
  const bancoId = cliente.notionCalendarId ? idDaPagina(cliente.notionCalendarId) : null;
  if (!bancoId) {
    throw new ErroDeRegra(
      "Esse cliente nao tem o Calendario de conteudo do Notion configurado. " +
        "Cole o link do banco em Ajustes.",
    );
  }

  const agora = input.agora ?? new Date();
  const paginas = await linhasDaBase(bancoId);
  const r: ResultadoDaEsteira = {
    cliente: cliente.name,
    cards: paginas.length,
    prontos: 0,
    criados: 0,
    jaImportados: 0,
    aprovacoesGeradas: 0,
    avisos: [],
  };

  for (const pagina of paginas) {
    const card = cardDaPagina(pagina);
    if (card.arquivado) continue;
    if (normalizar(card.status ?? "") !== STATUS_GATILHO) continue;
    r.prontos++;

    const existente = await prisma.post.findUnique({ where: { notionCardId: card.id } });
    if (existente) {
      r.jaImportados++;
      continue;
    }

    const quando = quandoPublicar(card);
    if (!quando) {
      r.avisos.push(`"${card.titulo}": sem data de publicacao no card - pulado.`);
      continue;
    }
    if (quando.getTime() < agora.getTime()) {
      r.avisos.push(`"${card.titulo}": a data (${card.dataBruta}) ja passou - pulado.`);
      continue;
    }

    const temInstagram = card.plataformas.some((p) => /instagram/i.test(p));
    if (!temInstagram && card.plataformas.length > 0) {
      r.avisos.push(
        `"${card.titulo}": plataformas (${card.plataformas.join(", ")}) sem Instagram - pulado.`,
      );
      continue;
    }
    const networks: Network[] = ["INSTAGRAM"];
    const temFacebook = await prisma.metaConnection.findFirst({
      where: { clientId: cliente.id, assetType: "FACEBOOK_PAGE" },
      select: { id: true },
    });
    if (temFacebook) networks.push("FACEBOOK");

    const linhas = await lerPagina(card.id).catch(() => [] as LinhaDaPagina[]);
    const legenda = extrairLegenda(linhas);
    const arte = linkDaArte(card, linhas);

    const arquivos = [];
    if (arte) {
      try {
        arquivos.push(await baixarDeLink(arte));
      } catch (erro) {
        r.avisos.push(
          `"${card.titulo}": nao consegui baixar a arte (${erro instanceof Error ? erro.message : "erro"}). Post criado sem criativo.`,
        );
      }
    } else {
      r.avisos.push(`"${card.titulo}": card sem link de ARQUIVO do Drive. Post criado sem criativo.`);
    }
    if (!legenda) {
      r.avisos.push(`"${card.titulo}": card sem secao "Legenda" - usei o titulo como legenda.`);
    }

    const dados = {
      clientId: cliente.id,
      caption: legenda ?? card.titulo,
      formato: formatoDoPost(card.titulo, arquivos[0]?.mimeType ?? null),
      networks,
      scheduledAt: quando,
    };
    let postId: string;
    try {
      ({ postId } = await criarPost({ dados, arquivos, ator: input.ator }));
    } catch (erro) {
      if (arquivos.length === 0 || !(erro instanceof ErroDeRegra)) throw erro;
      // Arte reprovada na validacao (dimensao, duracao...): o card nao pode
      // travar o lote. Cria o rascunho sem criativo e avisa a equipe.
      r.avisos.push(
        `"${card.titulo}": a arte do Drive foi reprovada (${erro.message}). Post criado sem criativo.`,
      );
      arquivos.length = 0;
      ({ postId } = await criarPost({ dados, arquivos: [], ator: input.ator }));
    }
    await prisma.post.update({ where: { id: postId }, data: { notionCardId: card.id } });
    r.criados++;

    if (arquivos.length > 0) {
      try {
        await enviarParaAprovacao({ postId, ator: input.ator, motivo: "primeiro_envio" });
        r.aprovacoesGeradas++;
      } catch (erro) {
        r.avisos.push(
          `"${card.titulo}": post criado, mas sem link de aprovacao (${erro instanceof Error ? erro.message : "erro"}).`,
        );
      }
    }
  }

  await registrarAuditoria({
    entityType: "client",
    entityId: cliente.id,
    action: "esteira_notion",
    actorType: input.ator.tipo,
    actorUserId: input.ator.usuarioId ?? null,
    actorName: input.ator.nome ?? null,
    metadata: {
      cards: r.cards,
      prontos: r.prontos,
      criados: r.criados,
      avisos: r.avisos.length,
    },
  });

  log.info("esteira do notion rodou", {
    clientId: cliente.id,
    criados: r.criados,
    avisos: r.avisos.length,
  });
  return r;
}

/**
 * Depois que um post importado publica de verdade, marca "Publicado" no card
 * do Notion. Melhor esforco: falha vira log, nunca derruba a publicacao.
 */
export async function marcarPublicadoNoNotion(postId: string): Promise<void> {
  try {
    const post = await prisma.post.findUnique({
      where: { id: postId },
      select: { notionCardId: true },
    });
    if (!post?.notionCardId) return;
    await trocarStatusDaPagina({
      pageId: post.notionCardId,
      propriedade: "Status",
      status: STATUS_PUBLICADO_NO_NOTION,
    });
    log.info("card do notion marcado como publicado", { postId });
  } catch (erro) {
    log.warn("nao consegui marcar o card do notion como publicado", {
      postId,
      erro: erro instanceof Error ? erro.message : String(erro),
    });
  }
}
