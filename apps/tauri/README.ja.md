# KŌMA Studio

> **スキャンレーションのための無料・オープンソースのデスクトップツールキット**：検出、OCR、翻訳、クリーニング、写植、書き出しまで、すべてローカルで動作します。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../../LICENSE)
[![Discord](https://img.shields.io/badge/Discord-join%20us-5865F2?logo=discord)](https://discord.gg/tzaV2efD4e)
[![Website](https://img.shields.io/badge/website-koma--studio.site-111827)](https://koma-studio.site/)

[English](./README.md) · [Português (BR)](./README.pt-BR.md) · [Español](./README.es.md) · **日本語**

> ### 🚀 アクティブデスクトップシェル (v2 · `1.5.0`)
> KŌMA Studio v2 は **Tauri 2 + React 19** 上で動作し、2 層構造の Python AI サイドカー、
> ハイブリッド OTA UI/バックエンド更新、Zstd バイナリ差分アップデートを備えています。

---

## 概要

KŌMA Studio は、コミック・漫画・マンファ・マンホァを翻訳するためのデスクトップアプリケーションです。
スキャンレーションのパイプライン全体を 1 つのワークスペースにまとめています。ページを読み込ませると、
テキストを検出し、読み取り、翻訳し、元の写植を消去し、結果の組版を支援します。

**100% 無料。** プラン、ティア、クォータ、クレジット、体験版、有料機能は一切ありません。リポジトリに
含まれるすべての機能を誰でも利用できます。クラウド AI プロバイダーの API キーを持ち込む場合、通信は
そのプロバイダーと直接行われます。当方が仲介したり計測したりすることはありません。

**ローカル優先。** 検出、OCR、インペイント、セグメンテーション、オフライン翻訳は、同梱の Python
サイドカーを通じて自分のマシン上で実行されます。モデルの重みは公開リポジトリ（Hugging Face、
ModelScope、GitHub リリース）から必要に応じてダウンロードされ、ローカルにキャッシュされます。

**テレメトリなし。** 本アプリは解析データ、利用統計、行動データを収集しません。送信され得る通信の
完全な一覧は[プライバシーとテレメトリ](#プライバシーとテレメトリ)を参照してください。

## 機能

| 工程 | 内容 |
| --- | --- |
| **取り込み** | 画像・PDF・PSD・CBZ/7z・`.koma` SQLite プロジェクト、縦長ウェブトゥーン (`VirtualPage`) の Smart Split と ORB+RANSAC 位置合わせ |
| **検出** | `RT-DETR v2`、`Koharu Layout HighRes`、`Split Detector CPU`、`YSGYolo OBB`、`Text Style Classifier 8-Head` |
| **OCR** | `Hayai OCR v2.7`、`Baberu OCR v1.2`、`PP-OCRv6`、`PaddleOCR-VL 1.6`、`HunyuanOCR 1.5 GGUF`、`Qwen3-VL 4B`、`Manga OCR Mobile`、`CharSpot`、`Meiki OCR`、`OSD Script Router` |
| **翻訳** | オフライン GGUF/CT2 (`Hy-MT3`、`Gemma 4`、`Qwen3 8B`、`EuroLLM 9B`、`TranslateGemma 4B`、`GalTransl v4`、`Sakura 14B`) または BYOK クラウド、VLM モザイク文脈、軽量チャプターメモリ、ILP 話者推定、自動用語集、30 キーローテーション |
| **セグメンテーション・クリーニング** | `Koharu Hi-SAM (PageGlyphMap)`、`SAM 2.1 Tiny`、`CTD Text Mask`、3 段階の数理＋ニューラル消去 (`LaMa Large Dynamic`、`LaMa Manga INT8`、`MI-GAN`、ローカル `sd.cpp`) |
| **写植・レビュー** | Typography v2（曲線・アーチ、グラデーション、3D シャドウ、プリセット）、手動スキャンレーターツール、5 モード比較レビュー、一括検索置換、見開きリーダー、自動彩色 (Colorizer) |
| **書き出し・自動化** | 双方向 PSD、`BallonsTranslator`/`comic-translate`/`LabelPlus`/`.koma` 相互運用、Streamable HTTP MCP サーバー、ヘッドレス CLI、MV3 ブラウザ拡張 |
| **AIO** | Fork-Join バッチ実行、ハードウェア別 VRAM バッジ (`Above your hardware`)、低 VRAM 自動フォールバック、工程別コントロール |

さらに: 14 言語の UI、コミュニティフィード、リソースガイド、保存先変更対応の Model Vault、
キーボードショートカット、Discord リッチプレゼンス、ハイブリッド OTA/Zstd アップデーター。

## アーキテクチャ

```
┌───────────────────────────────────────────────────────────┐
│ デスクトップシェル — Tauri 2 (Rust)                         │
│  · ウィンドウ/更新/ディープリンク · 安全な IPC · 証明書ピン留め │
│  ┌─────────────────────────────────────────────────────┐  │
│  │ UI — React 19 + Vite 6 + TypeScript + Zustand       │  │
│  └─────────────────────────────────────────────────────┘  │
│  ┌─────────────────────────────────────────────────────┐  │
│  │ サイドカー — FastAPI "mini-backend" (127.0.0.1)      │  │
│  │  検出 · OCR · 翻訳 · インペイント · 書き出し           │  │
│  └─────────────────────────────────────────────────────┘  │
└───────────────────────────────────────────────────────────┘
             ▲ 任意・セルフホスト
             └── auth-server（アカウント、JWT）— apps/auth-server/ に同梱
```

| ディレクトリ | 内容 |
| --- | --- |
| `../../packages/interface/` | React アプリケーション（ページ、domains、hooks、i18n、stores） |
| `src-tauri/` | Rust デスクトップシェル、IPC コマンド、サイドカー管理、アップデーター |
| `scripts/` | ビルド・監査・QA ツール（Node ESM） |
| `resources/` | フォント、テンプレート、サンプルアセット |
| `tests/e2e/` | Playwright シナリオと QA マトリクス |

## 必要環境

- **[Bun](https://bun.sh) ≥ 1.4**：唯一サポートされるパッケージマネージャー兼スクリプトランナー
- **Node.js ≥ 22.18**：`scripts/` 配下のビルドスクリプトで使用
- **Rust ≥ 1.77** と OS ごとの [Tauri 2 の前提条件](https://v2.tauri.app/start/prerequisites/)
- **Python 3.11+** — mini-backend サイドカー用 (CI は 3.12 を使用)
- GPU は任意です。すべて CPU にフォールバックします（低速）

## はじめかた

```bash
git clone https://github.com/klaus-2/koma-studio.git
cd koma-studio
cd apps/tauri

# 1. フロントエンドの依存関係
bun install

# 2. 環境変数
cp .env.example .env        # ローカル利用ではすべて任意です

# 3. 実行
bun run dev                 # UI のみ、ブラウザで
bun run tauri:dev           # デスクトップアプリ全体（初回に Python サイドカーを自動構築）
```

`bun run tauri:dev` は初回に Python サイドカーを自動で構築します。`.venv-mini` を作成し
`packages/mini-backend/requirements.txt` をインストールします。2 回目以降は `requirements.txt` の SHA-256 を
`.venv-mini/.koma-install-stamp.json` と比較し、一致すればインストールを完全にスキップします。つまり
依存関係が変わったときだけ再インストールが走ります。

> 初回の構築では PyTorch などを取得するため数 GB になります。ダウンロードは `.cache/pip` にキャッシュ
> されるため、後で再インストールしても再利用されます。適切な `python3` が `PATH` にない場合は
> `MINI_BACKEND_PYTHON` で使用するインタープリタを指定してください。

手動で操作したい場合:

```bash
bun run mini:check          # サイドカーは準備済みか? 終了コード 0 = はい、1 = 構築が必要、4 = 使用不能（tauri:dev は起動を拒否）
bun run mini:ensure         # 必要な場合のみ構築（dev:desktop が並列で起動するもの。tauri:dev はゲートを呼ぶ）
bun run mini:install-deps   # 完全な再インストールを強制。使用不能と証明された venv は一度だけ自動で削除・再作成

# CPU セットの代わりに GPU プロファイルを構築（下の「リリースビルド」を参照）
bun run mini:install-deps --profile nvidia-cuda

KOMA_SKIP_MINI_BOOTSTRAP=1 bun run tauri:dev   # フロントエンドのみ、サイドカーなし
```

## スクリプト

| コマンド | 用途 |
| --- | --- |
| `bun run dev` | Vite 開発サーバー |
| `bun run tauri:dev` | 開発モードのデスクトップアプリ |
| `bun run build` | `tsc --noEmit` と本番バンドル |
| `bun run tauri:build` | デスクトップインストーラー |
| `bun run test` | Vitest（jsdom） |
| `bun run test:browser` | 実ブラウザでの Vitest |
| `bun run test:e2e` | Playwright の E2E |
| `bun run lint` / `lint:strict` | ESLint（基準値 / 警告ゼロ） |
| `bun run typecheck` | TypeScript のみ |
| `bun run audit:lines` | 1 ファイル 1000 行の上限チェック |
| `bun run audit:deps` | dependency-cruiser による境界検査 |
| `bun run qa:e2e-plan` | E2E シナリオマトリクスの検証 |

mini-backend のテスト:

```bash
cd packages/mini-backend
python -m pytest tests -q
```

## リリースビルドとハードウェアプロファイル

デスクトップインストーラーは thin です: `bun run release:win`（および
`release:linux` / `release:mac` 相当）は mini-backend サイドカーを埋め込まずに
`tauri build` を実行します — サイドカーは後から runtime artifact としてインストール
されます。

サイドカーはハードウェアアクセラレーションプロファイルごとにビルドされます。プロファイル
によって `.venv-mini` にプロビジョニングされる `packages/mini-backend/requirements*.txt`
が決まり、PyInstaller が凍結するのはその venv です。つまりプロファイルのネイティブ
ライブラリ（CUDA の DLL、ROCm や OpenVINO の execution provider）が、そのプロファイル用に
出力される `mini-backend` サイドカーの**中に**コンパイルされます。プロファイルは CPU セット
を**置き換える**ものであり、追加するものではありません。

| プロファイル | Windows | macOS | Linux | インストール内容 |
| --- | :-: | :-: | :-: | --- |
| `cpu`（既定） | ✅ | ✅ | ✅ | 基本セットのみ。可搬性が高く GPU ドライバ不要 |
| `nvidia-cuda` | ✅ | — | ✅ | `onnxruntime-gpu` と CUDA 12 ランタイム（RTX 20xx 以降） |
| `nvidia-cuda-legacy` | ✅ | — | ✅ | 同じ CUDA 12 スタックを Pascal（GTX 10xx）向けに調整 |
| `nvidia-tensorrt` | ✅ | — | ✅ | TensorRT プロバイダ付きの CUDA スタック |
| `amd-rocm` | — | — | ✅ | `onnxruntime-rocm`（Windows 向け ROCm ビルドは存在しません） |
| `intel-openvino` | ✅ | — | ✅ | Intel の iGPU/NPU/CPU 向け `onnxruntime-openvino` |
| `apple-mps` | — | ✅ | — | Apple Silicon。Metal は既定の PyTorch wheel に含まれます |

すべてのプロファイルファイルは `-r requirements.txt` で始まるため、アクセラレーション
ビルドは常に基本セット**に加えて**そのプロファイルのネイティブ wheel という構成になり、
依存関係ツリーが分岐することはありません。

### プロファイルの選択

```bash
# 明示的なフラグ
bun run mini:install-deps --profile nvidia-cuda

# または環境変数
KOMA_BUILD_PROFILE=nvidia-cuda bun run mini:install-deps
```

優先順位は `--profile` › `$KOMA_BUILD_PROFILE` › `.env` の値 › `cpu` です。いずれも
指定されていない実行では `cpu` がプロビジョニングされ、無人実行の再現性が保たれます。

`.venv-mini/.koma-install-stamp.json` は、venv がプロビジョニングされた時点の
プロファイルを記録します。CPU の venv の上に CUDA をビルドしようとすると、再利用では
なく再インストールになります。

`bun run tauri:dev` は影響を受けません。開発時はプロビジョニングされた venv をそのまま
使います。アクセラレーション済みの venv で開発したい場合は、プロファイルを明示的に渡して
ください:

```bash
bun run mini:install-deps --profile nvidia-cuda
```

## 設定

すべて `.env`（git 管理外）で制御します。注釈付きの一覧は [`.env.example`](./.env.example) を参照
してください。ローカル実行に必須の項目はありません。主なもの:

| 変数 | 意味 |
| --- | --- |
| `VITE_AUTH_API_URL` | セルフホストの認証サーバー。なくてもアプリは動作します |
| `VITE_AUTH_DISABLED` | ローカルモード。dev で `true` または未設定ならログイン画面なし、認証機能は非表示。`false` なら認証サーバーが必要になり、`dev:desktop` が起動します |
| `VITE_LOCAL_API_URL` | mini-backend のアドレス（既定 `http://localhost:8001`） |
| `KOMA_MODELS_ROOT` | AI の重みの保存先。空ならアプリデータディレクトリ |
| `KOMA_EXTERNAL_STORAGE_ROOT` | 大きなプロジェクトデータ用の外部ルート（任意） |
| `VITE_BUG_REPORT_API_URL` | バグレポートを受け取るHTTPSエンドポイント。空の場合は送信が無効になります |
| `MINI_BACKEND_*_API_KEY` | 自分のクラウドプロバイダーのキー。サイドカーが直接使用します |

### 任意: 認証サーバー

アカウント、ログイン、コミュニティフィードは、`apps/auth-server/` に同梱されている**認証サーバー**が
提供します。KŌMA Studio は認証サーバーなしでも完全にローカルモードで動作します。認証が必要な
機能を使う場合のみ必要です。認証を必須にするには `VITE_AUTH_DISABLED=false` を設定してください。
`dev:desktop` は同じフラグを読み、認証サーバーも一緒に起動します。audience `"koma-studio-backend"` の JWT を発行します。環境変数の全一覧は
[`apps/auth-server/.env.example`](../../apps/auth-server/.env.example)、セットアップは
[`apps/auth-server/README.md`](../../apps/auth-server/README.md) を参照してください。

## プライバシーとテレメトリ

KŌMA Studio には**解析もテレメトリもありません**。イベントトラッキング、利用状況レポート、バック
グラウンドのビーコン送信は行いません。アプリが送信し得るリクエストの全一覧:

| 通信 | タイミング | 無効化の方法 |
| --- | --- | --- |
| モデルのダウンロード | モデルマネージャーでモデルを導入したとき | 導入しない |
| クラウド AI プロバイダー | 自分の API キーを設定しクラウド工程を実行したとき | 設定しない |
| バグ報告 | アプリ内フォームを送信したとき（本文と添付したスクリーンショット） | webhook を未設定にする |
| 更新確認 | 起動時に最新バージョンを問い合わせ | 設定画面で無効化 |
| Discord リッチプレゼンス | 有効にした場合のみ。現在のアクティビティのみ送信 | 既定で無効 |
| 認証サーバー | 設定してログインした場合のみ | 設定しない |

エラーログは**ローカル**に書き出され（winston / `tauri-plugin-log`）、自動送信されることはありません。
`interface/security/` の不正利用対策とデスクトップ登録ハンドシェイクは、セルフホスト環境向けの
ローカルな整合性シグナルであり、ユーザー追跡ではありません。

## サードパーティのモデルとライセンス

アプリケーションのコードは MIT です。**AI モデルは実行時にダウンロードされ、それぞれ独自のライセンス
を持ちます**。その遵守は利用者の責任です。MIT より制限が強く、商用利用を許可しないものもあります。
特に注意すべきもの:

| コンポーネント | 提供元 | ライセンス |
| --- | --- | --- |
| Comic Text Detector | [dmMaze/comic-text-detector](https://github.com/dmMaze/comic-text-detector) | **GPL-3.0** |
| Manga OCR | [kha-white/manga-ocr](https://github.com/kha-white/manga-ocr) | Apache-2.0 |
| Pororo / brainOCR | [kakaobrain/pororo](https://github.com/kakaobrain/pororo) | Apache-2.0 |
| PaddleOCR / RapidOCR の重み | ModelScope `RapidAI/RapidOCR` | Apache-2.0 |
| LaMa インペイント | [advimman/lama](https://github.com/advimman/lama) | Apache-2.0 |
| EasyOCR | [JaidedAI/EasyOCR](https://github.com/JaidedAI/EasyOCR) | Apache-2.0 |

⚠️ `packages/mini-backend/models/` の一部のアダプターコードはこれらのプロジェクトに由来します。ビルドを再配布
する場合は各ライセンスを確認してください。**特に GPL-3.0 のコンポーネントにはコピーレフト義務**が
あり、下流の配布はこれを満たす必要があります。
[`docs/THIRD-PARTY-NOTICES.md`](../../docs/THIRD-PARTY-NOTICES.md) を参照してください。

## コントリビュート

貢献を歓迎します。開発フローは [CONTRIBUTING.md](../../CONTRIBUTING.md)、コミュニティの行動基準は
[CODE_OF_CONDUCT.md](../../CODE_OF_CONDUCT.md) を参照してください。セキュリティに関する問題は
[SECURITY.md](../../SECURITY.md) をご覧ください。脆弱性については公開 issue を作成しないでください。

## コミュニティ

- Discord: <https://discord.gg/tzaV2efD4e>
- ウェブサイト: <https://koma-studio.site/>
- メール: <klaus@koma-studio.site>

## ライセンス

[MIT](../../LICENSE) © Klaus