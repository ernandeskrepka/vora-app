import { prisma } from "@/lib/db.ts";
import { logger } from "@/lib/logger.ts";
import { registrarAuditoria } from "@/lib/audit.ts";
import { modoDryRun } from "@/lib/meta/index.ts";
import { listarPaginasDaMeta, type PaginaDaMeta } from "@/lib/meta/paginas.ts";
import { idDaPagina, listarBasesDoNotion } from "@/lib/notion/client.ts";
import { clienteDoTitulo } from "@/domain/tarefas.ts";
import { carregarCarteira } from "./carteira-arquivo.ts";
import { criarCliente } from "./clientes.ts";
import { verificarConexao } from "./conexoes.ts";
import { ErroDeRegra } from "./erros.ts";
import { importarCarteira, type ClienteDaCarteira } from "./importacao-carteira.ts";
import type { Ator } from "./transicoes.ts";

const log = logger("conectar-clientes");

/** Cada teste e uma chamada a Meta; em serie, a carteira passaria do tempo do tunel. */
const TESTES_EM_PARALELO = 5;

export type ResultadoConectarTodos = {
  clientesNovos: number;
  prontos: string[];
  calendariosLigados: string[];
  /** O que o sistema nao decide sozinho, uma linha por assunto. */
  pendencias: string[];
};

async function lerPaginas(): Promise<PaginaDaMeta[]> {
  if (modoDryRun()) {
    throw new ErroDeRegra(
      "O sistema esta em modo de teste e nao consulta a Meta. Rode o MODO-REAL.cmd, " +
        "responda 's' na primeira pergunta e tente de novo.",
    );
  }
  return listarPaginasDaMeta();
}

/**
 * Grava o Instagram que a Meta diz pertencer a Pagina do cliente. So troca um
 * ID ja cadastrado quando ele e o da propria Pagina - engano facil de cometer
 * na tela, porque a Meta responde aos dois. Qualquer outro ID fica como esta.
 */
async function ligarInstagram(
  clientId: string,
  pagina: PaginaDaMeta,
  ator: Ator,
): Promise<"ligado" | "sem_instagram" | "outro_id"> {
  if (!pagina.instagram) return "sem_instagram";
  const chave = { clientId_assetType: { clientId, assetType: "INSTAGRAM" as const } };
  const atual = await prisma.metaConnection.findUnique({ where: chave });
  if (atual?.assetId === pagina.instagram.id) return "ligado";
  if (atual && atual.assetId !== pagina.id) return "outro_id";

  const dados = {
    assetId: pagina.instagram.id,
    assetName: pagina.instagram.usuario,
    authMode: "SYSTEM_USER" as const,
    status: "NAO_CONFIGURADO" as const,
  };
  const conexao = await prisma.metaConnection.upsert({
    where: chave,
    create: { clientId, assetType: "INSTAGRAM", ...dados },
    update: dados,
  });
  await registrarAuditoria({
    entityType: "meta_connection",
    entityId: conexao.id,
    action: "conexao_salva",
    actorType: ator.tipo,
    actorUserId: ator.usuarioId ?? null,
    actorName: ator.nome ?? null,
    metadata: {
      clientId,
      assetType: "INSTAGRAM",
      assetId: pagina.instagram.id,
      idAnterior: atual?.assetId ?? null,
      origem: "conectar_todos",
    },
  });
  return "ligado";
}

async function testarConexoes(clientIds: string[]) {
  const conexoes = await prisma.metaConnection.findMany({
    where: { clientId: { in: clientIds } },
    select: { id: true },
  });
  for (let i = 0; i < conexoes.length; i += TESTES_EM_PARALELO) {
    await Promise.all(
      conexoes.slice(i, i + TESTES_EM_PARALELO).map((c) => verificarConexao(c.id)),
    );
  }
}

/** Liga o banco de calendario do Notion quando so ha um candidato para o cliente. */
async function ligarCalendarios(ator: Ator): Promise<{ ligados: string[]; pendencias: string[] }> {
  const semCalendario = await prisma.client.findMany({
    where: { active: true, notionCalendarId: null },
    select: { id: true, name: true },
  });
  if (semCalendario.length === 0) return { ligados: [], pendencias: [] };

  let bases;
  try {
    bases = await listarBasesDoNotion();
  } catch (erro) {
    return {
      ligados: [],
      pendencias: [
        `Notion: calendarios nao ligados (${erro instanceof Error ? erro.message : String(erro)})`,
      ],
    };
  }

  const todos = await prisma.client.findMany({ where: { active: true }, select: { name: true } });
  const calendarios = bases.filter((b) => /calend[aá]rio/i.test(b.titulo));
  const ligados: string[] = [];
  const pendencias: string[] = [];
  for (const cliente of semCalendario) {
    const candidatos = calendarios.filter(
      (b) => clienteDoTitulo(`${b.paginaMae ?? ""} ${b.titulo}`, todos) === cliente.name,
    );
    if (candidatos.length > 1) {
      pendencias.push(
        `${cliente.name}: ${candidatos.length} calendarios no Notion, cole o certo em Ajustes`,
      );
    }
    if (candidatos.length !== 1) continue;
    await prisma.client.update({
      where: { id: cliente.id },
      data: { notionCalendarId: idDaPagina(candidatos[0].id) },
    });
    await registrarAuditoria({
      entityType: "client",
      entityId: cliente.id,
      action: "cliente_atualizado",
      actorType: ator.tipo,
      actorUserId: ator.usuarioId ?? null,
      actorName: ator.nome ?? null,
      metadata: { notionCalendarId: candidatos[0].id, origem: "conectar_todos" },
    });
    ligados.push(cliente.name);
  }
  return { ligados, pendencias };
}

/**
 * Conecta a carteira inteira de uma vez: cadastra os clientes que faltam,
 * descobre o Instagram a partir da Pagina, testa cada conexao na Meta e liga o
 * calendario do Notion. Pode rodar de novo quantas vezes quiser.
 */
export async function conectarTodosOsClientes(input: {
  ator: Ator;
  carteira?: ClienteDaCarteira[];
}): Promise<ResultadoConectarTodos> {
  // Le a Meta antes de gravar: token ruim nao pode deixar cadastro pela metade.
  const paginas = await lerPaginas();
  const porId = new Map(paginas.map((p) => [p.id, p]));

  const carteira = input.carteira ?? (await carregarCarteira());
  const importacao = await importarCarteira(carteira, input.ator);
  const pendencias = carteira
    .filter((c) => c.pendencia)
    .map((c) => `${c.nome}: ${c.pendencia}`);

  const clientes = await prisma.client.findMany({
    where: { active: true },
    orderBy: { name: "asc" },
    include: { metaConnections: true },
  });
  const semAcesso: string[] = [];
  for (const cliente of clientes) {
    const conexaoDaPagina = cliente.metaConnections.find((c) => c.assetType === "FACEBOOK_PAGE");
    if (!conexaoDaPagina) continue;
    const pagina = porId.get(conexaoDaPagina.assetId);
    if (!pagina) {
      semAcesso.push(cliente.name);
      continue;
    }
    const r = await ligarInstagram(cliente.id, pagina, input.ator);
    if (r === "sem_instagram") {
      pendencias.push(`${cliente.name}: a Pagina nao tem Instagram profissional vinculado`);
    } else if (r === "outro_id") {
      pendencias.push(
        `${cliente.name}: o Instagram cadastrado nao e o da Pagina (${pagina.instagram?.usuario ?? pagina.instagram?.id}). Mantive o que estava`,
      );
    }
  }

  if (semAcesso.length > 0) {
    pendencias.push(
      "Sem acesso na Meta (atribua a Pagina e o Instagram ao VORA Publicador): " +
        semAcesso.join(", "),
    );
  }

  await testarConexoes(clientes.map((c) => c.id));
  const calendarios = await ligarCalendarios(input.ator);

  const depois = await prisma.client.findMany({
    where: { active: true },
    orderBy: { name: "asc" },
    include: { metaConnections: true, contacts: true },
  });
  const ligado = (c: (typeof depois)[number], tipo: string) =>
    c.metaConnections.some((m) => m.assetType === tipo && m.status === "CONECTADO");
  const semAprovador = depois.filter((c) => !c.contacts.some((k) => k.isApprover && k.active));
  if (semAprovador.length > 0) {
    pendencias.push(
      `Sem WhatsApp do aprovador (necessario para gerar o link): ${semAprovador.map((c) => c.name).join(", ")}`,
    );
  }

  const resultado = {
    clientesNovos: importacao.clientesCriados,
    prontos: depois
      .filter((c) => ligado(c, "INSTAGRAM") && ligado(c, "FACEBOOK_PAGE"))
      .map((c) => c.name),
    calendariosLigados: calendarios.ligados,
    pendencias: [...pendencias, ...calendarios.pendencias],
  };
  log.info("carteira conectada", {
    clientesNovos: resultado.clientesNovos,
    prontos: resultado.prontos.length,
    pendencias: resultado.pendencias.length,
  });
  return resultado;
}

/** Paginas que o token alcanca e que ainda nao pertencem a nenhum cliente. */
export async function paginasSemCliente(): Promise<PaginaDaMeta[]> {
  const paginas = await lerPaginas();
  const usadas = await prisma.metaConnection.findMany({
    where: { assetType: "FACEBOOK_PAGE" },
    select: { assetId: true },
  });
  const ids = new Set(usadas.map((u) => u.assetId));
  return paginas
    .filter((p) => !ids.has(p.id))
    .sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
}

/** Cria um cliente para cada Pagina escolhida e ja o deixa conectado. */
export async function criarClientesDasPaginas(input: {
  paginaIds: string[];
  ator: Ator;
}): Promise<{ criados: string[] }> {
  if (input.paginaIds.length === 0) throw new ErroDeRegra("Marque ao menos uma Pagina.");
  const escolhidas = new Set(input.paginaIds);
  const paginas = (await paginasSemCliente()).filter((p) => escolhidas.has(p.id));

  const ids: string[] = [];
  for (const pagina of paginas) {
    const cliente = await criarCliente({ nome: pagina.nome, contatos: [], ator: input.ator });
    await prisma.metaConnection.create({
      data: {
        clientId: cliente.id,
        assetType: "FACEBOOK_PAGE",
        assetId: pagina.id,
        assetName: pagina.nome,
        authMode: "SYSTEM_USER",
        status: "NAO_CONFIGURADO",
      },
    });
    await ligarInstagram(cliente.id, pagina, input.ator);
    ids.push(cliente.id);
  }
  await testarConexoes(ids);
  return { criados: paginas.map((p) => p.nome) };
}
