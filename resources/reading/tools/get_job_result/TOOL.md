# get_job_result

Read an existing run from the current session. The `job_id` parameter accepts the same `run_...` ID returned by the chat HTTP API; the parameter name remains for tool compatibility.

Returns execution state, answer, attachments and attached report content when available. It is a read-only view of the chat service's persistent runs, with no separate job registry. It cannot start, cancel or list runs, or access another session's results.
