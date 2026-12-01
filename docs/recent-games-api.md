# 最近遊んだゲーム API の設計

## Worker と有効化

`nintendo-github-presence` Worker に `GET /api/recent-games` を追加する。配布する `wrangler.jsonc` には D1 バインディングを含めない。カード利用者は従来の Wrangler 設定と Nintendo の認証情報で `/card.svg` を利用できる。

履歴を使う場合は、同じ Worker のデプロイに専用の D1 データベースを `RECENT_GAMES_DB` としてバインドし、`migrations/` の SQL を適用する。Worker 名と既存の `PRESENCE_KV` を引き継ぐ。D1 の追加設定はこのバインディングだけで、Nintendo の認証情報を共用する。

## 収集と保存

2分ごとの既存 Cron から、カード更新と履歴更新をそれぞれ起動する。両方が必要とする Nintendo の取得結果は、Cron の実行ごとに一度だけ取得して共有する。同じ isolate で実行中の Cron がある場合や、すでに処理を始めた予定時刻以前のイベントは、Cron 全体をスキップする。カードの KV 読み取りと KV メタデータによる重複判定はカード更新内で行う。片方の更新に失敗してももう片方の完了を待ち、失敗した処理は個別に記録する。`npm run refresh` はローカルのカード更新に使う。

`recent_games` テーブルに1タイトルにつき1行を保存する。プレイ中で、正規化済みの Nintendo タイトル ID を取得できた場合に記録する。

| 列 | 内容 |
| --- | --- |
| `title_id` | Nintendo タイトル ID。主キー |
| `title` | 取得元のゲーム名 |
| `total_play_time_minutes` | 最後に取得できた累計プレイ時間（分）。未取得なら `NULL` |
| `last_observed_at_ms` | Presence を実際に取得した時刻 `fetchedAt`（Unix 時刻のミリ秒） |

同じタイトルの再プレイは `UPSERT` で更新する。既存行より新しい `fetchedAt` の場合にだけ上書きし、遅れて保存された古い観測で順序が変わるのを防ぐ。新しい観測の累計プレイ時間が `NULL` の場合は `COALESCE` で以前の値を保持する。Nintendo の公開設定を変更すると以後の取得に影響する場合があるが、保存済みの履歴や時間は引き続き公開 API で返る。公開を取りやめる場合は履歴のバインディングを外すか、対象データの収集を停止した上で保存済みの値を削除する。 [Nintendo のプレイ記録と公開範囲](https://www.nintendo.com/jp/topics/article/d24c7f74-b7bd-11e7-8cda-063b7ac45a6d)

オフラインの観測や取得失敗後も履歴を保持する。有効化後の観測が対象で、2回の観測の間に完結したプレイは記録されない。

## API 契約

`GET /api/recent-games?limit=5` の `limit` は省略可能で、既定値は **3**。指定できるのは先頭ゼロのない10進整数 **1〜50** の1値。範囲外、空値、重複指定や小数などは `400` を返す。SQL では `LIMIT` に値をバインドし、`last_observed_at_ms DESC, title_id ASC` のインデックスを使う。

成功時は `200` と `items` の配列を返す。履歴が指定件数より少なければ、取得できた件数だけを返す。

```json
{
  "items": [
    {
      "titleId": "0100000000000000",
      "title": "Starlight Trails",
      "totalPlayTimeMinutes": 125,
      "lastObservedAt": "2026-12-02T03:00:00.000Z"
    }
  ]
}
```

| 状態 | レスポンス |
| --- | --- |
| 履歴が空 | `200` `{"items":[]}` |
| D1 バインディングが未設定 | `404` `{"error":"recent_games_disabled"}` |
| `limit` が無効 | `400` `{"error":"invalid_limit"}` |
| D1 の読み取りに失敗 | `503` `{"error":"recent_games_unavailable"}` |

API は D1 の履歴を読み出す公開エンドポイントで、公開するフィールドはレスポンス例の4項目に限る。成功時は `Cache-Control: public, max-age=60`、エラー時は `Cache-Control: no-store` を返す。

## ポートフォリオからの利用

`my-portfolio-v2` では既存の `/api/dashboard` からこの API を呼び、`RecentGamesCard` に渡す想定。同じ Cloudflare アカウントの Worker 間は Service Binding で接続できる。履歴が空の場合と取得エラーの場合は Nintendo Switch タイルで個別に扱う。この設計書の実装対象は `nintendo-github-presence` 側の API と履歴収集。

## 検証

- 既存のカードのテストを通し、D1 を追加せずにカードが動作することを確認する。
- D1 を有効にした場合の取得件数、並び順、同じタイトルの再プレイ、古い観測の再実行を確認する。
- KV と D1 の一方だけがエラーになっても、もう一方が更新されることを確認する。
