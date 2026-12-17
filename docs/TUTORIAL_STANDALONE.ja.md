<p align="center"><a href="TUTORIAL_STANDALONE.md">English</a> · <a href="TUTORIAL_STANDALONE.zh-CN.md">简体中文</a> · <b>日本語</b></p>

# 基礎チュートリアル：スタンドアロン版スタジオ

空のプロジェクトから始めて、地面・球・円柱・キャラクターのある小さなシーンを作り、カメラを決めて、最後に画像を 1 枚レンダリングします。操作はマウスだけ、所要時間は約 10 分です。

まだインストールしていない場合は、[README のインストール](../README.ja.md#インストール)を先にご覧ください。

ボタンの画像は日本語画面のものです。言語を切り替えるには、右上の <img src="media/tutorial/ja/top-menu.png" height="36" align="absmiddle" alt="メニュー"> → <img src="media/tutorial/ja/menu-lang.png" height="36" align="absmiddle" alt="言語"> → **日本語** を選びます。

## まずマウス操作

3D 画面の何もない場所でボタンを押したままドラッグします。

| 操作 | はたらき |
|---|---|
| 左ドラッグ | 視点を回転 |
| 中ドラッグ | 視点を平行移動 |
| 右ドラッグ | 近づく・遠ざかる |
| オブジェクトを左クリック | 選択 |

ビューがカメラ（Camera1 など）になっているときは、同じ操作で**そのカメラが実際に動きます**。

## 1. プロジェクトを作る

1. 左上の <img src="media/tutorial/ja/top-project.png" height="36" align="absmiddle" alt="project"> をクリックします。
2. <img src="media/tutorial/ja/pd-pick.png" height="36" align="absmiddle" alt="参照…"> でフォルダーを選び、「名前」にプロジェクト名（例：`test`）を入力します。
3. <img src="media/tutorial/ja/pd-new.png" height="36" align="absmiddle" alt="new"> をクリックします。左上に名前が表示されれば完了です。

## 2. カメラ・地面・ライトを置く

新しいプロジェクトは空です。画面のグリッド線は目安の線で、レンダリングされません。上部の <img src="media/tutorial/ja/add.png" height="34" align="absmiddle" alt="Add"> をクリックし、1 つずつ順に追加します。

1. <img src="media/tutorial/ja/add-camera.png" height="33" align="absmiddle" alt="Camera"> カメラ。名前は Camera1 です
2. <img src="media/tutorial/ja/add-grid.png" height="36" align="absmiddle" alt="Grid（グリッド平面）"> 地面
3. <img src="media/tutorial/ja/add-sun.png" height="33" align="absmiddle" alt="Key Light (Sun)"> 太陽光

## 3. オブジェクトを 2 つ置く

1. <img src="media/tutorial/ja/add.png" height="34" align="absmiddle" alt="Add"> → <img src="media/tutorial/ja/add-sphere.png" height="33" align="absmiddle" alt="Sphere"> 球
2. <img src="media/tutorial/ja/add.png" height="34" align="absmiddle" alt="Add"> → <img src="media/tutorial/ja/add-cylinder.png" height="33" align="absmiddle" alt="Cylinder"> 円柱
3. 追加した直後は 2 つが重なっています。円柱を選び、左の移動ツール <img src="media/tutorial/ja/move.png" height="34" align="absmiddle" alt="移動 (W)"> が点灯していることを確かめてから、オブジェクト上の色付きの矢印をドラッグして球の隣へ動かします。

## 4. 地面を広げる

1. 右上の <img src="media/tutorial/ja/scene.png" height="34" align="absmiddle" alt="Scene"> をクリックしてシーンパネルを開きます。
2. リストの <img src="media/tutorial/ja/row-grid.png" height="36" align="absmiddle" alt="Grid"> をクリックします。
3. 左のスケールツール <img src="media/tutorial/ja/scale.png" height="34" align="absmiddle" alt="スケール (R)"> をクリックし、中央のハンドルを外側へドラッグして約 3.5 倍に広げ、地面が画面いっぱいになるようにします。

## 5. レイヤーで整理する（任意）

オブジェクトが増えたら、レイヤーでまとめて隠せます。

1. シーンパネルの SCENE LAYERS の横の <img src="media/tutorial/ja/layer-add.png" height="28" align="absmiddle" alt="レイヤーを追加"> をクリックして、レイヤーを作ります。
2. レイヤーの <img src="media/tutorial/ja/layer-pick.png" height="21" align="absmiddle" alt="レイヤーに入れる"> をクリックし、続けてオブジェクトを（画面でもリストでも）クリックすると、そのレイヤーに入ります。
3. <img src="media/tutorial/ja/layer-check.png" height="19" align="absmiddle" alt="レイヤーを表示"> のチェックを外すと、そのレイヤーのオブジェクトが画面から隠れます。もう一度チェックすると戻ります。

## 6. カメラを決める

1. ビュー右上の <img src="media/tutorial/ja/view-select.png" height="30" align="absmiddle" alt="ビューの選択"> をクリックし、**Camera1** を選びます。これでカメラに写る画になります。
2. 左の選択ツール <img src="media/tutorial/ja/select.png" height="34" align="absmiddle" alt="選択"> をクリックし、左・中・右ドラッグで好みの構図にします。
3. シーンリストの <img src="media/tutorial/ja/row-camera.png" height="32" align="absmiddle" alt="Camera1"> をクリックすると、右側にカメラの設定が出ます。
4. <img src="media/tutorial/ja/base-pose.png" height="34" align="absmiddle" alt="Base Pose"> をクリックして、この位置を記録します。
5. 後でカメラを誤って動かしてしまったら、<img src="media/tutorial/ja/base-reset.png" height="34" align="absmiddle" alt="リセット"> で記録した位置に戻せます。

## 7. 複数のビューで見る（任意）

| ボタン | はたらき |
|---|---|
| <img src="media/tutorial/ja/single.png" height="28" align="absmiddle" alt="ビュー 1 つ"> | ビュー 1 つ |
| <img src="media/tutorial/ja/split.png" height="28" align="absmiddle" alt="ビュー 2 つ"> | ビュー 2 つ。もう一度押すと左右と上下が切り替わります |
| <img src="media/tutorial/ja/tri.png" height="28" align="absmiddle" alt="ビュー 3 つ"> | ビュー 3 つ |
| <img src="media/tutorial/ja/close-view.png" height="28" align="absmiddle" alt="3D 画面を折りたたむ"> | 3D 画面を折りたたみ、下のタイムラインを広くします。もう一度押すと戻ります |

- ビューの間の境界線をドラッグすると大きさを変えられます。
- 各ビューの右上で、左面・上面・カメラなどを個別に選べます。

## 8. キャラクターを置く

1. 右上の <img src="media/tutorial/ja/asset.png" height="34" align="absmiddle" alt="Asset"> をクリックして素材ライブラリを開きます。
2. キャラクターのカードを**ダブルクリック**し、数秒待つと、シーンの中央に現れます。シングルクリックはカードを選ぶだけで、シーンには追加されません。

   <img src="media/tutorial/ja/asset-character.png" height="122" align="absmiddle" alt="キャラクターのカード">

3. 移動ツール <img src="media/tutorial/ja/move.png" height="34" align="absmiddle" alt="移動 (W)"> で、キャラクターを球の反対側へ動かします。
4. <img src="media/tutorial/ja/single.png" height="28" align="absmiddle" alt="ビュー 1 つ"> で 1 つのビューに戻し、<img src="media/tutorial/ja/scene.png" height="34" align="absmiddle" alt="Scene"> でシーンパネルに戻ります。
5. <img src="media/tutorial/ja/play.png" height="34" align="absmiddle" alt="再生"> をクリックするとキャラクターが動きます。もう一度押すと一時停止、<img src="media/tutorial/ja/start.png" height="34" align="absmiddle" alt="先頭へ戻る"> で先頭に戻ります。

## 9. 雰囲気を整える

1. <img src="media/tutorial/ja/env.png" height="30" align="absmiddle" alt="環境"> をクリックして **昼** を選びます。空と環境光が一緒に変わります。
2. <img src="media/tutorial/ja/fx.png" height="28" align="absmiddle" alt="完成映像プレビュー"> をクリックすると、カメラビューで完成に近い見た目を確認できます。
3. 別の色調を試すには、まず <img src="media/tutorial/ja/follow.png" height="24" align="absmiddle" alt="レンダリング設定"> のチェックを外し、<img src="media/tutorial/ja/lut.png" height="30" align="absmiddle" alt="LUT"> から選びます（例：**Kodak 2393**、**Fuji Velvia 50**）。

ここで選んだ LUT はプレビューだけに効きます。レンダリング画像にも反映するには、次の手順のレンダリングパネルで同じ LUT を選んでください。

<img src="media/tutorial/ja/helpers.png" height="34" align="absmiddle" alt="ヘルパーを非表示"> をクリックすると、グリッド線やカメラ枠が消えて見やすくなります。

## 10. 画像を 1 枚レンダリングする

1. 右上の <img src="media/tutorial/ja/top-render.png" height="36" align="absmiddle" alt="ショットをレンダリング"> をクリックします。
2. 「ショット」で **Camera1** を選び、その隣で <img src="media/tutorial/ja/r-mode.png" height="36" align="absmiddle" alt="単一フレーム"> を選びます。
3. 「フレーム番号」に `0`（最初のフレーム）を入力します。
4. 「プリセット」で **フィルム** を選びます。手早く確認するだけなら **ドラフト** を選びます。
5. <img src="media/tutorial/ja/r-go.png" height="36" align="absmiddle" alt="レンダリング開始"> をクリックし、完了を待ちます。
6. <img src="media/tutorial/ja/top-monitor.png" height="36" align="absmiddle" alt="モニターを開く"> をクリックして結果を見ます。見終わったら「スタジオに戻る」をクリックします。

画像はプロジェクトフォルダーの `output/rtvp/<プロジェクト名>/Camera1/standalone/` に保存されます。アニメーション全体が必要なら、「単一フレーム」を「全体」に変えると、連番画像と MP4 が得られます。

## 11. 保存して ComfyUI へ

- <img src="media/tutorial/ja/top-save.png" height="36" align="absmiddle" alt="保存"> をクリックするか Ctrl+S で保存します。上部の「自動保存」にチェックがあれば自動で保存されます。
- 続けて ComfyUI のモデルを使うには、<img src="media/tutorial/ja/top-comfy.png" height="36" align="absmiddle" alt="ComfyUI を開く"> をクリックします。ComfyUI が開き、今のシーンが新しいワークフローに入ります。先に [ComfyUI への接続](../README.ja.md#comfyui-に接続する任意)が必要です。

## 次のステップ

- [基礎チュートリアル：ComfyUI 版](TUTORIAL_COMFYUI.ja.md)：このシーンにカメラワークを付けて ComfyUI でレンダリング
- [基礎チュートリアル：Agent でシーンを作る](TUTORIAL_AGENT.ja.md)：対話だけで制作・撮影・修正
- [10 分で始める](QUICKSTART.md)（中国語）：サンプルから完成映像まで
- [スタンドアロン版の説明](../STANDALONE.md)（中国語）：画質オプションとコマンドラインでのレンダリング
