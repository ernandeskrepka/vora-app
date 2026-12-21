import { env } from "@/env";
import { MetaApiError, chamarGraph } from "./graph.ts";

export type PaginaDaMeta = {
  id: string;
  nome: string;
  instagram: { id: string; usuario: string | null } | null;
};

type Resposta = {
  data?: Array<{
    id: string;
    name?: string;
    instagram_business_account?: { id: string; username?: string };
  }>;
  paging?: { next?: string; cursors?: { after?: string } };
};

/**
 * Paginas que o System User da agencia alcanca, com o Instagram profissional
 * ligado a cada uma. Nao pede `access_token` de proposito: os tokens de Pagina
 * nao precisam circular pelo sistema.
 */
export async function listarPaginasDaMeta(): Promise<PaginaDaMeta[]> {
  const token = env.META_SYSTEM_USER_TOKEN;
  if (!token) {
    throw new MetaApiError(
      "Token da Meta nao configurado: rode o MODO-REAL.cmd e cole o token do System User.",
      0,
      null,
      null,
      null,
      false,
      "token",
    );
  }

  const paginas: PaginaDaMeta[] = [];
  let depois: string | undefined;
  for (let i = 0; i < 20; i++) {
    const r: Resposta = await chamarGraph<Resposta>("me/accounts", {
      token,
      params: {
        fields: "id,name,instagram_business_account{id,username}",
        limit: 100,
        after: depois,
      },
      rotulo: "paginas.listar",
    });
    for (const p of r.data ?? []) {
      const ig = p.instagram_business_account;
      paginas.push({
        id: p.id,
        nome: p.name ?? p.id,
        instagram: ig ? { id: ig.id, usuario: ig.username ?? null } : null,
      });
    }
    depois = r.paging?.next ? r.paging.cursors?.after : undefined;
    if (!depois) break;
  }
  return paginas;
}
