import Link from "next/link";
import { exigirAdmin } from "@/lib/auth.ts";
import { paginasSemCliente } from "@/services/conectar-clientes.ts";
import { acaoCriarClientesDasPaginas } from "@/app/actions/clientes.ts";
import { FormAcao } from "@/components/form-acao.tsx";
import { Aviso, CabecalhoPagina, Cartao, Vazio } from "@/components/ui.tsx";

export const dynamic = "force-dynamic";

export default async function PaginasDaMeta() {
  await exigirAdmin();
  const lida = await paginasSemCliente().then(
    (paginas) => ({ paginas, erro: null }),
    (erro: unknown) => ({
      paginas: [],
      erro: erro instanceof Error ? erro.message : String(erro),
    }),
  );

  return (
    <div className="space-y-5">
      <CabecalhoPagina
        sobre="Conexoes Meta"
        titulo="Outras Paginas"
        descricao="Paginas que o token da VORA alcanca e que ainda nao sao de nenhum cliente daqui."
        acoes={
          <Link href="/conexoes" className="text-sm underline">
            Voltar
          </Link>
        }
      />
      {lida.erro && <Aviso tom="erro">{lida.erro}</Aviso>}
      <Cartao titulo="Quais viram cliente?">
        <FormAcao
          acao={acaoCriarClientesDasPaginas}
          textoBotao="Criar e conectar as marcadas"
          textoEnviando="Conectando..."
          variante="primario"
        >
          {lida.paginas.length === 0 ? (
            <Vazio>Nenhuma Pagina sobrando.</Vazio>
          ) : (
            <ul className="grid gap-2 sm:grid-cols-2">
              {lida.paginas.map((p) => (
                <li key={p.id}>
                  <label className="flex items-center gap-2 text-sm text-tinta">
                    <input type="checkbox" name="pagina" value={p.id} />
                    {p.nome}
                    <span className="text-xs text-tinta-3">
                      {p.instagram ? `@${p.instagram.usuario ?? p.instagram.id}` : "sem Instagram"}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </FormAcao>
      </Cartao>
    </div>
  );
}
