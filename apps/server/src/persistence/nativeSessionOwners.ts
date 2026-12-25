import type * as SqlClient from "effect/sql/SqlClient";

// Recovery replaces the current native ID. Earlier sessions on the same provider thread
// still belong to that account, both for transcript import and for usage attribution.
export const nativeSessionOwners = (sql: SqlClient.SqlClient) => sql`
  SELECT
    thread_id, driver, provider_instance_id,
    json_extract(payload_json, '$.nativeThreadRef.nativeId') AS native_id
  FROM orchestration_v2_projection_provider_threads
  WHERE json_valid(payload_json)
  UNION ALL
  SELECT
    owned.thread_id, owned.driver, owned.provider_instance_id,
    json_extract(attempt.payload_json, '$.nativeThreadId')
  FROM orchestration_v2_projection_provider_threads AS owned
  JOIN orchestration_v2_projection_run_attempts AS attempt
    ON attempt.thread_id = owned.thread_id
    AND attempt.provider_thread_id = owned.provider_thread_id
  WHERE json_valid(attempt.payload_json)
`;
