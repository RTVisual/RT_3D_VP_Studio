<p align="center"><a href="TUTORIAL_COMFYUI.md">English</a> · <a href="TUTORIAL_COMFYUI.zh-CN.md">简体中文</a> · <b>日本語</b></p>

# 基礎チュートリアル：ComfyUI 版

[スタンドアロン版のチュートリアル](TUTORIAL_STANDALONE.ja.md)のシーンを使い、ComfyUI でカメラワークを付けて、画像を 1 枚レンダリングします。操作はマウスだけです。

先に[プラグインを ComfyUI に接続](../README.ja.md#comfyui-に接続する任意)し、ComfyUI を起動してください。

## 3 つのノード

| ノード | はたらき |
|---|---|
| 🏛️3D Stage | 3D シーン。中はスタンドアロン版と同じエディターです |
| 🎥Camera Control | 周回・寄り・揺れなどのカメラワークを付けます |
| 🎬Shots out | ショットを画像にレンダリングし、後ろのノードへ渡します |

ComfyUI キャンバスの何もない場所では、中ドラッグで移動、ホイールで拡大・縮小します。

## 1. シーンを持ってくる

スタンドアロン版の右上の <img src="media/tutorial/ja/top-comfy.png" height="36" align="absmiddle" alt="ComfyUI を開く"> をクリックします。ComfyUI に新しいワークフローが開き、3D Stage と Shots out が接続済みで、シーンは今作ったものになっています。

ComfyUI で 3D Stage を自分で追加し、ノードの <img src="media/tutorial/ja/c-project.png" height="32" align="absmiddle" alt="c-project"> でプロジェクトを選ぶこともできます。

## 2. 編集を引き継ぐ

同じプロジェクトを同時に編集できるのは片方だけです。スタンドアロン版で開いている間、3D Stage には次の表示が出ます（中国語の表示で、意味は「読み取り専用：スタンドアロン版が編集中 · クリックで引き継ぎ」です）。

<img src="media/tutorial/ja/c-readonly.png" height="32" align="absmiddle" alt="読み取り専用の表示">

1. クリックすると、ブラウザーの確認画面が出るので **OK** を押します。
2. <img src="media/tutorial/ja/c-editing.png" height="32" align="absmiddle" alt="編集中の表示">（「ここで編集中」）に変わったら、ここで編集できます。スタンドアロン版は読み取り専用になり、ここでの変更に追従します。

引き継がなくても接続とレンダリングはできますが、ここで変えたシーンはプロジェクトに保存されません。

## 3. カメラワークのノードを追加する

1. キャンバスの何もない場所を**右クリック**し、<img src="media/tutorial/ja/c-addnode.png" height="30" align="absmiddle" alt="ノードを追加"> → <img src="media/tutorial/ja/c-cat.png" height="26" align="absmiddle" alt="c-cat"> → <img src="media/tutorial/ja/c-cc.png" height="26" align="absmiddle" alt="c-cc"> の順に選びます。
2. 新しいノードを 3D Stage の左へ動かします。
3. 右側の <img src="media/tutorial/ja/c-out.png" height="28" align="absmiddle" alt="camera_control 出力"> の丸を押したまま、3D Stage 左側の <img src="media/tutorial/ja/c-in.png" height="28" align="absmiddle" alt="camera_control 入力"> までドラッグして離します。

## 4. カメラワークをショットに付ける

**接続しただけでは、カメラはまだ動きません。** Shot Edit でどのショットに付けるかを決めます。

1. 3D Stage エディターの下部の <img src="media/tutorial/ja/c-shotedit.png" height="31" align="absmiddle" alt="c-shotedit"> をクリックします。トラックが見えないときは、上の境界線を上へドラッグします。
2. Camera1 のトラックで <img src="media/tutorial/ja/c-plus.png" height="19" align="absmiddle" alt="c-plus"> をクリックし、<img src="media/tutorial/ja/c-plus-item.png" height="28" align="absmiddle" alt="c-plus-item"> を選びます。
3. トラックに <img src="media/tutorial/ja/c-trackbtn.png" height="19" align="absmiddle" alt="トラックの CC ボタン"> が出れば接続完了です。

## 5. カメラワークを選ぶ

1. Camera Control ノードの <img src="media/tutorial/ja/c-motion.png" height="32" align="absmiddle" alt="c-motion"> をクリックし、カメラワークを選びます（例：**impact_shake (冲击震动)**、衝撃の揺れ）。
2. 3D Stage に戻り、<img src="media/tutorial/ja/c-play.png" height="34" align="absmiddle" alt="再生"> で確認します。
3. 強さは `strength`、速さは `speed` で調整します。

## 6. 画像を 1 枚レンダリングする

1. Shots out ノードの **Camera** で **Camera1** を選びます。
2. **quality** は画質です。**draft (草稿)**（ドラフト）が最も速く、**film (胶片)**（フィルム）がよりきれいです。
3. **frame** はレンダリングするフレームです。`0` が最初のフレームです。
4. 右側の <img src="media/tutorial/ja/c-slot-frame.png" height="28" align="absmiddle" alt="c-slot-frame"> の丸を押したまま、キャンバスの何もない場所までドラッグして離し、出てきたリストで「画像プレビュー」を選びます。

   <img src="media/tutorial/ja/c-preview-item.png" height="64" align="absmiddle" alt="画像プレビュー">

5. 追加された「画像プレビュー」ノードをクリックし、その上のツールバーの <img src="media/tutorial/ja/c-run-node.png" height="40" align="absmiddle" alt="このノードまで実行"> をクリックすると、このノードまでだけ実行します。上部の <img src="media/tutorial/ja/c-run.png" height="40" align="absmiddle" alt="実行する"> でワークフロー全体を実行することもできます。
6. 完了すると、「画像プレビュー」に画像が表示されます。

「画像プレビュー」は一時ファイルだけを作ります。画像を残すには、代わりに「画像を保存」ノードを使います。

## 1 フレームとショット全体

| 出力 | 得られるもの |
|---|---|
| <img src="media/tutorial/ja/c-slot-frame.png" height="28" align="absmiddle" alt="c-slot-frame"> | 画像 1 枚。上で指定したフレームです |
| <img src="media/tutorial/ja/c-slot-image.png" height="28" align="absmiddle" alt="c-slot-image"> | ショットの全フレーム。動画ノードにつなげます |

まず `frame` で 1 枚確認し、良ければ `image` で全体を出すと、時間を節約できます。

## 困ったとき

- **引き継ぎの表示を押しても反応がない**：ブラウザーが確認画面を止めています。Chrome や Edge などの通常のブラウザーで ComfyUI を開いてください。
- **再生してもカメラが動かない**：手順 4 に戻り、トラックに <img src="media/tutorial/ja/c-trackbtn.png" height="19" align="absmiddle" alt="トラックの CC ボタン"> があるか確かめます。`motion_script` が「reset (重置)」になっていないことも確認してください。

## 次のステップ

- [基礎チュートリアル：Agent でシーンを作る](TUTORIAL_AGENT.ja.md)
- [ComfyUI とスタンドアロン版の行き来](COMFY_ROUNDTRIP.md)（中国語）
- [10 分で始める](QUICKSTART.md)（中国語）：サンプルから完成映像まで
