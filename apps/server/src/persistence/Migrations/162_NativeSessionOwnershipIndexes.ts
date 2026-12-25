import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_threads_native_id_idx
    ON orchestration_v2_projection_provider_threads(json_extract(payload_json, '$.nativeThreadRef.nativeId'))
    WHERE json_valid(payload_json)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_run_attempts_native_id_idx
    ON orchestration_v2_projection_run_attempts(json_extract(payload_json, '$.nativeThreadId'))
    WHERE json_valid(payload_json)
  `;
});
