<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <b>日本語</b></p>

https://github.com/user-attachments/assets/525e879b-edf9-48de-8423-e6c952e1eee3

<sub>デモに含まれる第三者のシーン：[Shiomi Pier](https://github.com/shubhu121/shiomi-pier)（shubhu121、MIT）、[Codevember 2026 · 19](https://mrdoob.github.io/codevember-2026/19/)（mrdoob、MIT）。そのほかのシーンは作者が制作したものです。</sub>

<div align="center">

# RT 3D VP Studio

**コード映像と AI エージェントをつなぐ 3D バーチャルプロダクションスタジオ。three.js のシーン JSON やシーンコードを読み込み、調整してからエージェントに修正やレンダリングを任せられます。**<br>
**エージェントがセットを組み、カメラを置き、パスを書き出します。あなたはいつでも引き継いで微調整できます。ComfyUI につないでカメラワークを詰め、パスを動画生成モデルに渡すこともできます。**

[![version](https://img.shields.io/badge/version-0.9.4-2ea44f)](CHANGELOG.md)
[![license](https://img.shields.io/badge/license-AGPL--3.0%20%2B%20commercial-blue)](LICENSE)
[![python](https://img.shields.io/badge/python-3.10%2B-3776ab?logo=python&logoColor=white)](pyproject.toml)
[![three.js](https://img.shields.io/badge/three.js-r187-000000?logo=threedotjs&logoColor=white)](THIRD_PARTY_NOTICES.md)
[![ComfyUI](https://img.shields.io/badge/ComfyUI-custom%20node-8a2be2)](#comfyui-連携パスを動画モデルへ)
[![MCP](https://img.shields.io/badge/MCP-24%20tools-ff6b35)](#agent--mcp)

[概要](#概要) · [チュートリアル](#チュートリアル) · [機能](#機能) · [MCP](#rt-3d-vp-studio--mcp) · [構成](#技術構成) · [流れ](#使い方の流れ) · [インストール](#インストール) · [ライセンス](#ライセンスと免責事項)

</div>

---

## 概要

RT 3D VP Studio は **three.js ベースの軽量な 3D ソフトウェア**で、次の 3 つのために作られています。

- **コード映像**：シーン、ショット、アニメーションはすべて JSON データとコードなので、スクリプトで生成し、バージョン管理し、まとめてレンダリングできます。
- **AI エージェントによる操作**：Claude Code、Codex、Antigravity が MCP を通じて、シーン作成、カメラ設定、レンダリング、動画生成を直接行います。
- **動画モデルへの接続**：ComfyUI や動画生成プラットフォームを通じて、条件付けパスを動画生成モデルに渡します。

AI が見えないところで作業するブラックボックスではありません。同じシーンをいつでもエディタで開けます。**カメラを動かす、キーフレームを直す、ショットを切る、を自分の手で行え**、エージェントは次のステップでその変更をそのまま読み取ります。意見や書き込みは RT モニター経由でエージェントに届きます。主導権は常にあなたにあります。

> ひとことで言えば：**手間のかかる作業はエージェントに、演出の判断はあなたに。**

---

## チュートリアル

各ボタンの画像付きの基礎チュートリアルです。初めての方は 1 つ目から始めてください。

| チュートリアル | 内容 | 手順 |
|---|---|---|
| [**スタンドアロン版スタジオ**](docs/TUTORIAL_STANDALONE.ja.md) | 小さなシーンを作り、カメラを決めて画像を 1 枚レンダリング。ComfyUI は不要 | プロジェクト作成 → カメラ・地面・ライト → オブジェクト → レイヤー → カメラ → キャラクター → 雰囲気 → レンダリング → 保存 |
| [**ComfyUI 版**](docs/TUTORIAL_COMFYUI.ja.md) | そのシーンを ComfyUI に移し、カメラワークを付けてレンダリング | シーンを移す → 編集を引き継ぐ → Camera Control → Shot Edit → カメラワークを選ぶ → レンダリング |
| [**Agent でシーンを作る**](docs/TUTORIAL_AGENT.ja.md) | 対話だけで制作・撮影・修正。実際の会話付き | Agent を接続 → 空のシーン → 作りたいシーンを伝える → カメラを動かす → モニターで確認 → 囲んで修正 |

---

## 機能

### three.js ベースの本格的な 3D ソフト

| 項目 | 内容 |
|---|---|
| シーン | プリミティブ（立方体、球、円柱、Grid 平面…）、ライト、リグ付きキャラクター、FBX / GLB / OBJ、3D ガウシアンスプラット（Spark）、パーティクル（炎、煙、雨、雪…）、地形 / 部屋 / 街路の生成、スキャッタリング、シーンモジュール（海面、ボリュメトリック雲、レンズフレア） |
| モデリング | **コードモデリング**（`build_model`）：エージェントがパーツライブラリを使って JavaScript を書き、隔離された環境でモデルを生成し、四面図プレビューで自己確認します。完成したモデルは素材ライブラリに保存して再利用できます。オプションの **sand3d** バックエンド（Python CAD：ブーリアン、フィレット、ロフト、歯車やねじ、草・木・岩などの自然物。別途インストール） |
| アニメーション | キーフレーム、パスカーブ、数式カーブ、音声駆動カーブ、群衆の動き（パス追従 / 徘徊 / 群れ、自動回避） |
| カメラ | 焦点距離、フォーカス、ダッチアングル、`look_at` による照準。ドリー、オービット、パン、クレーン、フォロー、ドリーズーム、手持ちの揺れ、肩越しなどのプロシージャルなカメラワークプリセット |
| レンダリング | 画質 `draft` → `film`、トーンマッピング（Neutral / AgX / ACES）、AO、ソフトシャドウ、被写界深度、モーションブラー。オプションでパストレーシング |
| 素材 | 必要に応じてダウンロードする CC0 素材ライブラリ（Poly Haven、ambientCG、Kenney、Quaternius など）、HDRI 環境、PBR マテリアルプリセット |
| インポート | three.js のシーン JSON（エディタの書き出し、`Object3D.toJSON()`）を、ライト、背景、環境マップごと読み込み。Blender のシーン（`.blend`）もマテリアル、アニメーション、カメラ、ライトごと読み込み |

### スタンドアロン版から直接レンダリング

ComfyUI がなくてもレンダリングできます。スタジオの「ショットをレンダリング」、MCP の `rt_render_shot`、コマンドラインの `rtvp.py render` は同じレンダラーを使い、結果は ComfyUI の 🎬Shots out と一致します。

- ショットごとに、各パスの PNG 連番、MP4、カメラデータ、ショットシートを出力します。`shot='all'` で全編をカット表付きでレンダリングします。
- まず最初・中間・最後の 3 フレーム（`frames='first,mid,last'`）で確認してから、ショット全体を出します。
- 出力は `プロジェクト / カメラ` ごとに整理され、同じショットのすべてのバージョン（ComfyUI の出力や生成結果を含む）を `compare.html` で並べて比較できます。

### リアルタイム LUT：見たままを書き出す

- ビューポートのカメラビューは書き出し画質で表示されます。カラーモード、露出、ポストエフェクト、LUT、AO がリアルタイムに反映され、エディタの補助線は自動で隠れます。
- フィルム系・スタイル系の LUT を内蔵（`kodak2383`、`portra400`、`teal_orange` など）。フィルム系 LUT はトーンマッピングの代わりに使われます。
- 手持ちの `.cube` / `.3dl` もそのまま読み込めます。ビューポートにすぐ反映され、書き出しにも同じ LUT が使われます。

### 3D バーチャルプロダクションスタジオ + 3D ディレクターデスク

- **マルチカメラ + Shot Edit トラック**：カメラごとに 1 本のトラック。クリップは端と端でつながり、Imp Cam のベイクコピーや同一カメラ内の Mix に対応します。
- **ショットシート**：ショットごとに構造化された説明を書き出します（Shot Spec：被写体、ショットサイズ、動き、中国語と英語のプロンプト、領域プロンプト、2D 軌跡）。
- **参照画像からシーンを組む**：画像を 1 枚渡すと、カメラを合わせ、物体の枠をもとに配置し、比較しながら修正します。
- **ステージの音声トラック**：タイムラインに音声を置くと、映像と一緒に再生・書き出しされます。

### RT モニター：エージェントとのフィードバックループ

- レンダリングや生成が終わると、結果はモニターに自動で送られ、チャットには短い状況だけが残ります。
- 評価、採用 / 不採用、タグ、コメント、A/B 分割比較。
- 書き込みブラシ：フリーハンド、カメラカーブ、範囲選択、動きの矢印。ストロークは正規化座標でエージェントに渡り、「カメラをこの線に沿って動かす」「この物体を右へ」と読み取れます。
- メッセージは Claude Code、Codex、Antigravity のどれ宛てかを選べます。Claude Code は受け取った時点で起動され、Codex と Antigravity は次のターンで読み取ります。
- ワークフローごとに専用のモニターとフォルダ（`output/rt_review/<ワークフロー>/`）があり、すべての操作が記録されます。

### ComfyUI 連携：パスを動画モデルへ

ComfyUI のカスタムノードとして、**🏛️3D Stage → 🎬Shots out** が動画モデルに必要な**正確な条件付けデータ**を一度に出力します。すべて ComfyUI 標準の IMAGE / MASK なので、そのまま下流のノードにつなげます。

| 出力 | 用途 |
|---|---|
| `shader`（beauty） | 最初 / 最後のフレーム、i2i / v2v の参照 |
| `depth`（逆深度）、`normal` | 深度 / 法線による制御 |
| `color`（ID カラー）、`mask`（レイヤーごとのオブジェクトマスク） | 領域制御、インペインティング |
| `pose`（OpenPose） | 人物の動きの制御 |
| `camera_data` | カメラ行列（OpenCV / OpenGL）、RealEstate10K、Plücker 埋め込み（🎞️Camera Export） |
| `shot_prompt` | ショットの説明とプロンプト（📝Shot Spec） |
| `audio_out` | ステージのフレーム範囲でミックスした音声 |

<details>
<summary><b>すべてのノード</b></summary>

| ノード | 役割 |
|---|---|
| 🏛️3D Stage | リアルタイム 3D ステージ：シーン作成、カメラ配置、キーフレーム、Shot Edit |
| 🛠️stage_edit | 上流のシーン、ライト、カメラを非破壊で絞り込む |
| 🎬Shots out | カメラグループごとに単一フレームと連番のパス、`camera_data`、`shot_prompt` を出力 |
| 🎞️Camera Export | `camera_data` → 行列 JSON、RealEstate10K の txt、Plücker 埋め込み |
| 📝Shot Spec | 構造化されたショット説明、中国語と英語のプロンプト、領域プロンプト、2D 軌跡、OpenPose キーポイント |
| 🎥Camera Control · 📈Curves · Audio Curve | プロシージャルなカメラワーク、数式カーブ、音声駆動 |
| 📹Camera Solver | 参照動画 → カメラ軌跡（2D 推定、またはオプションの VGGT による 6DoF + 点群） |
| ⏱️time set · Group Switch · Select Case · Pass Through | 時間パラメータとフロー用のユーティリティ |

</details>

---

## RT 3D VP Studio + MCP

### 効率

- **1 回の呼び出しでまとめて変更**：`rt_apply_stage_ops` は操作のリストを受け取ります。`rt_validate_ops` で先にパラメータを検証でき、`upsert_*` は何度実行しても安全です。見つからないオブジェクトは理由付きの `skipped` を返し、バッチ全体は止まりません。
- **トークンの節約**：`rt_inspect_stage` は既定でコンパクトな表示（件数 + 1 オブジェクト 1 行）を返し、詳細は `query` / `ids` で取得します。Codex では主要な 15 ツールだけを公開する lite 設定も使えます。
- **変更をすぐ確認**：リアルタイムの WebGL ビューポートで、オフラインレンダリングを待つ必要はありません。最初 / 中間 / 最後のフレームを確認してからショット全体を出します。
- **長い処理でもチャットが止まらない**：45 秒を超えるレンダリングや生成は `job_id` を返し、あとで結果を取得します。
- **書き出し前のチェック**：`rt_lint_stage` が ID の重複、ライトの不足、タイムライン外のショットなどを見つけます。

### ComfyUI とのシームレスな連携

- **同じエディタ**：ComfyUI ノードに埋め込まれているのはスタンドアロン版と同じエディタで、画面もエージェントの操作も同じです。MCP は開いている側に自動で接続します。
- **ワンクリックで行き来**：スタジオの「ComfyUI を開く」でシーンをワークフロー（3D Stage → Shots out）として書き出し、新しいタブで読み込みます。`rtvp.py import` でワークフローをプロジェクトとして保存し直せます。
- **1 つのプロジェクトを両側で交互に編集**：両側が同じプロジェクトファイルを編集します。同時に書き込めるのは片側だけで、もう片側は読み取り専用になり変更に追従します。
- **パスがそのままモデルへ**：Shots out の出力は ComfyUI 標準の型なので、ControlNet や動画モデルのノードに変換なしでつながります。
- **生成もあなたの ComfyUI で**：ローカルモデル（Krea2、MiniMax H3）は自分の ComfyUI で動きます。スタンドアロン版からワンクリックで起動できます。
- **結果を一か所に**：両側のレンダリング結果と生成結果は同じショットフォルダに保存され、`compare.html` で比較できます。

### 制限事項（選ぶ前にご確認ください）

- **DCC の代わりではありません**：スカルプト、リギング、物理シミュレーション、ノードベースのマテリアルはありません。複雑なモデルは Blender などで作り、GLB / FBX で読み込んでください。
- **画質の位置づけ**：リアルタイムレンダリングと基本的なパストレーシングで、条件付け画像や参照フレーム向けです。最終的な画は ComfyUI や動画モデルのプラットフォームで仕上げられます。
- **書き出しにはブラウザが必要**：Chrome / Edge と GPU が必要です。GPU がなくてもソフトウェアレンダリングで動きますが、遅くなります。
- **MCP の 1 回の呼び出しは 60 秒まで**：長い処理はポーリングで結果を取得します。
- **新しいプロジェクト**：主に Linux で開発・テストしています。Windows / macOS についての Issue を歓迎します。一部の生成モデルには地域や商用利用の制限があります（[`MODEL_LICENSES.md`](MODEL_LICENSES.md) を参照）。

---

## 技術構成

```mermaid
flowchart LR
  A["🤖 エージェント<br/>Claude Code · Codex<br/>Antigravity<br/>MCP 24 ツール<br/>rt_ctl コマンドライン"]
  M["🖥️ RT モニター<br/>確認 · 評価 · 書き込み"]
  H["🏛️ ホスト（共通 API）<br/>スタンドアロン版 :8199<br/>ComfyUI ノード :8188"]
  A ~~~ M ~~~ H
  A == シーン作成 · 書き出し指示 ==> H
  H -- 結果を送信 --> M
  M -- ユーザーの反応 · 起動 --> A
  H <--> ED["three.js エディタ"]
  H --> HL["ヘッドレス Chrome<br/>オフライン書き出し"]
  H --> GEN["生成モデル<br/>ローカル ComfyUI / ホスティング"]
```

| 層 | 内容 |
|---|---|
| フロントエンド | ネイティブ ES モジュール、ビルド不要。three.js r187（フォールバック r186）、主に WebGL、一部の機能は WebGPU 対応 |
| バックエンド | Python 3.10+、aiohttp。ComfyUI とスタンドアロン版は `rt_vp/` の同じサーバーコードを共有 |
| 書き出し | ページが開いていればブラウザで、なければヘッドレス Chrome / Edge を自動で起動。MP4 は ffmpeg で作成 |
| データ | シーンは JSON（`SCENE_SCHEMA.md`）。プロジェクトは `.rtvp.json` ファイルとプロジェクトフォルダ（input / output / previews） |
| 操作 | `web/ops.schema.json` がエージェント操作の唯一の定義。説明は `AGENT_REFERENCE.md` |

### サードパーティ製コンポーネント

すべてリポジトリに同梱されているか、`download_vendor.py` が npm のチェックサム（sha512 / sha256）に固定してダウンロードし、オフラインで動作します。詳しくは [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) を参照してください。

| コンポーネント | 用途 | ライセンス |
|---|---|---|
| three.js r186.1 / r187.0 | 3D エンジン | MIT |
| three-gpu-pathtracer · three-mesh-bvh | パストレーシング、高速化構造 | MIT |
| Spark · radix（World Labs） | 3D ガウシアンスプラッティング | MIT |
| postprocessing | ポストエフェクト | zlib |
| N8AO | アンビエントオクルージョン | CC0 |
| three.quarks | パーティクル | MIT |
| Quaternius Universal Animation Library | 内蔵キャラクター | CC0 |

Python の依存関係：`numpy`、`Pillow`、`aiohttp`（いずれも ComfyUI に付属）。外部プログラム：Chrome / Chromium / Edge（ヘッドレス書き出し）、ffmpeg（MP4）。

オプション：[sand3d](https://github.com/Sandflow-ai/sand3d)（コードモデリングのバックエンド、Apache-2.0、別途インストールし専用の Python で動作）、VGGT（カメラ推定、下のインストールを参照）。

---

## 使い方の流れ

```mermaid
flowchart LR
  A["① 欲しいショットを伝える<br/>（チャットまたは参照画像）"] --> B["② エージェントがセットを組む<br/>カメラ、カメラワーク"]
  B --> C["③ 最初 / 中間 / 最後のフレームを確認"]
  C --> D{"④ あなたが確認<br/>モニター / エディタ"}
  D -- 書き込み、手描き、手で修正 --> B
  D -- OK --> E["⑤ パスを全編で書き出し<br/>beauty · depth · mask · pose …"]
  E --> F["⑥ 動画を生成<br/>i2i で最初と最後のフレーム → flf2v"]
  F --> G["⑦ film.mp4 にまとめる"]
```

1. **伝える**：エージェントにやりたいことを伝えるか、参照画像を渡します。
2. **組む**：エージェントが `rt_apply_stage_ops` で物体、ライト、カメラを配置し、`rt_lint_stage` でチェックします。
3. **まず単一フレーム**：最初・中間・最後の 3 フレームだけを書き出して見せるので、ショット全体のレンダリングで時間を無駄にしません。
4. **確認**：RT モニターで評価、書き込み、手描きをするか、エディタを開いて自分で直し、エージェントに戻します。
5. **パスの書き出し**：`rt_render_shot` または ComfyUI の 🎬Shots out で、全編のマルチパス連番を書き出します。
6. **生成**：`rt_generate` がローカルの ComfyUI やホスティングされたモデルを呼び出し、画像から画像で最初と最後のフレームを作り、それを使って動画を生成します。
7. **完成**：`rt_stitch_film` が各ショットの最新の動画を順に `film.mp4` へつなぎます。同じショットのすべてのバージョンは `compare.html` で比較できます。

10 分で始めるには [`docs/QUICKSTART.md`](docs/QUICKSTART.md) を参照してください。

---

## インストール

**Git**、**Python 3.10+**（python.org からインストールする場合は “Add to PATH” にチェック）、**Chrome または Edge**（Windows 標準の Edge で構いません）が必要です。MP4 を書き出すには ffmpeg も必要で、ない場合は PNG 連番のみになります。プラグインのフォルダは**どのドライブ、どのフォルダ**に置いても動きます。初回起動時に three.js などの依存関係を npm からダウンロードするため、インターネット接続が必要です。

以下の各手順は Windows（PowerShell）と macOS / Linux の書き方を示します。仮想環境を有効化する必要はなく、`.venv` 内のフルパスをそのまま使います。

### ダウンロードと環境の作成

Windows：

```shell
git clone https://github.com/RTVisual/RT_3D_VP_Studio.git
cd RT_3D_VP_Studio
python -m venv .venv
.venv\Scripts\pip install -e .
```

macOS / Linux：

```shell
git clone https://github.com/RTVisual/RT_3D_VP_Studio.git
cd RT_3D_VP_Studio
python3 -m venv .venv
.venv/bin/pip install -e .
```

`-e` はこのフォルダのコードをそのまま使うという意味で、以後は `git pull` が更新になります。インストール後はこのフォルダを移動・削除しないでください。

### ComfyUI に接続する（任意）

スタンドアロン版だけを使う場合は、この手順は不要です。

Windows：

```shell
.venv\Scripts\python rtvp.py setup "<ComfyUI のフォルダ>"
```

macOS / Linux：

```shell
.venv/bin/python rtvp.py setup "<ComfyUI のフォルダ>"
```

`<ComfyUI のフォルダ>` は、お使いの ComfyUI があるフォルダ（`main.py` がある階層。ポータブル版は `ComfyUI\` と `python_embeded\` がある階層）に置き換えてください。どのドライブでも構いません。例：`"F:\ComfyUI"`、`"~/ComfyUI"`。パスに空白が含まれる場合は引用符を残してください。

`setup` は次のことを行います。

1. ComfyUI の場所とその Python を `rtvp_config.json` に記録します。
2. `ComfyUI/custom_nodes/RT_3D_VP_Studio` にこのフォルダへのリンクを作ります（Windows ではディレクトリジャンクションを使うため管理者権限は不要。すでに実際のフォルダがある場合は触りません）。
3. 起動用の `rtvp.cmd`（Windows）/ `rtvp.sh` を書き出します。

そのあと ComfyUI を再起動するとノードが使えます。接続後は、スタジオのプロジェクトと出力は ComfyUI の `input`、`output`、`user` フォルダに置かれます。以前 `~/rtvp_data` に作ったプロジェクトは、スタジオの「開く → 参照…」で開けます。

### スタジオを起動する

Windows：

```shell
.venv\Scripts\rtvp studio
```

macOS / Linux：

```shell
.venv/bin/rtvp studio
```

ブラウザで `http://127.0.0.1:8199/studio` が開きます。このウィンドウは開いたままにしてください。閉じるとスタジオが止まります。ComfyUI に接続した場合は、`rtvp.cmd` をダブルクリック（または `./rtvp.sh` を実行）しても起動できます。環境の確認：`.venv\Scripts\rtvp doctor --render`（macOS / Linux：`.venv/bin/rtvp doctor --render`）。

初回の起動にはインターネット接続が必要です。いくつかのフロントエンドライブラリ（ポストエフェクトと仕上がりプレビュー、AO、パーティクル、ガウシアンスプラットで使用）は git に含まれていません。スタジオの起動時に npm からダウンロードし、固定のハッシュ値で照合して、結果をウィンドウに表示します。ダウンロードに失敗するとページに表示され、これらの機能は使えません。再ダウンロードするとき、必要なら npm のミラーを使えます：

Windows：

```bat
set RTVP_NPM_REGISTRY=https://registry.npmmirror.com
.venv\Scripts\python download_vendor.py
```

macOS / Linux：

```shell
RTVP_NPM_REGISTRY=https://registry.npmmirror.com .venv/bin/python download_vendor.py
```

ミラーを使っても安全性は変わりません。各ファイルは固定のハッシュ値で照合され、一致しなければインストールされません。

<details>
<summary><b>そのほかのインストール方法と注意点</b></summary>

- **仮想環境を作らず、ポータブル版 ComfyUI の Python を使う**：`"<ポータブル版 ComfyUI のフォルダ>\python_embeded\python.exe" rtvp.py setup`（フォルダを省略すると、この Python が属する ComfyUI になります）。以後は `rtvp.cmd` で起動します。
- **`ComfyUI/custom_nodes` に直接 clone**：`setup` なしでそのまま使えます。
- ComfyUI を替えたりプラグインのフォルダを移動したりしたら、もう一度 `setup` を実行してください。`git pull` のあとは両側とも新しいコードを使います。
- `rtvp.py` はどの Python でも実行できます。aiohttp / numpy / Pillow がない場合は、記録された ComfyUI の Python に自動で切り替えます。
- ComfyUI に接続していない場合、プロジェクトと出力は `~/rtvp_data`（Windows では `C:\Users\<ユーザー名>\rtvp_data`）に置かれます。詳しくは [`STANDALONE.md`](STANDALONE.md) を参照してください。
- `rtvp_config.json` と起動用ファイルはこの PC 専用で、git の管理対象外です。

</details>

### Agent / MCP

Windows：

```shell
.venv\Scripts\python tools\setup_agent_hosts.py --codex
```

macOS / Linux：

```shell
.venv/bin/python tools/setup_agent_hosts.py --codex
```

`--codex` は必要に応じて `--claude`、`--antigravity`、`--all` に置き換えてください。スクリプトは最後に MCP の接続を確認します（確認だけなら `--check`）。ComfyUI に接続した場合は `setup` のあとに実行すると、エージェントと ComfyUI が同じ Python を使います。設定後はエージェントを再起動してください。

MCP ツールは 24 個あり、よく使うのは `rt_inspect_stage`、`rt_apply_stage_ops`、`rt_validate_ops`、`rt_capture_preview`、`rt_render_shot`、`rt_configure_shots_out_and_queue`、`rt_generate`、`rt_get_review_feedback` です。各エージェントの設定は [`docs/AGENT_HOSTS.md`](docs/AGENT_HOSTS.md)、操作のリファレンスは [`AGENT_REFERENCE.md`](AGENT_REFERENCE.md) を参照してください。

<details>
<summary><b>オプション：VGGT による 3D カメラ推定</b></summary>

```bash
pip install --no-deps git+https://github.com/facebookresearch/vggt.git
```

重みは `ComfyUI/models/vggt/model.pt` に置きます（HuggingFace の `facebook/VGGT-1B`、非商用ライセンス。商用利用には `facebook/VGGT-1B-Commercial` を使ってください）。

</details>

---

## ドキュメント

以下の詳しいドキュメントは、現在は中国語で書かれています。

| ドキュメント | 内容 |
|---|---|
| [`docs/QUICKSTART.md`](docs/QUICKSTART.md) | 10 分で始める |
| [`STANDALONE.md`](STANDALONE.md) | スタンドアロン版、コマンドラインでの書き出し、画質オプション |
| [`AGENT_REFERENCE.md`](AGENT_REFERENCE.md) | エージェント操作のリファレンス |
| [`SCENE_SCHEMA.md`](SCENE_SCHEMA.md) | シーンデータの取り決め |
| [`docs/GENERATION.md`](docs/GENERATION.md) | 画像 / 動画の生成、利用上限 |
| [`docs/COMFY_ROUNDTRIP.md`](docs/COMFY_ROUNDTRIP.md) | スタンドアロン版と ComfyUI の行き来 |
| [`CHANGELOG.md`](CHANGELOG.md) | 更新履歴 |

---

## ライセンスと免責事項

**ライセンス**

- Copyright (C) 2026 Li Feng。**AGPL-3.0-only** で公開しています。追加条項は [`ADDITIONAL_TERMS.md`](ADDITIONAL_TERMS.md) を参照してください。
- AGPL に従えば商用利用できます。このソフトウェアでレンダリングした画像や動画を商用利用すること自体には、商用ライセンスは不要です。
- AGPL に従いたくない場合（改変版を非公開にする、製品や SaaS に組み込む、社内規程で AGPL を使えないなど）は商用ライセンスが必要です。[`COMMERCIAL.md`](COMMERCIAL.md) を参照してください。
- 名称とロゴの使用については [`TRADEMARKS.md`](TRADEMARKS.md) を参照してください。
- Issue は歓迎しますが、プルリクエストはまだ受け付けていません（コントリビューター契約を準備中です）。

**免責事項**

- このソフトウェアは「現状のまま」提供され、明示・黙示を問わず一切の保証はありません（AGPL-3.0 第 15 条・第 16 条）。重要なプロジェクトではご自身でバックアップを取ってください。
- **ドキュメント**：このソフトウェアのドキュメントと説明は AI の支援を受けて編集されており、完全な正確さは保証されません。実際の動作と食い違う場合はソフトウェアの動作が優先されます。誤りを見つけたら Issue でお知らせください。
- **第三者のモデルとサービス**：生成機能が使うモデルやホスティングサービス（ComfyUI のローカルモデル、fal、Agnes など）には、それぞれのライセンスと利用規約があり、商用利用や一部地域での利用が認められていないものもあります。[`MODEL_LICENSES.md`](MODEL_LICENSES.md) を参照し、使う前にご確認ください。
- **費用**：ホスティングされたモデルは呼び出しごとに課金され、利用者と提供元の間で精算されます。このソフトウェアには日 / 月ごとの上限と呼び出し前の確認がありますが、費用は利用者の負担です。
- **素材**：素材ライブラリからダウンロードしたモデル、テクスチャ、HDRI は、それぞれのライセンスに従います。`restricted` と記された素材が自動で選ばれることはありません。ダウンロードした素材を適切に使う責任は利用者にあります。
- **生成コンテンツ**：このソフトウェアと AI モデルで生成したコンテンツの責任は利用者にあります。お住まいの地域の法律と各モデルの利用ポリシーに従い、権利侵害、なりすまし、誤解を招く内容に使わないでください。
- **プライバシー**：このソフトウェアにはテレメトリや利用統計はありません。外部のサービスに接続するのは、素材ライブラリ、npm 依存関係のダウンロード、ホスティングされた生成を使うときだけです。ローカルのサービスは既定でこの PC（127.0.0.1）だけで待ち受けます。
- このプロジェクトは Blender Foundation、Comfy Org、three.js の作者、Anthropic、OpenAI、Google、および本文中のモデル提供元とは提携・協力関係にありません。各名称と商標はそれぞれの所有者に帰属します。

<div align="center">

**鋭唐視覚芸術株式会社** · Made with three.js · Issue 歓迎

</div>
