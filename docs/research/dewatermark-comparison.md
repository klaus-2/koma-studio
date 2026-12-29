# Remoção de marcas d’água em quadrinhos antes do AIO

**Use a remoção automática para o mesmo logotipo semitransparente em várias páginas.** Se a marca aparecer uma vez, for opaca ou cobrir um rosto, selecione a área e revise o reparo antes de aceitar. Nas três imagens OKTOON da [issue #69](https://github.com/klaus-2/koma-studio/issues/69), o preenchimento de uma caixa inteira chegou a apagar o celular da personagem. A inversão de opacidade preservou o celular e parte do traço, mas deixou resíduos.

## Como usar antes do AIO

1. Carregue o capítulo. Em **Remova as marcas d'água primeiro**, marque **Remover automaticamente na próxima execução** e execute o AIO. Use ao menos duas páginas para uma marca fixa ou três se ela mudar de posição. Mais exemplos com fundos diferentes ajudam a separar o desenho da marca.
2. Para conferir as páginas antes de executar, clique em **Selecionar áreas manualmente**. Marque o mesmo logotipo em duas áreas para estimar a transparência ou marque um exemplo e busque os demais na vertical ou na página inteira. Para uma ocorrência isolada, use o Cleaner, o Qwen ou importe uma página retocada com as mesmas dimensões. O editor só copia o que estiver nos retângulos.
3. Compare o resultado e clique em **Enviar ao workspace**. Para traduzir em vários idiomas, guarde o ZIP. Páginas ignoradas conservam os bytes originais. A opção automática desliga depois de uma remoção bem-sucedida ou do envio manual ao AIO.

O [pré-processamento](../../packages/interface/src/pages/dashboard/lib/aio-dewatermark.ts) trabalha por capítulo antes de detectar texto ou chamar o AIO AI. As páginas alteradas passam em PNG, mesmo com exportação configurada para JPEG. IDs e ordem são preservados. A [substituição](../../packages/interface/src/components/dashboard/dewatermark/dewatermarkPageInvalidation.ts) descarta resultados antigos das páginas afetadas. Se faltar evidência em um capítulo, falhar uma página ou o usuário cancelar durante a remoção, o lote para antes da substituição. Uma página sem correspondência dentro de um capítulo reconhecido continua com o arquivo original.

## Retoque local com Qwen-Image

1. No painel **Remover marca d'água**, clique em **Instalar Qwen-Image 2.1 Turbo**. O [catálogo](../../packages/mini-backend/models/image_edit/registry.py) inclui o [modelo de difusão][q-gguf], o [codificador de texto e o projetor visual][q-encoder] e o [VAE][q-vae]. Os quatro arquivos somam 11,18 GB. A [licença do Qwen][q-license] restringe o uso a pesquisa e avaliação não comerciais, salvo autorização separada.
2. A instalação procura o [sd-cli][q-cli] local e, se necessário, baixa e verifica o pacote do [stable-diffusion.cpp](../../packages/mini-backend/models/image_edit/qwen_runtime.py) para Windows x64, Linux x64 ou macOS arm64. É possível usar um executável compatível em `PATH` ou apontar `KOMA_SD_CLI_BIN` para ele. Para uma instalação incompleta, use **Concluir instalação do Qwen-Image**.
3. Para uma página, marque a área em laranja e clique em **Retocar com Qwen-Image**. O reparo usa a página de origem e limita a edição à seleção. Para repetir a tentativa, clique novamente. Confira a expressão, os traços e o texto antes de enviar o resultado ao AIO.
4. Para marcas que mudam de posição, escolha a busca na página inteira. Desative a opção monocromática para logotipos coloridos. Estime a marca e use **Buscar áreas correspondentes**. Revise as caixas, remova as incorretas e desenhe as que faltarem. Clique em **Retocar páginas marcadas com Qwen**. Cada caixa gera uma tentativa independente. Cancelar mantém as páginas concluídas. Ao retomar, o lote pula os retoques do Qwen cujas caixas permanecem iguais.
5. O [reparo](../../packages/mini-backend/services/dewatermark_repair.py) tenta preservar letras de alto contraste em linhas que atravessam a seleção. Para legendas inteiras sob a marca ou texto difícil de detectar, ative **Proteger texto do Qwen**, desenhe caixas verdes e clique em **Concluir proteção** antes do retoque. A área verde preserva os pixels originais, inclusive qualquer fragmento da marca que coincida com o texto. O contexto de cada geração tem limite de quatro megapixels e proporção máxima de 3 para 1.
6. Se uma nova tentativa falhar, o resultado anterior fica pendente de revisão. Mantenha-o ou descarte-o antes de exportar ou enviar para o workspace. O pré-processamento automático do AIO continua sem exigir o Qwen.

### Diálogo sob a marca

Quando uma linha de alto contraste atravessa a caixa, o KŌMA preserva os traços detectados. Em fundos predominantemente claros ou escuros, pede ao Qwen que mantenha o balão e recusa o resultado se a geração alterar demais o fundo. O programa não recupera letras que já estavam ocultas. Revise a prévia e proteja as áreas importantes antes de iniciar o lote. Para mudar as caixas durante o processamento, cancele o lote primeiro.

No teste com uma captura de tela de 339 × 210 pixels, o reparo preservou os 393 pixels escuros medidos na linha coreana. O logotipo principal desapareceu, mas restaram pontos coloridos perto das letras. A captura incluía elementos do editor. Use a página original para avaliar o seu capítulo.

### Logotipos coloridos

Use 100% de força e limiar alfa de 3% para começar. Valores acima de 100% podem escurecer os traços. Acima de 3%, o filtro deixa de incluir detalhes fracos fora da máscara principal. A pontuação mínima controla se a página é aceita para remoção.

O ensaio local comparou três logotipos coloridos em três combinações de fundo e compressão. Cada grupo tinha cinco páginas de calibração, cinco páginas de teste com a marca em posições novas e duas sem marca. Nos 45 casos fora da calibração, o erro absoluto médio por canal na área da marca foi de 34,75 na entrada, 3,90 com os ajustes recomendados e 11,93 com força de 130% e limiar alfa de 6%. Os dois perfis usaram a opção monocromática desligada e redução de halo de 25%. Os 18 controles sem marca permaneceram idênticos. Os números descrevem imagens sintéticas. As páginas da autora não têm uma versão limpa para comparação.

Na versão do OpenCV usada pelo aplicativo, a correlação normalizada às vezes indicava uma posição falsa em fundos lisos. A beta.3 ignora áreas sem variação antes de escolher a posição. No caso que oscilava por um pixel, as 160 repetições localizaram a marca na mesma posição. Os [testes de regressão](../../packages/mini-backend/tests/test_dewatermark.py) cobrem a busca perto de uma área lisa e a remoção do logotipo em fundos claros e escuros.

No Windows com i5-10400, 32 GB de RAM e GTX 1050 Ti de 4 GB, a execução usou CPU. O [perfil testado][q-guide] usou oito passos, CFG 1 e Euler. Uma tentativa na imagem de rosto levou 18 min 03 s no Classic e outra levou 17 min 15 s no Noir, com recorte de 566 × 566 e inferência em 576 × 576. Os tempos descrevem tentativas individuais. O equipamento, a carga e o tamanho da seleção influem na duração. Não testei a aceleração por GPU. Os pesos e o executável ficaram fora do repositório.

## Ensaios locais de 27 e 28 de dezembro de 2026

Usei a mesma marca sintética de 330 × 110 pixels com texto claro, contorno escuro e legenda sobre páginas de 690 × 900 com traços, retículas e recortes de quadrinhos. O lote contém seis páginas com marca em posições aleatórias e quatro controles limpos. O JPEG foi gravado com qualidade 90 e subamostragem 4:2:0. A métrica é o erro absoluto médio por canal RGB de 0 a 255, comparado com o original anterior ao JPEG. A região avaliada inclui pixels com opacidade acima de 1% e margem de dois pixels. Cada página tem o mesmo peso. Menor erro indica maior fidelidade.

### Localização e restauração

| Método e informação disponível | Erro médio | Páginas com marca atingida | Controles alterados |
| --- | ---: | ---: | ---: |
| Entrada com marca | 26,264 | — | — |
| KŌMA automático, dez páginas do próprio lote | 5,541 | 6 de 6 | 0 de 4 |
| KŌMA com uma caixa e três exemplos externos ao lote | 6,634 | 6 de 6 | 0 de 4 |
| KŌMA com uma caixa e oito exemplos externos, sete aceitos | 5,359 | 6 de 6 | 0 de 4 |
| D-Ogi, Florence-2-large com busca por `watermark` e LaMa | 16,895 | 6 de 6 | 4 de 4 |
| RunT00, oito recortes, cinco alinhados e SimpleLaMa | 22,407 | 1 de 6 | 0 de 4 |
| Akash, limiar global de 150 por canal | 68,604 | 6 de 6 | 4 de 4 |

Uma página conta como atingida quando ao menos dez pixels da região da marca mudam. Isso inclui alterações destrutivas, como a binarização do Akash. Nos controles basta mudar um único pixel. O KŌMA manteve os pixels externos à caixa original em todas as páginas desse ensaio. A busca do KŌMA aproveita repetição entre páginas, enquanto Florence trabalha com uma imagem por vez. O modo automático estimou a marca no próprio lote. Os ensaios com uma caixa usaram fundos de calibração separados. O conjunto é pequeno e serviu também para ajustar o algoritmo.

No mesmo teste com posição fixa, o erro caiu de 26,407 para 6,956. Com variação vertical, caiu de 26,152 para 5,257. Em cada teste, as seis marcas foram atingidas e os quatro controles ficaram intactos. Um lote composto só pelos controles pediu revisão. Em um ensaio à parte, com oito exemplos de calibração, quatro marcas cortadas nas bordas e duas inteiras, o erro caiu de 26,343 para 5,226. A busca localizou as seis marcas sem mudar pixels fora das caixas visíveis.

### Ensaio reproduzível com balões e retículas

Em `packages/mini-backend`, rode `python -m scripts.bench_dewatermark`. O [script](../../packages/mini-backend/scripts/bench_dewatermark.py) cria um capítulo com sete páginas marcadas e três controles. Testa o mesmo desenho em seis combinações de posição e qualidade JPEG. Usa o serviço local com os parâmetros padrão do pré-AIO e independe dos modelos e das imagens da issue.

A primeira versão alinhava balões de fala junto com a marca. Chegava a localizar sete páginas sem restaurar as duas extremidades das letras. A métrica `both_ends` exige alterações em pelo menos dez pixels da primeira e da última quarta parte das colunas da marca, separadamente. O erro médio mede o que sobrou da sobreposição, incluindo perdas do JPEG. A métrica de cobertura por si só não assegura qualidade visual.

| Posição | JPEG | Erro de entrada | Erro final | Duas pontas atingidas | Controles alterados |
| --- | ---: | ---: | ---: | ---: | ---: |
| Fixa | 82 | 25,085 | 8,306 | 7 de 7 | 0 de 3 |
| Vertical | 82 | 24,755 | 7,446 | 7 de 7 | 0 de 3 |
| Livre | 82 | 24,813 | 7,680 | 7 de 7 | 0 de 3 |
| Fixa | 95 | 24,135 | 7,075 | 7 de 7 | 0 de 3 |
| Vertical | 95 | 23,719 | 6,247 | 7 de 7 | 0 de 3 |
| Livre | 95 | 23,792 | 6,515 | 7 de 7 | 0 de 3 |

Nenhum pixel externo ao retângulo da marca mudou nesses seis ensaios. As posições e compressões reutilizam os mesmos fundos, portanto as 42 aplicações não representam 42 desenhos independentes.

No mesmo capítulo em JPEG 95 com alturas variadas entre as tiras, o erro caiu de 23,719 para 6,246 na variação vertical e de 23,792 para 6,473 na página inteira, inclusive com uma capa limpa na primeira posição. Com a tira mais alta no início, os erros ficaram em 6,285 e 6,533. Em todas essas ordens, o reparo alcançou as sete marcas sem mudar pixels externos nem os três controles, e o capítulo sem marca pediu revisão.

Também testei 12 variações sintéticas de cor, tipografia, posição da legenda e compressão. Cada variação usou quatro páginas de avaliação com marca e dois controles separados das amostras. O erro médio das 48 páginas caiu de 18,010 para 3,768 com três amostras e para 2,985 com oito. Nas bordas do desenho dentro das marcas, o erro ficou em 11,200 e 9,708, respectivamente. Essas áreas continuam mais difíceis de restaurar. Os 24 controles de cada execução ficaram intactos.

### Reparo com região fornecida

| Motor executado localmente | Máscara dos traços conhecida | Retângulo completo |
| --- | ---: | ---: |
| Duckmartians Lite 1.0.2, ONNX | 16,301 | 18,754 |
| RunT00, SimpleLaMa | 16,583 | — |
| D-Ogi, LaMa | 16,637 | 19,308 |
| RunT00, Telea | 20,201 | — |
| Zuruoke, InpaintCAModel | 24,048 | 33,875 |
| Marc Belmont, CNN residual | 40,101 | 40,101 |

A máscara conhecida vem da composição sintética. Essa condição mede a reconstrução com a localização já resolvida. O traçado automático dentro da caixa do D-Ogi obteve 19,256. As diferenças pequenas entre os três primeiros métodos não justificam escolher um novo motor com base nessas seis páginas. O KŌMA reutiliza o Cleaner instalado e limita a composição à seleção. Nenhum peso dos projetos externos foi incorporado.

### O que foi executado

- **D-Ogi** usou o detector do repositório em CPU, limite de 10% da página e pesos reais do Florence e do LaMa. Nas páginas reais, duas caixas aceitas caíram sobre a parte superior da página, longe do logotipo. A terceira ultrapassou o limite. A busca explícita por OKTOON não devolveu caixas nas três imagens.
- **Zuruoke e Marc Belmont** tiveram os checkpoints restaurados e as variáveis verificadas em TensorFlow 1.15.5. O Zuruoke falhou no caminho padrão de retrato por falta da máscara e foi medido com máscara fornecida em recortes de 432 × 224. A CNN usa janelas de 300 × 300 que podem cortar parte da caixa de 330 pixels. O projeto dela especifica TensorFlow 1.14.
- **Akash** foi medido reproduzindo a chamada do OpenCV no botão de processamento, sem a janela Tk. **RunT00** executou as rotinas de fusão, localização, seleção de candidatos e reparo. A fusão dos três recortes reais recusou o alinhamento. Ao usar o primeiro recorte como molde, só a primeira página foi aceita.
- **Duckmartians** disponibiliza o instalador e um manual. Conferi o hash do Lite para Windows e executei o modelo ONNX embutido em CPU, com recortes RGB de 512 × 512 e máscara binária. A interface, o pré-processamento proprietário e a edição Pro ficaram fora do ensaio.

### O que mudou no KŌMA

A [busca](../../packages/mini-backend/services/dewatermark_matching.py) adapta a ideia do RunT00 de verificar o molde pela parte visível. Nas bordas, procura por metade ou um terço do molde e reavalia todo o trecho visível, com um mínimo de 35% da energia dos gradientes. A [estimativa](../../packages/mini-backend/services/dewatermark.py) compara a direção dos contornos para evitar confundir texturas com logotipos. Se a posição mudar, a correlação de fase compara páginas de mesma largura, inclusive tiras de alturas diferentes. O alinhamento usa uma margem temporária, sem redimensionar a arte. Exige traços coincidentes em pelo menos três páginas e limita a área comparada a quatro megapixels. A busca confirma as posições nos originais antes do reparo. O AIO pede revisão se a caixa exceder 25% da página, a estimativa usar menos da metade das amostras, a confiança ficar abaixo de 0,35 ou menos de duas páginas forem reparadas. Para tiras maiores, use uma caixa e a busca vertical ou na página inteira.

Para aceitar um deslocamento, o detector procura traços coincidentes em duas direções. Isso reduz falsos alinhamentos com contornos simples de balões. Fragmentos de altura e posição compatíveis podem formar o mesmo logotipo mesmo com um espaço entre palavras. Se a opacidade estimada se concentra perto do limite configurado, a etapa automática pede revisão para proteger textos e molduras opacas.

A partir do pixel observado I, o KŌMA estima a opacidade α e a cor pré-multiplicada αW e recupera o fundo por (I − αW) / (1 − α). Com poucas amostras, filtra cor e opacidade em conjunto e limita picos de opacidade para evitar manchas. O [refino local](../../packages/mini-backend/services/dewatermark_refinement.py) compara detalhes repetidos entre páginas para incluir legendas fracas, usa vizinhos nas áreas lisas e estima a retícula a partir de pixels fora da seleção. Em áreas opacas a divisão não recupera o desenho escondido. [Inversão do molde][k-apply] · [Reparo][k-clean]

Os links externos apontam às revisões examinadas. Os links do KŌMA para o GitHub registram a base anterior do PR. Os links relativos apontam à implementação local.

## Comparação das seis referências

### RunT00/watermark-remover — marcas recorrentes, deslocadas ou cortadas

O utilitário alinha recortes, descarta pares com correlação baixa e combina as áreas válidas pela mediana. O detector usa correlação normalizada, rejeita janelas quase uniformes, refina escala e ângulo e agrupa picos duplicados. Para marcas esparsas, procura pelo núcleo denso e verifica o molde completo entre os melhores candidatos. A correlação mascarada permite avaliar a parte visível de uma marca cortada. [Fusão][r-align] · [Variância local][r-flat] · [Refino e verificação][r-core] · [Sobreposição parcial][r-edge]

A grade rígida pode acrescentar ocorrências com correlação local zero. O modelo de visão e linguagem opcional procura todo texto sobreposto à foto, inclusive legendas. Quando encontra poucos traços, a rotina de máscara pode preencher a caixa inteira. Em quadrinhos, exibir esses candidatos para revisão reduz o risco de apagar um diálogo. [Grade][r-grid] · [Instrução ao modelo][r-prompt] · [Máscara por contraste][r-strokes]

O padrão é inpainting com LaMa. O modo `auto` tenta inverter uma marca **branca** e compara o resultado com um fundo estimado pelo Telea. Para uma marca colorida, convém manter a estimativa por canal do KŌMA. Vale aproveitar os recortes independentes para regiões distantes, a composição limitada à máscara e o editor com comparação deslizante, pincel, retângulo e desfazer. [Opções][r-mode] · [Inversão][r-alpha] · [Reparo de áreas saturadas][r-repair] · [Composição][r-crop] · [Recortes][r-groups] · [Editor][r-ui]

O código é MIT. A busca por molde usa OpenCV e dispensa pesos. O reparo admite Telea ou a dependência opcional SimpleLama. O adaptador SimpleLama é Apache-2.0 e aceita um arquivo local ou baixa `big-lama.pt` da versão v0.1.0. [Licença][r-mit] · [Dependências][r-lib] · [Adaptador][r-weight] · [Apache-2.0][r-apache] · [Peso publicado][r-asset]

### D-Ogi/WatermarkRemover-AI — propostas de região para marcas desconhecidas

Florence-2 recebe um termo de busca e propõe caixas. A prévia mostra a área e a aceitação de cada caixa. A máscara pode cobrir a caixa inteira ou selecionar diferenças locais de contraste com dilatação. Essas diferenças também incluem hachuras, texto e contornos. Vale aproveitar a prévia e limitar o reparo aos traços confirmados. O adaptador LaMa combina a predição com a imagem pela intensidade da máscara. [Prévia][d-preview] · [Caixas][d-mask] · [Traços][d-strokes] · [Aplicação][d-lama] · [Composição][d-composite]

O projeto é MIT e identifica trechos de IOPaint sob Apache-2.0. O manifesto fixa a revisão e os hashes do Florence-2-large convertido, cuja ficha declara MIT. O outro peso é o `big-lama.pt` publicado por Sanster. A distribuição da Sanster tem 205.669.692 bytes e a do SimpleLama tem 205.803.670 bytes. Identificar cada arquivo pela origem e verificar os termos dos pesos separadamente da licença do código. [MIT][d-mit] · [Avisos e procedência][d-notices] · [Manifesto][d-florence] · [Ficha do Florence-2][d-hf] · [Sanster][d-file] · [SimpleLama][r-asset] · [Código LaMa][d-apache]

### zuruoke/watermark-removal — inpainting com máscara conhecida

A entrada principal escolhe uma máscara fixa pela orientação e pelo tipo de marca, aceita proporções dentro de ±5% e corta as dimensões para múltiplos de oito. Para uma página vertical, o código procura a pasta `potrait`. O repositório só inclui `utils/istock/landscape/mask.png`. O fluxo em lote aceita máscaras externas. Para o KŌMA, aproveitar a composição dentro da máscara e usar preenchimento temporário nas bordas para conservar a página inteira. [Pré-processamento][z-prepare] · [Máscaras incluídas][z-templates] · [Lote][z-batch] · [Composição][z-inpaint]

O projeto fixa TensorFlow 1.15.5. A pasta externa lista `checkpoint`, dados, índice e metagrafo de `snap-0`. A licença MIT cobre o código próprio. Segundo o `NOTICE`, os trechos adaptados em `inpaint_model.py` e `inpaint_ops.py` seguem a CC BY-NC 4.0, que restringe o uso concedido a fins não comerciais. Isso favorece usar o motor de reparo do KŌMA. [Dependências][z-tf] · [Pasta do modelo][z-dir] · [Checkpoint][z-drive] · [MIT][z-mit] · [NOTICE][z-notice] · [Licença original][z-license]

### marcbelmont/cnn-watermark-removal — correção residual em uma seleção

A rede aprende perturbações aditivas com retângulos sintéticos rotacionados. A inferência recorta ou preenche a entrada para 300 × 300 e soma a correção apenas dentro da seleção fornecida pelo usuário. O autor relata baixa generalização e tons de cinza em regiões saturadas. Para uma tira inteira, a ideia aproveitável é aplicar a correção residual em recortes selecionados na resolução original. [Geração e dimensões][m-train] · [Entrada][m-cli] · [Inferência][m-inf] · [Limitações do autor][m-limits]

O projeto fixa TensorFlow 1.14.0. O carregador captura falhas ao restaurar `/tmp/model.ckpt` e prossegue. O ensaio verificou que todas as variáveis estavam inicializadas após restaurar o checkpoint. A revisão consultada carece de licença explícita. [Dependências][m-tf] · [Pesos anunciados][m-weight] · [Anexo][m-zip] · [Carregador][m-inf] · [Árvore][m-tree]

### akash-rajak/Image-Watermark-Remover — limiar global

O botão de seleção chama `cv2.threshold` com limiar 150 em toda a imagem colorida. A rotina de arrastar um retângulo apenas exibe o recorte. O processamento dispensa pesos e binariza cada canal, perdendo gradações também fora da marca. Para quadrinhos, vale aproveitar a comparação entre original e resultado. A árvore carece de licença explícita. [Seleção][a-rect] · [Caminho do botão][a-code] · [Árvore][a-tree]

### duckmartians/AI-Watermark-Remover — edição manual e revisão em lote

A revisão contém apenas arquivos README e carece de licença explícita. O autor descreve modelos embutidos no aplicativo, distribui o Lite para Windows e macOS e lista o Pro para Windows com NVIDIA no Drive. O modelo do Lite executou com ONNX Runtime. O projeto não identifica claramente a arquitetura nem concede uma licença de redistribuição dos pesos. [Árvore][u-tree] · [Edições][u-hw] · [Modelos][u-models] · [Lite v1.0.2][u-release] · [Pro][u-drive]

O manual descreve pincel, caixa, borracha, texto como máscara, desfazer e contagem de páginas ignoradas. O lote agrupa por proporção. Em quadrinhos, duas páginas de mesma proporção podem trazer a marca em alturas diferentes. Usar o agrupamento para organizar a revisão e confirmar a posição em cada página. [Recursos][u-ui] · [Controles e lote][u-batch]

Para os projetos sem licença explícita, limitar o reaproveitamento às ideias e implementar o comportamento de forma independente. [Orientação do GitHub sobre licenciamento][gh-licenses]

## Validação na aplicação

Em Classic e Noir, o Playwright comparou o SHA-256 dos arquivos finais com o conteúdo do formulário enviado a `/pipeline/batch`. Nos dois temas, as seis páginas sintéticas marcadas chegaram como PNGs reparados e as quatro páginas de controle chegaram com os bytes originais. No caminho manual, o teste verificou também se as prévias do AIO, do Cleaner e do Tradutor correspondiam aos arquivos novos. Os ZIPs abriram sem erros e preservaram as páginas ignoradas. O teste usou a interface React e o FastAPI local com simulações da ponte desktop, do catálogo e da autenticação.

Repeti o fluxo com **detecção RT-DETR v2 e OCR Pororo em coreano** na CPU. O AIO processou as três páginas da issue no modo automático do Classic e as mesmas três mais uma página de controle no modo manual do Noir. Em uma execução separada, os originais passaram pelos mesmos dois modelos. Tradução, segmentação e renderização estavam desligadas. [Entrada do detector][k-detect] · [Entrada do OCR][k-ocr]

| Página | OCR do original | OCR após os dois modos de remoção |
| --- | --- | --- |
| 1 | Um bloco de diálogo | Mesmo texto e mesma caixa |
| 2 | Duas regiões, com `GRC` e `핵'` | A primeira passou a `OC` e a caixa variou um pixel. A segunda apareceu apenas no fluxo manual. Ambas ficam fora da marca. |
| 3 | Um diálogo e uma região da marca lida como `툰 오케이툰` | O diálogo manteve o mesmo texto. A região da marca deixou de ser detectada. |

A verificação mostra quais páginas a pipeline recebeu e o efeito observado na detecção. Não permite atribuir melhora geral de precisão ao OCR. A primeira passagem de diagnóstico usou o Manga OCR em japonês. A comparação da tabela usa só o Pororo.

Não há imagem limpa de referência para as três páginas OKTOON. Na inspeção visual, o reparo automático reduziu as letras grandes e a legenda inferior e preservou o celular. Ainda há pontos claros em traços escuros e pequenas interrupções em linhas finas. A [amostra com outra marca sobre o rosto](https://github.com/klaus-2/koma-studio/issues/69#issuecomment-8077092910) ficou intacta com o molde OKTOON.

Em outro ensaio, selecionei a faixa sobre o rosto e executei o Qwen pelo editor manual, com o modelo e o executável reais. As duas gerações removeram a faixa e produziram detalhes diferentes nos olhos e no cabelo. Os arquivos do ZIP, as prévias e os bytes enviados ao AIO coincidiram nas quatro páginas de cada tema. Na página do rosto, nenhum pixel fora da seleção mudou. Um cancelamento no Noir encerrou o processo de inferência local e liberou o editor para a segunda tentativa. O teste com o Cleaner em fundo branco também preservou todos os pixels externos à seleção.

O ONNX da edição Lite do Duckmartians apagou parte do rosto ao preencher um retângulo sobre a faixa. O resultado com máscara conhecida da tabela mede outra tarefa. Nenhum dos dois testes permite inferir como o aplicativo Pro ou o processamento proprietário se comportariam.

[q-gguf]: https://huggingface.co/unsloth/Qwen-Image-2.1-Turbo-GGUF
[q-encoder]: https://huggingface.co/unsloth/Qwen3-VL-8B-Instruct-GGUF
[q-vae]: https://huggingface.co/unsloth/Qwen-Image-2.1-FP8/tree/main/vae
[q-cli]: https://github.com/leejet/stable-diffusion.cpp/releases/tag/master-1352-400a530
[q-guide]: https://unsloth.ai/docs/models/qwen-image-2.1/qwen-image-2.1-turbo
[q-license]: https://huggingface.co/Qwen/Qwen-Image-2.1-Turbo/blob/main/LICENSE

[k-detect]: https://github.com/klaus-2/koma-studio/blob/a1718351eca77a74cb690c344ee2e54ac83d0e18/packages/mini-backend/pipelines/batch/orchestrator.py#L606-L629
[k-ocr]: https://github.com/klaus-2/koma-studio/blob/a1718351eca77a74cb690c344ee2e54ac83d0e18/packages/mini-backend/pipelines/batch/orchestrator.py#L652-L676
[r-align]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/tools/merge_stamps.py#L273-L299
[k-apply]: https://github.com/klaus-2/koma-studio/blob/a1718351eca77a74cb690c344ee2e54ac83d0e18/packages/mini-backend/services/dewatermark.py#L712-L745
[k-clean]: https://github.com/klaus-2/koma-studio/blob/a1718351eca77a74cb690c344ee2e54ac83d0e18/packages/mini-backend/pipelines/batch/stages.py#L701-L736
[r-flat]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/tools/remove_watermark_batch.py#L359-L373
[r-core]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/tools/remove_watermark_batch.py#L636-L673
[r-edge]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/tools/remove_watermark_batch.py#L414-L448
[r-grid]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/tools/remove_watermark_batch.py#L880-L921
[r-prompt]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/tools/remove_watermark_batch.py#L2053-L2069
[r-strokes]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/tools/remove_watermark_batch.py#L1805-L1822
[r-mode]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/tools/remove_watermark_batch.py#L2189-L2198
[r-alpha]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/tools/remove_watermark_batch.py#L1090-L1118
[r-repair]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/tools/remove_watermark_batch.py#L2470-L2510
[r-crop]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/tools/remove_watermark_batch.py#L1287-L1325
[r-groups]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/tools/remove_watermark_batch.py#L1356-L1374
[r-ui]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/tools/fix_missed_gui.py#L1244-L1255
[r-mit]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/LICENSE#L1-L13
[r-lib]: https://github.com/RunT00/watermark-remover/blob/20e421cd7c6730b112279139f199c1e87dc11ee27a7f239c241a250ed30307b1/requirements.txt#L1-L8
[r-weight]: https://github.com/enesmsahin/simple-lama-inpainting/blob/0790c455160991a6a1417723a68d3d48e3c859e5/simple_lama_inpainting/models/model.py#L7-L29
[r-apache]: https://github.com/enesmsahin/simple-lama-inpainting/blob/0790c455160991a6a1417723a68d3d48e3c859e5/LICENSE#L1-L3
[r-asset]: https://github.com/enesmsahin/simple-lama-inpainting/releases/tag/v0.1.0
[d-preview]: https://github.com/D-Ogi/WatermarkRemover-AI/blob/127108a5bff1b880ad34ba26ac8b60710b69bb3b/remwm.py#L152-L180
[d-mask]: https://github.com/D-Ogi/WatermarkRemover-AI/blob/127108a5bff1b880ad34ba26ac8b60710b69bb3b/remwm.py#L119-L149
[d-strokes]: https://github.com/D-Ogi/WatermarkRemover-AI/blob/127108a5bff1b880ad34ba26ac8b60710b69bb3b/remwm.py#L92-L103
[d-lama]: https://github.com/D-Ogi/WatermarkRemover-AI/blob/127108a5bff1b880ad34ba26ac8b60710b69bb3b/remwm.py#L620-L628
[d-composite]: https://github.com/D-Ogi/WatermarkRemover-AI/blob/127108a5bff1b880ad34ba26ac8b60710b69bb3b/lama_inpaint/processing.py#L81-L103
[d-mit]: https://github.com/D-Ogi/WatermarkRemover-AI/blob/127108a5bff1b880ad34ba26ac8b60710b69bb3b/LICENSE#L1-L13
[d-notices]: https://github.com/D-Ogi/WatermarkRemover-AI/blob/127108a5bff1b880ad34ba26ac8b60710b69bb3b/THIRD_PARTY_NOTICES.md#L3-L28
[d-florence]: https://github.com/D-Ogi/WatermarkRemover-AI/blob/127108a5bff1b880ad34ba26ac8b60710b69bb3b/models/florence.json#L1-L29
[d-hf]: https://huggingface.co/florence-community/Florence-2-large/blob/4271c66b88cdbc05735372ec13b2360108de5317/README.md#L1-L7
[d-file]: https://github.com/Sanster/models/releases/tag/add_big_lama
[d-apache]: https://github.com/advimman/lama/blob/786f5936b27fb3dacd2b1ad799e4de968ea697e7/LICENSE#L1-L3
[z-prepare]: https://github.com/zuruoke/watermark-removal/blob/e51eecb67442b471417abde488d6f62190dffecd/preprocess_image.py#L17-L49
[z-templates]: https://github.com/zuruoke/watermark-removal/tree/e51eecb67442b471417abde488d6f62190dffecd/utils
[z-batch]: https://github.com/zuruoke/watermark-removal/blob/e51eecb67442b471417abde488d6f62190dffecd/batch_test.py#L63-L85
[z-inpaint]: https://github.com/zuruoke/watermark-removal/blob/e51eecb67442b471417abde488d6f62190dffecd/inpaint_model.py#L272-L297
[z-tf]: https://github.com/zuruoke/watermark-removal/blob/e51eecb67442b471417abde488d6f62190dffecd/requirements.txt#L1-L2
[z-dir]: https://github.com/zuruoke/watermark-removal/blob/e51eecb67442b471417abde488d6f62190dffecd/model/txt.text#L1
[z-drive]: https://drive.google.com/drive/folders/1xRV4EdjJuAfsX9pQme6XeoFznKXG0ptJ?usp=sharing
[z-mit]: https://github.com/zuruoke/watermark-removal/blob/e51eecb67442b471417abde488d6f62190dffecd/LICENSE#L1-L13
[z-notice]: https://github.com/zuruoke/watermark-removal/blob/e51eecb67442b471417abde488d6f62190dffecd/NOTICE#L1-L8
[z-license]: https://github.com/JiahuiYu/generative_inpainting/blob/3a5324373ba52c68c79587ca183bc10b9e57b783/LICENSE#L45-L53
[m-train]: https://github.com/marcbelmont/cnn-watermark-removal/blob/b1ed26376bb2f2693714c1b5d4d657bfa4dcb59f/dataset.py#L19-L48
[m-cli]: https://github.com/marcbelmont/cnn-watermark-removal/blob/b1ed26376bb2f2693714c1b5d4d657bfa4dcb59f/watermarks.py#L281-L293
[m-inf]: https://github.com/marcbelmont/cnn-watermark-removal/blob/b1ed26376bb2f2693714c1b5d4d657bfa4dcb59f/watermarks.py#L129-L161
[m-limits]: https://github.com/marcbelmont/cnn-watermark-removal/blob/b1ed26376bb2f2693714c1b5d4d657bfa4dcb59f/README.md#L9-L19
[m-tf]: https://github.com/marcbelmont/cnn-watermark-removal/blob/b1ed26376bb2f2693714c1b5d4d657bfa4dcb59f/requirements.txt#L1-L6
[m-weight]: https://github.com/marcbelmont/cnn-watermark-removal/blob/b1ed26376bb2f2693714c1b5d4d657bfa4dcb59f/README.md#L34-L37
[m-zip]: https://github.com/marcbelmont/cnn-watermark-removal/files/1594328/data.zip
[m-tree]: https://github.com/marcbelmont/cnn-watermark-removal/tree/b1ed26376bb2f2693714c1b5d4d657bfa4dcb59f
[a-rect]: https://github.com/akash-rajak/Image-Watermark-Remover/blob/66fc6d60162bf288486573b3aefd107444110e26/image_watermark_remover.py#L51-L68
[a-code]: https://github.com/akash-rajak/Image-Watermark-Remover/blob/66fc6d60162bf288486573b3aefd107444110e26/image_watermark_remover.py#L92-L106
[a-tree]: https://github.com/akash-rajak/Image-Watermark-Remover/tree/66fc6d60162bf288486573b3aefd107444110e26
[u-tree]: https://github.com/duckmartians/AI-Watermark-Remover/tree/7266dc66bd2ea19ce8ff22c7be765d5a828b805d
[u-hw]: https://github.com/duckmartians/AI-Watermark-Remover/blob/7266dc66bd2ea19ce8ff22c7be765d5a828b805d/README.md#L28-L39
[u-models]: https://github.com/duckmartians/AI-Watermark-Remover/blob/7266dc66bd2ea19ce8ff22c7be765d5a828b805d/README.md#L79-L81
[u-release]: https://github.com/duckmartians/AI-Watermark-Remover/releases/tag/v1.0.2
[u-drive]: https://drive.google.com/drive/folders/1FwJ8C8Rx-nqpOh5wErXWz-p3LucWNwW3
[u-ui]: https://github.com/duckmartians/AI-Watermark-Remover/blob/7266dc66bd2ea19ce8ff22c7be765d5a828b805d/README.md#L94-L100
[u-batch]: https://github.com/duckmartians/AI-Watermark-Remover/blob/7266dc66bd2ea19ce8ff22c7be765d5a828b805d/README.md#L113-L126
[gh-licenses]: https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository
