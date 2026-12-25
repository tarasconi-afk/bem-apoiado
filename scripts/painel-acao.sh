#!/usr/bin/env bash
# Ações do painel admin na VPS (usuário bemapoiado). Mesma regra do cycle.sh: o git é operado aqui,
# por código; o painel só escolhe a ação e passa argumentos já validados. Cada ação parte do main do
# GitHub, aplica a mudança, passa no gate e vai direto para o main (o clique no painel É a aprovação humana).
#
#   painel-acao.sh sync                         # alinha a cópia com o GitHub e refaz a prévia
#   painel-acao.sh veredito <slug> approve|reject <motivo>
#   painel-acao.sh fila-adicionar <consulta>
#   painel-acao.sh fila-remover <consulta>
#   painel-acao.sh ajustar <ramo|main> <slug> <pedido.txt> [pesquisar] [blocos]  # ajuste de texto antes de aceitar
#   painel-acao.sh pedido <arquivo.txt>         # pedido em texto livre (agente do painel)
#   painel-acao.sh editar <slug> <edits.json>   # edição manual de texto (só grava se o auditor sustentar)
#   painel-acao.sh produto-ler <link> | produto-adicionar <link> <tipo> <marca> <nome> | produto-reconferir <ASIN> | produto-remover <ASIN>
#   painel-acao.sh dominio-aprovar <host> <classe> <publicador> | dominio-bloquear <host>
#   painel-acao.sh mesclar <ramo pagina/...> [ids]  # aceita o resultado; ids = itens desmarcados (não entram)
#   painel-acao.sh mesclar-lote <ramo>[=ids] ...   # vários resultados com um gate só (mesma regra do mesclar)
#   painel-acao.sh descartar <ramo pagina/...> # apaga o ramo; a pauta volta para a fila
set -euo pipefail
# Sempre a cópia de trabalho: o painel roda com BEM_ROOT apontando para a cópia só de leitura.
unset BEM_ROOT
REPO=/opt/bem-apoiado/repo
PREVIEW=/var/www/bem-apoiado
export GIT_SSH_COMMAND="ssh -i /opt/bem-apoiado/.ssh/github_deploy -o StrictHostKeyChecking=accept-new -o IdentitiesOnly=yes"
GIT_ID=(-c user.name="Bem Apoiado (painel)" -c user.email="painel@bemapoiado.invalid")
# A VPS não tem user.name/user.email configurados (nem global, nem no repo), e isso é proposital: a identidade
# vem de quem escreve. Mas `-c` só vale para o comando em que está, e os caminhos de recuperação de push
# disputado (`git rebase origin/main`, linhas abaixo) não o levavam. 29/10, 09:24: o editor mesclou um cartão
# enquanto eu empurrava outro commit; o push foi recusado, o rebase de recuperação morreu em "Committer
# identity unknown" e a mesclagem falhou. Só deu certo porque ele clicou de novo. Pelo ambiente, QUALQUER git
# desta sessão tem identidade — inclusive rebase, merge e cherry-pick que venham a ser escritos aqui depois.
export GIT_AUTHOR_NAME="Bem Apoiado (painel)" GIT_AUTHOR_EMAIL="painel@bemapoiado.invalid"
export GIT_COMMITTER_NAME="Bem Apoiado (painel)" GIT_COMMITTER_EMAIL="painel@bemapoiado.invalid"

# Cópia só de leitura do main que o painel lê (BEM_ROOT do bem-apoiado-admin): atualizada ao fim de toda ação
# e de todo sync, inclusive quando o sync sai porque o ciclo está rodando.
VIEW=/opt/bem-apoiado/view
update_view() {
  [ -e "$VIEW/.git" ] || git -C "$REPO" worktree add -q --detach "$VIEW" origin/main
  git -C "$VIEW" checkout -q -f --detach origin/main && git -C "$VIEW" clean -qfd
}
trap 'update_view >/dev/null 2>&1 || true' EXIT

# Mesmo lock do ciclo: ação do painel nunca roda no meio de um ciclo (nem o contrário).
exec 9>/var/lib/bem-apoiado/cycle.lock
if [ "${1:-}" = sync ]; then flock -n 9 || exit 0; else flock -w 120 9 || { echo "motor ocupado; tente de novo em alguns minutos"; exit 75; }; fi

cd "$REPO"
fresh() {
  # Merge interrompido (ex.: conflito) nunca fica pendurado: a cópia volta ao main do GitHub.
  git merge --abort 2>/dev/null || true
  git fetch -q --prune origin main '+refs/heads/pagina/*:refs/remotes/origin/pagina/*'
  git checkout -q -f main
  git reset -q --hard origin/main
  git clean -qfd -e node_modules -e .state
  if ! cmp -s package-lock.json .state/last-lock 2>/dev/null; then
    npm ci --no-audit --no-fund >/dev/null
    mkdir -p .state && cp package-lock.json .state/last-lock
  fi
}

# Prévia da VPS: inclui rascunhos (é o lugar de lê-los antes do veredito). Só refaz quando o main muda.
preview() {
  local head; head=$(git rev-parse HEAD)
  [ "$(cat .state/preview-head 2>/dev/null)" = "$head" ] && return 0
  SITE_URL=https://srv2079501.hstgr.cloud SITE_SHOW_DRAFTS=true npm run -s build >/dev/null
  rsync -a --delete site/dist/ "$PREVIEW/"
  echo "$head" > .state/preview-head
}

# Prévia de cada ramo do motor ainda não aceito: o build usa os dados do ramo (git archive de data/)
# com o código do main, em admin.bemapoiado.com/previa/<ramo>/ (atrás da senha do painel). Só refaz quando o ramo anda.
PREVIAS=/var/lib/bem-apoiado/previas
branch_previews() {
  mkdir -p "$PREVIAS"
  local keep=" "
  for ref in $(git for-each-ref --no-merged=origin/main --format='%(refname:short)' refs/remotes/origin/pagina/); do
    local b=${ref#origin/} dir=${ref#origin/pagina/} sha; sha=$(git rev-parse "$ref")
    keep="$keep$dir "
    [ "$(cat "$PREVIAS/$dir/.sha" 2>/dev/null)" = "$sha" ] && continue
    local tmp; tmp=$(mktemp -d)
    git archive "$ref" data | tar -x -C "$tmp"
    # Ramo criado antes de uma imagem existir: completa com o registro do main (sem sobrescrever o do ramo).
    [ -f "$tmp/data/images/registry.json" ] || { mkdir -p "$tmp/data/images" && cp data/images/*.json "$tmp/data/images/"; }
    # Imagens geradas no ramo (capa nova): sem elas a prévia caía na ilustração antiga (21/10). Entram só
    # durante o build da prévia; depois a pasta volta exatamente ao main.
    git archive "$ref" site/src/assets/generated 2>/dev/null | tar -x -C . 2>/dev/null || true
    local ok=0
    BEM_ROOT="$tmp" SITE_URL=https://srv2079501.hstgr.cloud SITE_SHOW_DRAFTS=true SITE_BASE="/previa/$dir/" \
        SITE_OUT_DIR="$PREVIAS/$dir.new" npm run -s build -w site >/dev/null 2>&1 && ok=1
    git checkout -q -- site/src/assets/generated; git clean -qfd site/src/assets/generated
    if [ $ok = 1 ]; then
      rm -rf "$PREVIAS/$dir" && mv "$PREVIAS/$dir.new" "$PREVIAS/$dir" && echo "$sha" > "$PREVIAS/$dir/.sha"
      echo "prévia: $b"
    else
      rm -rf "$PREVIAS/$dir.new"; echo "prévia falhou: $b" >&2
    fi
    rm -rf "$tmp"
  done
  # Ramo aceito ou descartado: a prévia sai.
  for d in "$PREVIAS"/*/; do
    [ -d "$d" ] || continue; local n; n=$(basename "$d")
    case "$keep" in *" $n "*) ;; *) rm -rf "$d" ;; esac
  done
}

# O site público está na versão do main? (a implantação por Git da Hostinger às vezes não dispara)
live_check() {
  local live; live=$(curl -fsS -m 20 "https://bemapoiado.com/?v=$(date +%s)" 2>/dev/null | grep -o 'name="bem-build" content="[0-9a-f]*"' | grep -o '[0-9a-f]\{40\}' || true)
  local sha at
  sha=$(git rev-parse HEAD); at=$(git log -1 --format=%cI)
  printf '{"checked_at":"%s","live":"%s","main":"%s","main_at":"%s"}\n' "$(date -u +%FT%TZ)" "$live" "$sha" "$at" > /var/lib/bem-apoiado/live-site.json
  # Mesma regra do aviso do painel: só é problema depois de 40 min. A publicação leva de 10 a 18 min, e um
  # envio novo cancela a que está rodando; com 15 min, 24/12 teve alarme falso com o site ainda sendo montado.
  # Em 21/10 e em 27/10 o site ficou parado numa versão antiga, e isso só aparecia para quem abrisse o painel.
  if [ -n "$live" ] && [ "$live" != "$sha" ] && [ $(( $(date +%s) - $(date -d "$at" +%s 2>/dev/null || date +%s) )) -gt 2400 ]; then
    "$REPO/scripts/alerta.sh" site-atrasado "Bem Apoiado: o site está numa versão antiga" \
      "O site publicado está em ${live:0:7} e o main em ${sha:0:7}, enviado em $at.

A publicação está atrasada: passou de 40 minutos. Confira primeiro se ela ainda está rodando ou se falhou: https://github.com/tarasconi-afk/bem-apoiado/actions

Se a última terminou sem erro e o site continua na versão antiga, a Hostinger não implantou. No hPanel: Sites, Git, Implantar." || true
  fi
}

# Commit no main + push. Se o main andou no meio (merge no GitHub), refaz sobre o novo main uma vez.
publish() {
  local msg=$1
  git add data/
  git diff --cached --quiet && { echo "nada mudou"; return 0; }
  npm run -s engine -- validate >/dev/null
  git "${GIT_ID[@]}" commit -q -m "$msg"
  if ! git push -q origin HEAD:main; then
    git fetch -q origin main && git rebase -q origin/main && npm run -s engine -- validate >/dev/null && git push -q origin HEAD:main
  fi
  echo "enviado ao main: $msg"
}

# Mescla um resultado do motor no main. excl = ids (painel) dos itens que o editor desmarcou: depois do
# merge, só esses arquivos voltam à versão do main (produto recusado vai para products-retired/).
merge_branch() {
  local ramo=$1 excl=${2:-}
  fresh
  # Conflito em data/ (o main mexeu na mesma pauta enquanto o ramo esperava): vale o ramo, que é o
  # resultado mais novo do motor. Código nunca vem de ramo pagina/*, então só data/ pode conflitar.
  if ! git "${GIT_ID[@]}" merge -q --no-ff -X theirs -m "Painel: mescla $ramo" "origin/$ramo"; then
    git merge --abort 2>/dev/null || true
    echo "conflito que não dá para resolver sozinho em $ramo; nada foi enviado" >&2; return 4
  fi
  if grep -rlq '^<<<<<<< ' data; then git reset -q --hard origin/main; echo "marcador de conflito em data/; nada foi enviado" >&2; return 4; fi
  if [ -n "$excl" ]; then
    local out; out=$(npm run -s engine -- changes-exclude "origin/$ramo" "$excl") || { git reset -q --hard origin/main; echo "não deu para separar os itens; nada foi enviado" >&2; return 3; }
    echo "$out"
    git add -A data site/src/assets/generated
    git diff --cached --quiet || git "${GIT_ID[@]}" commit -q -m "Painel: itens recusados de $ramo"$'\n\n'"$out"
  fi
  # O gate completo do PR (testes + typecheck + build) antes de ir ao main. Cada um checado: com
  # "a && b && c" o set -e não para quando um deles falha (foi assim que um teste vermelho passou).
  npm test >/tmp/painel-test.log 2>&1 || { tail -30 /tmp/painel-test.log; git reset -q --hard origin/main; echo "testes falharam; nada foi enviado" >&2; return 3; }
  npm run -s typecheck || { git reset -q --hard origin/main; echo "typecheck falhou; nada foi enviado" >&2; return 3; }
  npm run -s build >/dev/null || { git reset -q --hard origin/main; echo "build/validate falhou; nada foi enviado" >&2; return 3; }
  # O main andou durante a mesclagem (22/10: uma mudança de fila chegou no meio e o editor viu "envio falhou"):
  # refaz sobre o main novo, valida e envia de novo, como o publish; só desiste se isso também falhar.
  if ! git push -q origin HEAD:main; then
    if ! { git fetch -q origin main && git rebase -q origin/main && npm run -s engine -- validate >/dev/null && git push -q origin HEAD:main; }; then
      git rebase --abort 2>/dev/null || true; git reset -q --hard origin/main; echo "envio ao GitHub falhou mesmo depois de atualizar; nada foi enviado, tente de novo" >&2; return 5
    fi
  fi
  git push -q origin --delete "$ramo" || true
  echo "mesclado: $ramo"
}

# Vários resultados de uma vez (PM, 03/12). Cada `mesclar` roda testes, typecheck e dois builds (~6,5 min): 14
# cartões levavam ~1h30 com o motor travado. Aqui o gate roda uma vez por grupo, com a mesma regra do um a um:
#  - ramo com itens recusados entra sempre sobre o main do GitHub (o grupo anterior é enviado antes), porque
#    applyExclusions devolve os arquivos recusados à versão de origin/main e desfaria um ramo anterior do grupo;
#  - conflito num ramo: só ele fica de fora (o grupo volta ao ponto anterior a ele);
#  - gate do grupo falhou: cada ramo do grupo é refeito pelo caminho de sempre (merge_branch), um a um.
GRUPO=(); declare -A EXCL=(); FALHAS=0
batch_add() {
  local ramo=$1 excl=$2 antes out; antes=$(git rev-parse HEAD)
  if ! git "${GIT_ID[@]}" merge -q --no-ff -X theirs -m "Painel: mescla $ramo" "origin/$ramo"; then
    git merge --abort 2>/dev/null || true; git reset -q --hard "$antes"; git clean -qfd data site/src/assets/generated
    echo "conflito que não dá para resolver sozinho em $ramo; fica de fora" >&2; FALHAS=$((FALHAS+1)); return 0
  fi
  if grep -rlq '^<<<<<<< ' data; then
    git reset -q --hard "$antes"; git clean -qfd data site/src/assets/generated
    echo "marcador de conflito em data/ ($ramo); fica de fora" >&2; FALHAS=$((FALHAS+1)); return 0
  fi
  if [ -n "$excl" ]; then
    if ! out=$(npm run -s engine -- changes-exclude "origin/$ramo" "$excl"); then
      git reset -q --hard "$antes"; git clean -qfd data site/src/assets/generated
      echo "não deu para separar os itens de $ramo; fica de fora" >&2; FALHAS=$((FALHAS+1)); return 0
    fi
    echo "$out"
    git add -A data site/src/assets/generated
    git diff --cached --quiet || git "${GIT_ID[@]}" commit -q -m "Painel: itens recusados de $ramo"$'\n\n'"$out"
  fi
  GRUPO+=("$ramo")
}
batch_flush() {
  [ ${#GRUPO[@]} -eq 0 ] && return 0
  local ok=1 r
  npm test >/tmp/painel-test.log 2>&1 || { tail -30 /tmp/painel-test.log; ok=0; }
  [ $ok = 1 ] && { npm run -s typecheck || ok=0; }
  [ $ok = 1 ] && { npm run -s build >/dev/null || ok=0; }
  if [ $ok = 1 ] && ! git push -q origin HEAD:main; then
    { git fetch -q origin main && git rebase -q origin/main && npm run -s engine -- validate >/dev/null && git push -q origin HEAD:main; } \
      || { git rebase --abort 2>/dev/null || true; ok=0; }
  fi
  if [ $ok = 1 ]; then
    for r in "${GRUPO[@]}"; do git push -q origin --delete "$r" || true; echo "mesclado: $r"; done
    GRUPO=(); fresh
  else
    echo "gate do grupo falhou; refazendo um a um: ${GRUPO[*]}" >&2
    local refazer=("${GRUPO[@]}"); GRUPO=()
    for r in "${refazer[@]}"; do merge_branch "$r" "${EXCL[$r]:-}" || FALHAS=$((FALHAS+1)); done
    fresh
  fi
}

# Resultado que só traz aprendizado (nada que o leitor veja) entra sozinho, pelo mesmo gate. Falhou o
# gate: fica esperando decisão e não tenta de novo para o mesmo commit.
auto_learning() {
  # Do mais antigo para o mais novo: quando dois resultados trazem a mesma coisa recalculada (a ordem da home), o
  # mais novo tem de ser o último a entrar. A ordem padrão era alfabética, e um resultado de 01/11 venceria o de 03/11.
  for ref in $(git for-each-ref --no-merged=origin/main --sort=committerdate --format='%(refname:short)' refs/remotes/origin/pagina/); do
    local b=${ref#origin/} sha; sha=$(git rev-parse "$ref")
    grep -qx "$sha" .state/auto-failed 2>/dev/null && continue
    [ "$(npm run -s engine -- changes "$ref" --publicas 2>/dev/null)" = 0 ] || continue
    if merge_branch "$b" >/dev/null 2>&1; then echo "aprendizado guardado sozinho: $b"; else mkdir -p .state; echo "$sha" >> .state/auto-failed; echo "aprendizado de $b não passou no gate; fica para decisão" >&2; fi
    fresh
  done
}

action=${1:-}
# Ajuste com pesquisa que não salvou: o texto da página volta, mas as fontes e evidências que a pesquisa achou ficam
# (26/10: a reescrita do solteirão foi barrada por uma palavra e as fontes novas foram junto; a tentativa seguinte
# pagaria a busca de novo). Vão para o mesmo ramo do ajuste; num ramo só com aprendizado, o sync aceita sozinho.
keep_research() {
  local b="$1" slug="$2"
  git add -A data/sources data/claims "data/topics/$slug.json" data/runs 2>/dev/null || true
  git checkout -q -- . 2>/dev/null || true; git clean -qfd data || true
  git diff --cached --quiet && return 1
  local n; n=$(git diff --cached --name-only --diff-filter=A -- data/claims | wc -l | tr -d ' ')
  npm run -s engine -- validate >/dev/null || { git reset -q --hard; return 1; }
  git "${GIT_ID[@]}" commit -q -m "Painel: fontes da pesquisa do ajuste não salvo em $slug ($n evidência(s) nova(s))"
  if [ "$b" = main ]; then
    git push -q origin HEAD:main || { git fetch -q origin main && git rebase -q origin/main && git push -q origin HEAD:main; } || return 1
  else
    git push -q origin "HEAD:$b" || return 1
  fi
  echo "as fontes que a pesquisa achou ficaram guardadas ($n evidência(s) nova(s)); a próxima tentativa parte delas"
}

# Ajuste de uma página (ação "ajustar" e auditoria do site): adjust_page <ramo|main> <slug> <pedido.txt> [pesquisar]
# [blocos a,b] [rótulo do commit]. Devolve 1 se não salvou.
adjust_page() {
  B="$1"; local slug="$2" file="$3" pesq="$4" blocos="$5" label="${6:-Painel: ajuste em}"
  # Ajuste em página no ar volta para aprovação com prévia (22/10: o editor pediu melhoria e ela foi
  # direto ao site). Se a página já tem um resultado pendente, o ajuste entra nele. Rascunho fica no main:
  # já é aprovado em "Páginas: seu veredito", e num ramo virava resultado "nada muda no site".
  if [ "$B" = main ] && ! git show "origin/main:data/pages/$slug.json" | grep -q '"status": "draft"'; then
    B=$(git for-each-ref --no-merged=origin/main --sort=-committerdate --format='%(refname:short)' "refs/remotes/origin/pagina/$slug-[0-9]*" | head -1)
    B=${B#origin/}
    [ -n "$B" ] || B="pagina/$slug-$(date +%Y%m%d-%H%M)"
  fi
  if [ "$B" = main ]; then
    git checkout -q -B main origin/main
  elif git rev-parse -q --verify "origin/$B" >/dev/null; then
    git checkout -q -B "$B" "origin/$B"
    # Dados do ramo, código do main: o ramo tem o motor da hora em que foi criado, e o ajuste rodava com
    # ele (21/10: a correção do ajuste já estava no main e não valeu). Só na cópia de trabalho; o commit
    # abaixo leva só data/. scripts/ fica de fora (este script está rodando).
    git restore --source=origin/main --worktree -- packages site package.json package-lock.json
  else
    git checkout -q -B "$B" origin/main
  fi
  if ! npm run -s engine -- adjust "$slug" "$file" ${pesq:+--pesquisar} ${blocos:+--blocos=$blocos}; then
    [ -n "$pesq" ] && keep_research "$B" "$slug" || true
    git checkout -q -f main; git reset -q --hard origin/main; echo "ajuste NÃO salvo (veja o motivo acima)" >&2; return 1
  fi
  git add data/
  git "${GIT_ID[@]}" commit -q -m "$label $slug${pesq:+ (com pesquisa)}"$'\n\n'"$(head -c 300 "$file")"
  npm run -s engine -- validate >/dev/null
  if [ "$B" = main ]; then
    # O main andou durante o ajuste (21/10: push do editor no meio, envio recusado e ajuste perdido): refaz
    # sobre o main novo e envia de novo, como o publish.
    if ! git push -q origin HEAD:main; then
      git fetch -q origin main && git rebase -q origin/main && npm run -s engine -- validate >/dev/null && git push -q origin HEAD:main
    fi
    preview
    echo "rascunho ajustado: $slug; confira a prévia e decida em \"Páginas: seu veredito\""
  else
    git push -q origin "HEAD:$B"
    git checkout -q -f main
    branch_previews 2>/dev/null || true   # a prévia do resultado aparece já (antes esperava o próximo sync)
    echo "ajuste salvo para aprovação ($B): $slug; confira a prévia em Decisões"
  fi
  git checkout -q -f main
}

case "$action" in
  sync)
    fresh
    auto_learning
    preview
    branch_previews
    live_check
    # Página nova ou atualizada já no ar → IndexNow + sitemap reenviado ao Google. Falha não para o sync.
    npm run -s engine -- announce 2>&1 | tail -2 || true
    ;;
  veredito)
    fresh
    npm run -s engine -- verdict "$2" "$3" --reason "$4"
    publish "Painel: veredito $3 em $2"$'\n\n'"Motivo: $4"
    preview
    ;;
  fila-adicionar|fila-remover)
    fresh
    op=add; [ "$action" = fila-remover ] && op=remove
    npm run -s engine -- queue "$op" "$2"
    publish "Painel: fila ${action#fila-} \"$2\""
    ;;
  ajustar)
    # ajustar <ramo pagina/...|main> <slug> <pedido.txt> [pesquisar] [blocos]: ajusta o texto da página no próprio
    # resultado do motor (antes do aceite) ou, se for página no ar, num resultado novo; nos dois casos o editor aprova.
    # Com <blocos>, o conserto vai direto neles (reprovação de coerência), como já faz a auditoria do site.
    fresh
    adjust_page "$2" "$3" "$4" "${5:-}" "${6:-}" || exit 1
    ;;
  auditar)
    # auditar <teto de créditos>: coerência nas páginas no ar (stages/site-audit.ts); cada página com problema vira
    # um ajuste só nos blocos apontados, como resultado no quadro para o editor aplicar.
    # 05/11: com teto 40, a auditoria semanal gastou 245 créditos (o teto valia só para a leitura; cada ajuste tinha
    # o próprio de 15) e pôs 11 cartões no quadro de uma vez, um deles em conflito com a reescrita pendente da mesma
    # página. Agora o teto vale para tudo, no máximo BEM_AUDIT_MAX_ADJUST cartões por rodada, e página com resultado
    # pendente fica para a próxima (o achado continua anotado e volta em 2 dias).
    fresh
    # 12/11: a leitura das 53 páginas gastava o teto inteiro (47,5 de 50) e nenhum ajuste rodava. Agora a leitura tem o
    # seu teto (BEM_AUDIT_READ, padrão 12, e o motor lê no máximo 12 páginas por rodada) e cada ajuste tem ~15 garantidos
    # dentro do teto total.
    teto=${2:-40}; max_adj=${BEM_AUDIT_MAX_ADJUST:-4}; leitura=${BEM_AUDIT_READ:-12}; inicio=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    out=$(mktemp)
    npm run -s engine -- audit-site "--max=$leitura" | tee "$out" | grep -v '^AJUSTE'
    pendentes=" $(for b in $(git branch -r --no-merged origin/main --list 'origin/pagina/*'); do git diff --name-only "origin/main...$b" -- data/pages; done | sed -E 's#^data/pages/(.*)\.json$#\1#' | sort -u | tr '\n' ' ') "
    ok=0; fail=0; adiados=0
    while IFS=$'\t' read -r _ slug file blocos; do
      if [[ "$pendentes" == *" $slug "* ]]; then echo "— $slug fica para a próxima: já tem resultado pendente no quadro"; adiados=$((adiados+1)); continue; fi
      gasto=$(npm run -s engine -- credits-since "$inicio")
      if [ $((ok+fail)) -ge "$max_adj" ] || awk -v g="$gasto" -v t="$teto" 'BEGIN{exit !(g+15>t)}'; then
        echo "— $slug fica para a próxima: teto da auditoria (${gasto} de ${teto} créditos, ${max_adj} ajustes no máximo)"; adiados=$((adiados+1)); continue
      fi
      echo "— ajuste de $slug"
      if adjust_page main "$slug" "$file" "" "$blocos" "Auditoria: ajuste em"; then ok=$((ok+1)); else fail=$((fail+1)); fi
      fresh
    done < <(grep '^AJUSTE' "$out")
    rm -f "$out"
    echo "auditoria: $ok ajuste(s) no quadro para você aplicar$([ $fail -gt 0 ] && echo ", $fail não salvo(s) (o conserto não passou na auditoria das fontes)")$([ $adiados -gt 0 ] && echo ", $adiados para a próxima rodada") (~$(npm run -s engine -- credits-since "$inicio") créditos)"
    ;;
  pedido)
    fresh
    npm run -s engine -- request "$2"
    # O que o leitor vê (tema, produtos, imagens, texto de página no ar) vai para um resultado com prévia e só vale
    # com o aceite no quadro; fila, relatórios, vereditos e anotações entram direto (23/10: o pedido em texto livre
    # publicava texto de página no ar sem aprovação, diferente do botão de ajuste). Tipo de produto novo (niche.json) também.
    LIVE_TEXT=""
    for f in $(git status --porcelain -- data/pages | awk '{print $2}'); do
      git show "origin/main:$f" 2>/dev/null | grep -q '"status": "approved"' && LIVE_TEXT=1
    done
    if [ -z "$(git status --porcelain -- data/theme.json data/niche.json data/products data/images site/src/assets/generated)" ] && [ -z "$LIVE_TEXT" ]; then
      publish "Painel: pedido do editor"$'\n\n'"$(head -c 300 "$2")"
      preview
    else
      B="pagina/pedido-$(date +%Y%m%d-%H%M)"
      [ -n "$(git status --porcelain -- data/theme.json)" ] && B="pagina/tema-$(date +%Y%m%d-%H%M)"
      git checkout -q -b "$B"
      git add data/ site/src/assets/generated
      git "${GIT_ID[@]}" commit -q -m "Pedido do editor: mudanças para aprovar"$'\n\n'"- $(head -c 300 "$2")"
      git push -q origin "HEAD:$B"
      git checkout -q -f main
      branch_previews 2>/dev/null || true
      echo "pedido pronto para aprovar ($B): confira no quadro de decisões"
    fi
    ;;
  editar)
    fresh
    if ! npm run -s engine -- manual-edit "$2" "$3"; then
      git reset -q --hard origin/main; echo "edição NÃO salva: o auditor não sustentou os blocos acima" >&2; exit 1
    fi
    publish "Painel: edição manual em $2"
    preview
    ;;
  produto-ler)
    # produto-ler <link>: lê o anúncio e devolve o formulário preenchido (nada é gravado; o editor confere e adiciona).
    npm run -s engine -- product-read "$2"
    ;;
  produto-adicionar)
    # produto-adicionar <link> <tipo> <marca> <nome>: escolha do editor (o clique é a aprovação humana).
    fresh
    npm run -s engine -- product-pick "$2" "$3" "$4" "$5"
    publish "Painel: produto escolhido pelo editor ($5)"
    preview
    ;;
  produto-reconferir)
    fresh
    npm run -s engine -- product-recheck "$2"
    publish "Painel: produto reconferido pelo editor ($2)"
    ;;
  produto-remover)
    fresh
    npm run -s engine -- product-remove "$2" "removido pelo editor no painel"
    publish "Painel: produto removido pelo editor ($2)"
    preview
    ;;
  licao-remover)
    fresh
    npm run -s engine -- lesson-remove "$2"
    publish "Painel: lição do editor removida ($2)"
    ;;
  fonte)
    # fonte <slug da pauta> <url>: o editor aponta um documento que a busca não achou. Fonte e evidências são
    # aprendizado (não mudam o site), então entram direto no main, como todo aprendizado. A página só é
    # reescrita depois, no enriquecimento, e aí sim o resultado vai para o quadro do editor.
    fresh
    npm run -s engine -- fonte "$2" "$3" || exit 1
    publish "Painel: fonte indicada pelo editor em $2"
    ;;
  dominio-aprovar)
    fresh
    npm run -s engine -- registry allow "$2" "$3" "$4"
    publish "Painel: domínio aprovado $2 ($3, $4)"
    ;;
  dominio-bloquear)
    fresh
    npm run -s engine -- registry block "$2"
    publish "Painel: domínio bloqueado $2"
    ;;
  dominio-desfazer)
    fresh
    npm run -s engine -- registry undo "$2"
    publish "Painel: decisão sobre o domínio $2 desfeita"
    ;;
  mesclar)
    merge_branch "$2" "${3:-}"
    preview
    ;;
  mesclar-lote)
    shift
    fresh
    for arg in "$@"; do
      r=${arg%%=*}; e=""; [[ "$arg" == *=* ]] && e=${arg#*=}
      case "$r" in pagina/*) ;; *) echo "ramo inválido: $r" >&2; FALHAS=$((FALHAS+1)); continue ;; esac
      EXCL[$r]=$e
      [ -n "$e" ] && batch_flush
      batch_add "$r" "$e"
    done
    batch_flush
    preview
    [ "$FALHAS" -eq 0 ] || { echo "$FALHAS ramo(s) não entraram (veja acima)" >&2; exit 3; }
    ;;
  descartar)
    fresh
    # Ajuste de página no ar: descartar desfaz o que o leitor veria e GUARDA o aprendizado (fontes, evidências,
    # lacunas da pauta). 23/10, editor: "se há algo a aprender, sempre deixe como aprendizado". Página nova ou
    # pauta: apaga tudo e refaz do zero, como antes.
    slug=$(printf '%s' "${2#pagina/}" | sed -E 's/-[0-9]{8}-[0-9]{4}$//')
    if git show "origin/main:data/pages/$slug.json" 2>/dev/null | grep -q '"status": "approved"'; then
      ids=$(npm run -s engine -- changes "origin/$2" --ids)
      merge_branch "$2" "$ids" >/dev/null && { echo "descartado: $2 (o texto no ar não mudou; fontes, evidências e lacunas ficaram guardadas)"; preview; exit 0; }
      echo "não deu para guardar o aprendizado de $2; descartado inteiro" >&2
      fresh
    fi
    git push -q origin --delete "$2"
    echo "descartado: $2"
    ;;
  *)
    echo "ação desconhecida: $action" >&2
    exit 2
    ;;
esac
