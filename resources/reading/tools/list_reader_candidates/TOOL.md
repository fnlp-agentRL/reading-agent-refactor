# list_reader_candidates

List or filter papers already read in the current Reading session state. Returns candidate_id/paper_id values for recall_reader. The HTTP chat service persists this state across turns and restarts. There is no separate process-local registry, six-hour expiry, or 32-paper truncation.
