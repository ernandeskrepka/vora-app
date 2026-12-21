"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { contextoDaRequisicao, exigirAdmin, exigirUsuario } from "@/lib/auth.ts";
import {
  adicionarContato,
  atualizarCliente,
  criarCliente,
  removerContato,
} from "@/services/clientes.ts";
import { salvarConexao, verificarConexao } from "@/services/conexoes.ts";
import { ErroDeRegra } from "@/services/erros.ts";
import type { Ator } from "@/services/transicoes.ts";
import type { MetaAssetType, MetaAuthMode } from "@/lib/tipos.ts";

export type EstadoSimples = { erro?: string; sucesso?: string } | null;

async function atorAtual(): Promise<Ator> {
  const usuario = await exigirUsuario();
  const contexto = await contextoDaRequisicao();
  return {
    tipo: "USUARIO",
    usuarioId: usuario.id,
    nome: usuario.name,
    ipAddress: contexto.ipAddress,
    userAgent: contexto.userAgent,
  };
}

function mensagem(erro: unknown) {
  if (erro instanceof ErroDeRegra) return erro.message;
  return erro instanceof Error
    ? erro.message
    : "Nao foi possivel concluir a acao.";
}

export async function acaoCriarCliente(
  _estado: EstadoSimples,
  dados: FormData,
): Promise<EstadoSimples> {
  const ator = await atorAtual();
  let id: string;
  try {
    const cliente = await criarCliente({
      nome: String(dados.get("nome") ?? ""),
      notas: String(dados.get("notas") ?? ""),
      contatos: [
        {
          nome: String(dados.get("contatoNome") ?? ""),
          telefone: String(dados.get("contatoTelefone") ?? ""),
          aprovador: true,
          lembretes: true,
        },
      ],
      ator,
    });
    id = cliente.id;
  } catch (erro) {
    return { erro: mensagem(erro) };
  }
  revalidatePath("/clientes");
  redirect(`/clientes/${id}`);
}

export async function acaoAtualizarCliente(dados: FormData) {
  const ator = await atorAtual();
  const clienteId = String(dados.get("clienteId") ?? "");
  await atualizarCliente({
    clienteId,
    nome: String(dados.get("nome") ?? "") || undefined,
    notas: String(dados.get("notas") ?? ""),
    ativo: dados.get("ativo") === "sim",
    notionPageId: String(dados.get("notionPageId") ?? ""),
    notionCalendarId: String(dados.get("notionCalendarId") ?? ""),
    ator,
  });
  revalidatePath(`/clientes/${clienteId}`);
}

/**
 * Esteira do calendario: importa cards "Aprovado para publicacao" do banco
 * Calendario de conteudo do cliente como posts prontos para aprovacao.
 */
export async function acaoImportarEsteiraNotion(
  _estado: EstadoSimples,
  dados: FormData,
): Promise<EstadoSimples> {
  const ator = await atorAtual();
  const clienteId = String(dados.get("clienteId") ?? "");
  try {
    const { importarCalendarioDoNotion } = await import("@/services/notion-esteira.ts");
    const r = await importarCalendarioDoNotion({ clienteId, ator });
    revalidatePath(`/clientes/${clienteId}/posts`);
    revalidatePath(`/clientes/${clienteId}/planejamento`);
    revalidatePath(`/clientes/${clienteId}`);
    revalidatePath("/calendario");
    const avisos = r.avisos.length > 0 ? ` Avisos: ${r.avisos.join(" | ")}` : "";
    return {
      sucesso:
        `Calendario lido: ${r.cards} card(s), ${r.prontos} pronto(s) para publicacao, ` +
        `${r.criados} post(s) criado(s), ${r.aprovacoesGeradas} com link de aprovacao` +
        (r.jaImportados > 0 ? `, ${r.jaImportados} ja importado(s) antes` : "") +
        `.${avisos}`,
    };
  } catch (erro) {
    return { erro: mensagem(erro) };
  }
}

/**
 * Puxa o calendario do cliente no Notion para o planejamento.
 * Nao mexe no que ja virou post: mudar data de post agendado passa pelo
 * reagendamento, que invalida a aprovacao.
 */
export async function acaoSincronizarNotion(
  _estado: EstadoSimples,
  dados: FormData,
): Promise<EstadoSimples> {
  const ator = await atorAtual();
  const clienteId = String(dados.get("clienteId") ?? "");
  try {
    const { sincronizarCalendarioDoNotion } =
      await import("@/services/notion-planejamento.ts");
    const criarPostos = dados.get("criarPostos") === "sim";
    const hora = Number(String(dados.get("hora") ?? "9"));
    const r = await sincronizarCalendarioDoNotion({
      clienteId,
      ator,
      criarPostos,
      hora: Number.isFinite(hora) && hora >= 0 && hora <= 23 ? hora : 9,
    });
    revalidatePath(`/clientes/${clienteId}/planejamento`);
    revalidatePath(`/clientes/${clienteId}`);
    return {
      sucesso:
        `Notion lido: ${r.lidos} dia(s) no cronograma, ${r.criados} pauta(s) nova(s), ` +
        `${r.atualizados} atualizada(s)` +
        (r.postosNoCalendario > 0
          ? `, ${r.postosNoCalendario} no calendario`
          : "") +
        (r.noPassado > 0
          ? `, ${r.noPassado} de dia que ja passou (ficaram so como pauta)`
          : "") +
        (r.jaEramPost > 0
          ? `, ${r.jaEramPost} ja eram post e ficaram como estao`
          : "") +
        ".",
    };
  } catch (erro) {
    return { erro: mensagem(erro) };
  }
}

export async function acaoAdicionarContato(
  _estado: EstadoSimples,
  dados: FormData,
): Promise<EstadoSimples> {
  const ator = await atorAtual();
  const clienteId = String(dados.get("clienteId") ?? "");
  try {
    await adicionarContato({
      clienteId,
      nome: String(dados.get("nome") ?? ""),
      telefone: String(dados.get("telefone") ?? ""),
      aprovador: dados.get("aprovador") === "sim",
      lembretes: dados.get("lembretes") === "sim",
      ator,
    });
  } catch (erro) {
    return { erro: mensagem(erro) };
  }
  revalidatePath(`/clientes/${clienteId}`);
  return { sucesso: "Contato adicionado." };
}

export async function acaoRemoverContato(dados: FormData) {
  const ator = await atorAtual();
  await removerContato({
    contatoId: String(dados.get("contatoId") ?? ""),
    ator,
  });
  revalidatePath(`/clientes/${String(dados.get("clienteId") ?? "")}`);
}

export async function acaoSalvarConexao(
  _estado: EstadoSimples,
  dados: FormData,
): Promise<EstadoSimples> {
  const ator = await atorAtual();
  const clienteId = String(dados.get("clienteId") ?? "");
  try {
    await salvarConexao({
      clientId: clienteId,
      assetType: String(dados.get("assetType") ?? "INSTAGRAM") as MetaAssetType,
      assetId: String(dados.get("assetId") ?? ""),
      assetName: String(dados.get("assetName") ?? "") || null,
      authMode: String(dados.get("authMode") ?? "SYSTEM_USER") as MetaAuthMode,
      token: String(dados.get("token") ?? "") || null,
      ator,
    });
  } catch (erro) {
    return { erro: mensagem(erro) };
  }
  revalidatePath("/conexoes");
  revalidatePath(`/clientes/${clienteId}`);
  return { sucesso: "Conexao salva e testada." };
}

export async function acaoTestarConexao(dados: FormData) {
  await exigirUsuario();
  await verificarConexao(String(dados.get("conexaoId") ?? ""));
  revalidatePath("/conexoes");
}

/**
 * Le o cronograma de todos os clientes com pagina no Notion e traz para o
 * calendario geral. Um cliente com erro (pagina nao compartilhada, link
 * errado) nao segura os outros: entra na lista de falhas da resposta.
 */
export async function acaoSincronizarTodosNotion(
  _estado: EstadoSimples,
  dados: FormData,
): Promise<EstadoSimples> {
  const ator = await atorAtual();
  try {
    const { sincronizarTodosOsCalendarios } =
      await import("@/services/notion-planejamento.ts");
    const criarPostos = dados.get("criarPostos") === "sim";
    const hora = Number(String(dados.get("hora") ?? "9"));
    const r = await sincronizarTodosOsCalendarios({
      ator,
      criarPostos,
      hora: Number.isFinite(hora) && hora >= 0 && hora <= 23 ? hora : 9,
    });
    revalidatePath("/calendario");
    revalidatePath("/clientes");

    if (r.comPagina === 0) {
      return {
        erro: "Nenhum cliente tem pagina do Notion configurada. Cole o link em Ajustes de cada um.",
      };
    }

    const pautas = r.lidos.reduce((t, l) => t + l.criados, 0);
    const atualizadas = r.lidos.reduce((t, l) => t + l.atualizados, 0);
    const noCalendario = r.lidos.reduce((t, l) => t + l.postosNoCalendario, 0);
    const resumo =
      `${r.lidos.length} de ${r.comPagina} cliente(s) lidos: ${pautas} pauta(s) nova(s), ` +
      `${atualizadas} atualizada(s)` +
      (noCalendario > 0 ? `, ${noCalendario} rascunho(s) no calendario` : "") +
      ".";
    const falhas =
      r.falhas.length > 0
        ? ` Nao deu para ler: ${r.falhas.map((f) => `${f.cliente} (${f.erro.split(".")[0]})`).join("; ")}.`
        : "";

    return r.falhas.length > 0 && r.lidos.length === 0
      ? { erro: resumo + falhas }
      : { sucesso: resumo + falhas };
  } catch (erro) {
    return { erro: mensagem(erro) };
  }
}

/** Cadastra, conecta e testa a carteira inteira na Meta e no Notion. */
export async function acaoConectarTodos(
  _estado: EstadoSimples,
  _dados: FormData,
): Promise<EstadoSimples> {
  await exigirAdmin();
  const ator = await atorAtual();
  try {
    const { conectarTodosOsClientes } = await import("@/services/conectar-clientes.ts");
    const r = await conectarTodosOsClientes({ ator });
    revalidatePath("/conexoes");
    revalidatePath("/clientes");
    const lista = (nomes: string[]) => (nomes.length > 0 ? `: ${nomes.join(", ")}` : "");
    return {
      sucesso: [
        `${r.prontos.length} cliente(s) com Instagram e Facebook conectados${lista(r.prontos)}.`,
        `${r.clientesNovos} cliente(s) cadastrado(s) agora.`,
        `${r.calendariosLigados.length} calendario(s) do Notion ligado(s)${lista(r.calendariosLigados)}.`,
        ...(r.pendencias.length > 0
          ? ["", "Precisa de voce:", ...r.pendencias.map((p) => `- ${p}`)]
          : []),
      ].join("\n"),
    };
  } catch (erro) {
    return { erro: mensagem(erro) };
  }
}

export async function acaoCriarClientesDasPaginas(
  _estado: EstadoSimples,
  dados: FormData,
): Promise<EstadoSimples> {
  await exigirAdmin();
  const ator = await atorAtual();
  try {
    const { criarClientesDasPaginas } = await import("@/services/conectar-clientes.ts");
    const r = await criarClientesDasPaginas({
      paginaIds: dados.getAll("pagina").map(String),
      ator,
    });
    revalidatePath("/conexoes");
    revalidatePath("/clientes");
    return { sucesso: `${r.criados.length} cliente(s) criado(s): ${r.criados.join(", ")}.` };
  } catch (erro) {
    return { erro: mensagem(erro) };
  }
}
